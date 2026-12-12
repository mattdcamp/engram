/**
 * Shared fetch helpers.
 *
 * These wrap the native `fetch` so callers always get a thrown Error (with the
 * HTTP status and any response body) on a non-2xx response, instead of silently
 * receiving an unparsed/error payload. Dependency-free on purpose.
 */

import type { LLMMatchResultMessage, SeasonAnswer } from '../types';

/** Error thrown by {@link apiFetch}/{@link apiFetchVoid} for non-ok responses. */
export class ApiError extends Error {
  readonly status: number;
  readonly body: string;

  constructor(status: number, statusText: string, body: string) {
    const detail = body ? `: ${body}` : "";
    super(`Request failed (${status} ${statusText})${detail}`);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

async function request(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await fetch(input, init);
  if (!res.ok) {
    // Read the body defensively — it may be empty or unreadable.
    let body = "";
    try {
      body = await res.text();
    } catch {
      // body stays "" if the response body is unreadable
    }
    throw new ApiError(res.status, res.statusText, body);
  }
  return res;
}

/**
 * Fetch and parse a JSON response, typed as `T`.
 * Throws {@link ApiError} when the response is not ok.
 */
export async function apiFetch<T>(input: RequestInfo | URL, init?: RequestInit): Promise<T> {
  const res = await request(input, init);
  return (await res.json()) as T;
}

/**
 * Fetch when the response body is not needed (e.g. POST/DELETE actions).
 * Throws {@link ApiError} when the response is not ok.
 */
export async function apiFetchVoid(input: RequestInfo | URL, init?: RequestInit): Promise<void> {
  await request(input, init);
}

/**
 * Fetch a binary response as a Blob (e.g. a downloadable .zip bundle).
 * Throws {@link ApiError} when the response is not ok.
 */
export async function apiFetchBlob(input: RequestInfo | URL, init?: RequestInit): Promise<Blob> {
  const res = await request(input, init);
  return await res.blob();
}

// ---------------------------------------------------------------------------
// Domain helpers
// ---------------------------------------------------------------------------

/**
 * Shape returned by `POST /api/jobs/{job_id}/titles/{title_id}/llm-match`.
 *
 * `reason` discriminates the outcome. By HTTP status:
 * - **200** — `runLLMMatch` resolves with this shape. `reason` is one of:
 *   - `null` — success; `suggestion` is populated and persisted server-side.
 *   - `"cached"` — idempotent re-click; cached `suggestion` returned without re-transcribing.
 *   - `"ai_disabled"` — AI episode matching is turned off in config.
 *   - `"not_configured"` — enabled but no AI API key is set.
 *   - `"no_show"` — the job has no detected show title.
 *   - `"no_season"` — the job has no detected season and the request carried none.
 *   - `"show_not_found"` — the show could not be resolved on TMDB.
 *   - `"no_match"` — the model ran but produced no confident episode.
 * - **503** — `runLLMMatch` THROWS `ApiError`; retryable operational failures.
 *   `ApiError.body` carries `{ suggestion: null, reason, detail, message }`, where
 *   `reason` is `"matcher_unavailable"`, `"transcription_failed"`, or `"llm_error"`.
 *   For `"llm_error"`, `detail` is the classified provider cause (`"no_credits"`,
 *   `"bad_key"`, `"rate_limited"`, `"model_unavailable"`, `"response_truncated"`,
 *   `"malformed_response"`, `"network"`, `"timeout"`, `"unknown"`) and `message`
 *   is a ready-to-render sentence. Use `llmErrorToFeedback` rather than
 *   `ApiError.message`, which is the raw body.
 * - **500** — `runLLMMatch` THROWS `ApiError`; unexpected server error,
 *   `reason: "internal_error"` (also in `ApiError.body`).
 */
export interface LLMMatchResult {
  suggestion: {
    episode: number;
    confidence: number;
    reasoning: string;
    runner_up: { episode: number; confidence: number } | null;
    model: string;
  } | null;
  reason: string | null;
}

type LLMMatchOutcome = Pick<LLMMatchResultMessage, 'status_code' | 'result'>;


const llmMatchWaiters = new Map<string, Set<(outcome: LLMMatchOutcome) => void>>();
const llmMatchKey = (jobId: number, titleId: number) => `${jobId}:${titleId}`;

/**
 * Hand a background AI match's outcome from the WebSocket to the waiting
 * `runLLMMatch`. Pages that start AI matches forward `llm_match_result` here.
 */
export function deliverLLMMatchResult(message: LLMMatchResultMessage): void {
  const waiters = llmMatchWaiters.get(llmMatchKey(message.job_id, message.title_id));
  waiters?.forEach((resolve) => resolve(message));
}

/** How often to ask for the outcome, in case the WebSocket message was missed. */
const LLM_MATCH_POLL_MS = 3000;

/**
 * Wait for a background AI match to end: the WebSocket message, or a status
 * poll if it was missed (a phone asleep, a reconnect). Polling also notices a
 * run the server lost (a restart): not running, with no outcome.
 */
function waitForLLMMatch(jobId: number, titleId: number): Promise<LLMMatchOutcome> {
  const key = llmMatchKey(jobId, titleId);
  const url = `/api/jobs/${jobId}/titles/${titleId}/llm-match`;
  return new Promise((resolve) => {
    let lostPolls = 0;
    const finish = (outcome: LLMMatchOutcome) => {
      window.clearInterval(timer);
      const waiters = llmMatchWaiters.get(key);
      waiters?.delete(finish);
      if (waiters?.size === 0) llmMatchWaiters.delete(key);
      resolve(outcome);
    };
    const poll = async () => {
      try {
        const status = await apiFetch<{ running: boolean; status_code: number | null; result: unknown }>(url);
        if (status.running) {
          lostPolls = 0;
        } else if (status.status_code != null) {
          finish({ status_code: status.status_code, result: status.result });
        } else if (++lostPolls >= 2) {
          finish({ status_code: 500, result: { suggestion: null, reason: 'internal_error' } });
        }
      } catch {
        // Offline for now; the next poll tries again.
      }
    };
    if (!llmMatchWaiters.has(key)) llmMatchWaiters.set(key, new Set());
    llmMatchWaiters.get(key)!.add(finish);
    const timer = window.setInterval(() => void poll(), LLM_MATCH_POLL_MS);
  });
}

/**
 * Run the LLM episode matcher for a single title.
 * The result is also persisted into `match_details.llm_suggestion` on the
 * backend, so refreshing the job via GET will surface it in the Inspector.
 * Set `force` to rerun using the current settings instead of returning the saved
 * suggestion. An unsuccessful retry leaves the saved suggestion intact.
 * Cache bypass stays opt-in so existing callers do not unexpectedly start another
 * expensive transcription and inference after a suggestion has already been saved.
 *
 * Matching can take minutes, so the request runs in the background: the server
 * answers 202 at once and the outcome arrives over the WebSocket (see
 * `deliverLLMMatchResult`). The promise settles as a held request would have:
 * it resolves with the 200 body and throws `ApiError` for a 503 or 500.
 */
export async function runLLMMatch(
  jobId: number,
  titleId: number,
  options: { force?: boolean; season?: number } = {},
): Promise<LLMMatchResult> {
  // `season` is the review page's pick for a job with no detected season (#935);
  // the backend saves it on the job. A known season is never overridden.
  const params = new URLSearchParams();
  if (options.force) params.set('force', 'true');
  if (options.season != null) params.set('season', String(options.season));
  params.set('background', 'true');
  const res = await request(
    `/api/jobs/${jobId}/titles/${titleId}/llm-match?${params.toString()}`,
    { method: 'POST' },
  );
  if (res.status !== 202) return (await res.json()) as LLMMatchResult;
  const outcome = await waitForLLMMatch(jobId, titleId);
  if (outcome.status_code >= 200 && outcome.status_code < 300) return outcome.result as LLMMatchResult;
  throw new ApiError(outcome.status_code, '', JSON.stringify(outcome.result));
}

/**
 * Reassign an episode code to a title, optionally tagging the source of the
 * assignment (e.g. `'ai_llm'` when accepting an LLM suggestion).
 */
export async function reassignEpisode(
  jobId: number,
  titleId: number,
  episodeCode: string,
  edition?: string,
  source?: string,
): Promise<void> {
  const body: Record<string, unknown> = { episode_code: episodeCode };
  if (edition !== undefined) body.edition = edition;
  if (source !== undefined) body.source = source;
  return apiFetchVoid(
    `/api/jobs/${jobId}/titles/${titleId}/reassign`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

/**
 * The season fields of an identity answer (re-identify / set-name). The API
 * reads a null or missing `season` as "leave it unchanged", so clearing the
 * season for "All seasons" needs its own flag (#874).
 */
export function seasonAnswerBody(season?: SeasonAnswer): {
  season: number | null;
  all_seasons?: true;
} {
  return season === 'all' ? { season: null, all_seasons: true } : { season: season ?? null };
}

/**
 * Set the episodes printed on a TV disc (inclusive), or clear them with nulls.
 * Matching considers only those episodes of the job's season.
 */
export async function setDiscEpisodes(
  jobId: number,
  first: number | null,
  last: number | null,
): Promise<void> {
  return apiFetchVoid(`/api/jobs/${jobId}/disc-episodes`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ first, last }),
  });
}

/**
 * Re-identify a disc (confirm which show/movie it is). The backend runs the
 * identification in the background and broadcasts the job update, so callers
 * should refresh the job rather than expect the new identity in the response.
 */
export async function reIdentifyJob(
  jobId: number,
  title: string,
  contentType: string,
  season?: SeasonAnswer,
  tmdbId?: number,
): Promise<void> {
  return apiFetchVoid(`/api/jobs/${jobId}/re-identify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      content_type: contentType,
      ...seasonAnswerBody(season),
      tmdb_id: tmdbId ?? null,
    }),
  });
}

/**
 * Set a show's output ordering preference (#200), keyed by TMDB id. Ordering is
 * a property of the show (not a one-off review decision), so it persists and
 * applies to future organizes. The caller should refetch the season roster
 * afterwards so projections/divergence reflect the new choice.
 */
export async function setShowOrdering(tmdbId: number, ordering: string): Promise<void> {
  return apiFetchVoid(`/api/shows/${tmdbId}/ordering`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ordering }),
  });
}

/** The backend's `{"detail": "..."}` sentence from an error body, or null. */
export function apiErrorDetail(body: string): string | null {
  try {
    const detail = JSON.parse(body)?.detail;
    return typeof detail === 'string' && detail.trim() ? detail.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Re-throw an {@link ApiError} as a plain Error carrying the backend's
 * `{"detail": "..."}` sentence, so a caller can show `e.message` verbatim
 * instead of the raw "Request failed (503 ...): {json}" form.
 */
async function withDetail<T>(call: Promise<T>): Promise<T> {
  let failure: ApiError;
  try {
    return await call;
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    failure = e;
  }
  let detail: string | null = null;
  try {
    const parsed = JSON.parse(failure.body);
    if (typeof parsed?.detail === 'string' && parsed.detail.trim()) detail = parsed.detail.trim();
  } catch {
    // Not JSON: fall through to the status-based message.
  }
  throw new Error(detail ?? `Request failed (${failure.status}).`);
}

/** Switch a job between TMDB and TheTVDB numbering; the backend re-downloads and re-matches. */
export async function setEpisodeNamespace(jobId: number, namespace: 'tmdb' | 'tvdb'): Promise<void> {
  return withDetail(
    apiFetchVoid(`/api/jobs/${jobId}/episode-namespace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ namespace }),
    }),
  );
}

/** Stop suggesting TheTVDB numbering for a show. */
export async function dismissTvdbSuggestion(tmdbId: number): Promise<void> {
  return withDetail(apiFetchVoid(`/api/shows/${tmdbId}/tvdb-suggestion/dismiss`, { method: 'POST' }));
}

/**
 * Re-run matching for a single title. Used for both the single-title "re-match"
 * action and the bulk re-match over a multiselect, so both go through the shared
 * {@link apiFetchVoid} wrapper instead of raw fetch.
 */
export async function rematchTitle(
  jobId: number,
  titleId: number,
  sourcePreference: string = 'engram',
  deep: boolean = false,
): Promise<void> {
  return apiFetchVoid(`/api/jobs/${jobId}/titles/${titleId}/rematch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source_preference: sourcePreference, deep }),
  });
}

/** One title's review decision in a {@link submitReviewBatch} call. */
export interface ReviewDecisionPayload {
  title_id: number;
  episode_code?: string | null; // e.g. "S01E01", "extra", "skip"
  edition?: string | null;
}

/**
 * Submit several review decisions for a job in one atomic request. The backend
 * applies them all and finalizes once, which keeps bulk "mark as extra" from
 * colliding on FILE_EXISTS the way repeated single-title saves can.
 */
export async function submitReviewBatch(
  jobId: number,
  decisions: ReviewDecisionPayload[],
): Promise<void> {
  return apiFetchVoid(`/api/jobs/${jobId}/review/batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ decisions }),
  });
}

/** Manually re-rip a single rip-failed title (Feature C). */
export async function reripTitle(jobId: number, titleId: number): Promise<void> {
  return apiFetchVoid(`/api/jobs/${jobId}/titles/${titleId}/rerip`, { method: 'POST' });
}

/**
 * Skip a not-yet-ripped title so MakeMKV does not rip it. Rejects with the
 * server's reason when the title can no longer be skipped.
 */
export async function skipRipTitle(jobId: number, titleId: number): Promise<void> {
  return withDetail(
    apiFetchVoid(`/api/jobs/${jobId}/titles/${titleId}/skip-rip`, { method: 'POST' }),
  );
}

/** Reverse a skip while the title has not been ripped yet. Rejects with the server's reason. */
export async function unskipRipTitle(jobId: number, titleId: number): Promise<void> {
  return withDetail(
    apiFetchVoid(`/api/jobs/${jobId}/titles/${titleId}/unskip-rip`, { method: 'POST' }),
  );
}

/**
 * Stop the track MakeMKV is writing and skip it. What was ripped of it so far
 * is discarded and the rip carries on with the next track. Rejects with the
 * server's reason when the track is no longer being ripped.
 */
export async function stopRipTitle(jobId: number, titleId: number): Promise<StopRipResult> {
  return withDetail(
    apiFetch<StopRipResult>(`/api/jobs/${jobId}/titles/${titleId}/stop-rip`, { method: 'POST' }),
  );
}

/** Where a stopped track was left: skipped (its first rip), or back in review
 *  (a re-rip, which can be tried again from there). */
export interface StopRipResult {
  title_state: 'skipped' | 'review';
}

/** Start the rip of a disc that is waiting before it. Rejects with the server's reason. */
export async function startRip(jobId: number): Promise<void> {
  return withDetail(apiFetchVoid(`/api/jobs/${jobId}/start`, { method: 'POST' }));
}

// ---------------------------------------------------------------------------
// Manual disc identity (#520)
// ---------------------------------------------------------------------------

export interface ArmDrivePayload {
  drive_id: string;
  title: string;
  content_type: 'tv' | 'movie';
  season: number | null;
  tmdb_id: number | null;
  disc_number: number | null;
}

/**
 * Arm a drive so the next disc inserted there adopts this identity verbatim.
 * Throws {@link ApiError} on non-2xx — notably 409 when the drive already has
 * an active job (the caller surfaces `ApiError.body`'s `detail`).
 */
export async function armDrive(payload: ArmDrivePayload): Promise<void> {
  return apiFetchVoid('/api/manual/arm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

/** Clear a drive's armed identity. Idempotent server-side. */
export async function disarmDrive(driveId: string): Promise<void> {
  return apiFetchVoid('/api/manual/disarm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ drive_id: driveId }),
  });
}

// ---------------------------------------------------------------------------
// Manual subtitle import
// ---------------------------------------------------------------------------

export interface ManualSubtitleFileIn {
  filename: string;
  content: string;
}

export type ManualSubtitlePreviewStatus =
  | 'ready'
  | 'already_covered'
  | 'unparseable'
  | 'invalid_content'
  | 'duplicate';

export interface ManualSubtitlePreviewResult {
  filename: string;
  season: number | null;
  episode: number | null;
  status: ManualSubtitlePreviewStatus;
  warning?: string | null;
}

/** Classify a batch of client-read .srt files without writing anything. */
export async function previewManualSubtitles(
  jobId: number,
  files: ManualSubtitleFileIn[],
): Promise<ManualSubtitlePreviewResult[]> {
  const res = await apiFetch<{ results: ManualSubtitlePreviewResult[] }>(
    `/api/jobs/${jobId}/subtitles/preview`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files }),
    },
  );
  return res.results;
}

export interface ManualSubtitleCommitFileIn {
  filename: string;
  season: number;
  episode: number;
  content: string;
}

export type ManualSubtitleCommitStatus = 'imported' | 'skipped' | 'error';

export interface ManualSubtitleCommitOutcome {
  filename: string;
  season: number;
  episode: number;
  status: ManualSubtitleCommitStatus;
  reason?: string | null;
}

/** Write the user-confirmed subset of previewed files into the subtitle cache. */
export async function commitManualSubtitles(
  jobId: number,
  files: ManualSubtitleCommitFileIn[],
): Promise<ManualSubtitleCommitOutcome[]> {
  const res = await apiFetch<{ outcomes: ManualSubtitleCommitOutcome[] }>(
    `/api/jobs/${jobId}/subtitles/commit`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ files }),
    },
  );
  return res.outcomes;
}

// ---------------------------------------------------------------------------
// Manual import
// ---------------------------------------------------------------------------

/**
 * One row in the import picker. "disc_image" is a folder holding a BDMV or
 * VIDEO_TS tree (a whole-disc backup) and "iso" is a disc image file; neither
 * carries an mkv_count, because neither is a folder of finished media.
 *
 * "mkv" and mkv_count predate non-MKV import and keep their names for wire
 * compatibility: they cover every importable container (.mkv, .mp4, .m4v,
 * .ts, .m2ts; see backend app/core/media_formats.py).
 */
export interface BrowseEntry {
  name: string;
  path: string;
  type: "dir" | "mkv" | "disc_image" | "iso";
  mkv_count?: number;
}

export interface BrowseResult {
  cwd: string | null;
  parent: string | null;
  roots: string[];
  entries: BrowseEntry[];
}

export interface PreviewUnit {
  show_name: string | null;
  season: number | null;
  file_count: number;
  total_bytes: number;
}

/** A whole-disc backup folder or ISO found by the scan; each becomes one job. */
export interface PreviewDiscImage {
  name: string;
  path: string;
  /** "backup" for a BDMV/VIDEO_TS folder, "iso" for a disc image file. */
  kind: string;
  total_bytes: number;
}

export interface PreviewResult {
  root: string;
  units: PreviewUnit[];
  loose_files: string[];
  /**
   * Optional only for tolerance of an older backend: the current one always
   * sends the key. Read it through `?? []`.
   */
  disc_images?: PreviewDiscImage[];
  total_jobs: number;
  total_files: number;
  total_bytes: number;
  truncated: boolean;
}

/** List a server directory for the import picker. Empty path returns roots. */
export async function browseDir(path: string): Promise<BrowseResult> {
  return apiFetch<BrowseResult>(`/api/import/browse?path=${encodeURIComponent(path)}`);
}

/** Scan a path and return the import units + totals (no job is created). */
export async function previewImport(path: string): Promise<PreviewResult> {
  return apiFetch<PreviewResult>("/api/import/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
}

/** Why a scanned unit was not started by {@link startImport}. */
export type ImportBlockReason = "in_flight" | "already_imported";

/** One (show, season) unit that `/api/import/start` refused to start. */
export interface BlockedUnit {
  /**
   * Opaque token identifying the unit. Echo it back in `force_keys`; never parse
   * it. It is deliberately not a path so the server can change how identity is
   * derived without breaking this client.
   */
  unit_key: string;
  show_name: string | null;
  season: number | null;
  /** Human-readable only. Never use as an identity. */
  display_path: string;
  reason: ImportBlockReason;
  /** Prior jobs responsible for the block. */
  job_ids: number[];
}

/** Result of {@link startImport}: jobs created plus any units it refused. */
export interface ImportStartResult {
  job_ids: number[];
  blocked: BlockedUnit[];
}

/**
 * Create one import job per (show, season) unit under path.
 *
 * Units already owned by another job are reported in `blocked` rather than
 * failing the whole call. Re-send with those units' `unit_key` values in
 * `forceKeys` to re-import ones whose prior job has completed; `in_flight`
 * blocks are never forceable.
 *
 * `unit_key` values are only valid when re-sent with the SAME `path`: the
 * server regenerates keys by re-scanning that root and re-deriving each
 * unit's dedup path. A key sent against a different path matches nothing and
 * is silently discarded, i.e. the unit appears in neither `job_ids` nor
 * `blocked`. Re-browsing to a different path invalidates any keys collected
 * so far.
 */
export async function startImport(
  path: string,
  destinationMode: "library" | "in_place",
  forceKeys: string[] = [],
): Promise<ImportStartResult> {
  return apiFetch<ImportStartResult>("/api/import/start", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path,
      destination_mode: destinationMode,
      force_keys: forceKeys,
    }),
  });
}

/** The target kind for a post-completion track amendment. */
export type AmendKind = "episode" | "extra" | "discard";

/**
 * Amend a completed title's assignment: reassign to a different episode, mark
 * as an extra, or discard it. Only available after the job has completed.
 *
 * @param jobId   - The parent job id.
 * @param titleId - The title/track id to amend.
 * @param target  - The new assignment (kind + optional episode_code for "episode").
 */
export async function amendTitle(
  jobId: number,
  titleId: number,
  target: { kind: AmendKind; episode_code?: string },
): Promise<void> {
  return apiFetchVoid(`/api/jobs/${jobId}/titles/${titleId}/amend`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target }),
  });
}
