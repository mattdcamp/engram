/**
 * Fold one WebSocket message into the v2 query cache.
 *
 * Messages that carry the changed fields (`job_update`, `title_update`,
 * `title_activity`, `subtitle_event`, `backup_progress`, `drive_armed`,
 * `parked_discs`) patch the cache in place, so every screen
 * showing it updates at once with no request. Anything the message can't
 * patch, such as a new job or derived data like a review plan, is
 * invalidated and refetched by whichever screen is showing it.
 *
 * `rip_sample` (a disc's latest speeds) is appended to that disc's cached rip
 * statistics; `rip_stats_reset` (the server thinned a long rip's samples)
 * refetches them.
 */
import type { QueryClient } from '@tanstack/react-query';
import { deliverLLMMatchResult } from '../../api/client';
import type { WebSocketMessage } from '../../types';
import { armedDrivesKey, discSummariesKey, drivesKey, parkedDiscsKey, storageKey, type ArmedIdentity } from '../api/dashboard';
import { jobKey, jobsKey, reviewPlanKey, titlesKey, type Job, type Title } from '../api/queries';
import { activeSetKey } from '../api/sets';
import { appendRipSample, ripStatsKey, type RipSampleMessage, type RipStats } from '../api/stats';

/** `job_update` fields that only report progress: nothing derived changes. */
const PROGRESS_ONLY = new Set(['progress_percent', 'current_speed', 'eta_seconds', 'current_title']);

/** Fields `job_update` never carries in full (TMDB name, year, id): reload the job when these move. */
const IDENTITY_FIELDS = ['detected_title', 'content_type', 'detected_season'];

const pendingPlans = new Map<number, ReturnType<typeof setTimeout>>();

/**
 * Refetch the review plan derived from a job's titles. Only the plan: the
 * poster and the season roster don't change with a job's progress. A burst of
 * title updates (a batch being filed) collapses into one refetch.
 */
function invalidateDerived(queryClient: QueryClient, jobId: number): void {
    if (pendingPlans.has(jobId)) return;
    pendingPlans.set(
        jobId,
        setTimeout(() => {
            pendingPlans.delete(jobId);
            void queryClient.invalidateQueries({ queryKey: reviewPlanKey(jobId) });
        }, 250),
    );
}

let pendingSummaries: ReturnType<typeof setTimeout> | null = null;

/**
 * Refetch the dashboard's per-disc notes (repeat disc, won't fit) and free
 * space after a disc changes phase or a track changes state. A burst collapses
 * into one refetch; progress ticks never trigger it.
 */
function invalidateSummaries(queryClient: QueryClient): void {
    if (pendingSummaries) return;
    pendingSummaries = setTimeout(() => {
        pendingSummaries = null;
        void queryClient.invalidateQueries({ queryKey: discSummariesKey() });
        void queryClient.invalidateQueries({ queryKey: storageKey() });
        // The active set's progress moves as its discs do.
        void queryClient.invalidateQueries({ queryKey: activeSetKey() });
    }, 1000);
}

function patchJob(queryClient: QueryClient, jobId: number, patch: (job: Job) => Job): boolean {
    let known = false;
    queryClient.setQueryData<Job[]>(jobsKey(), (jobs) =>
        jobs?.map((job) => {
            if (job.id !== jobId) return job;
            known = true;
            return patch(job);
        }),
    );
    queryClient.setQueryData<Job>(jobKey(jobId), (job) => (job ? patch(job) : job));
    return known;
}

function patchTitle(
    queryClient: QueryClient,
    jobId: number,
    titleId: number,
    patch: (title: Title) => Title,
): void {
    let found = false;
    queryClient.setQueryData<Title[]>(titlesKey(jobId), (titles) =>
        titles?.map((title) => {
            if (title.id !== titleId) return title;
            found = true;
            return patch(title);
        }),
    );
    // Cached but missing this title: the list is out of date, so reload it.
    if (!found && queryClient.getQueryData(titlesKey(jobId))) {
        void queryClient.invalidateQueries({ queryKey: titlesKey(jobId) });
    }
}

/** Messages only v2 reads (the shared `WebSocketMessage` type predates them). */
type StatsMessage = RipSampleMessage | { type: 'rip_stats_reset'; job_id: number };

function applyStatsMessage(queryClient: QueryClient, message: StatsMessage): void {
    if (message.type === 'rip_stats_reset') {
        void queryClient.invalidateQueries({ queryKey: ripStatsKey(message.job_id) });
        return;
    }
    // Only a disc whose figures are cached is patched; one not fetched yet
    // gets everything, this sample included, when it is.
    queryClient.setQueryData<RipStats>(ripStatsKey(message.job_id), (stats) =>
        stats ? appendRipSample(stats, message) : stats,
    );
}

export function applyLiveMessage(queryClient: QueryClient, message: WebSocketMessage): void {
    const kind = (message as { type: string }).type;
    if (kind === 'rip_sample' || kind === 'rip_stats_reset') {
        applyStatsMessage(queryClient, message as unknown as StatsMessage);
        return;
    }
    switch (message.type) {
        case 'job_update': {
            const { type, job_id: jobId, ...fields } = message;
            // The server sends "" to clear a field; REST reports it as null.
            const changes = Object.fromEntries(
                Object.entries(fields).map(([key, value]) => [key, value === '' && key !== 'current_speed' ? null : value]),
            ) as Partial<Job>;
            const known = patchJob(queryClient, jobId, (job) => {
                const merged = { ...job, ...changes };
                if (changes.state && changes.state !== job.state) {
                    // A new phase is progress by definition, and the last phase's
                    // speed and time left no longer apply.
                    if (changes.looks_stuck === undefined) {
                        merged.looks_stuck = false;
                        merged.stalled_for_seconds = null;
                    }
                    if (changes.current_speed === undefined) merged.current_speed = '';
                    if (changes.eta_seconds === undefined) merged.eta_seconds = 0;
                }
                return merged;
            });
            const keys = Object.keys(changes);
            // A job the list hasn't seen yet (a disc just inserted), or one whose
            // identity changed (the message has no TMDB name, year or id).
            if ((!known && queryClient.getQueryData(jobsKey())) || keys.some((k) => IDENTITY_FIELDS.includes(k))) {
                void queryClient.invalidateQueries({ queryKey: jobsKey() });
                void queryClient.invalidateQueries({ queryKey: jobKey(jobId) });
            }
            if (keys.some((k) => !PROGRESS_ONLY.has(k))) invalidateDerived(queryClient, jobId);
            if (!known || changes.state !== undefined) invalidateSummaries(queryClient);
            return;
        }
        case 'backup_progress': {
            const percent =
                message.total_bytes > 0
                    ? Math.min(100, Math.round((message.current_bytes / message.total_bytes) * 100))
                    : 0;
            patchJob(queryClient, message.job_id, (job) => ({
                ...job,
                progress_percent: percent,
                current_speed: message.speed ?? job.current_speed,
                eta_seconds: message.eta ?? job.eta_seconds,
            }));
            return;
        }
        case 'title_update': {
            // `error` has no column on the titles endpoint's shape; it is kept
            // as `error_message` until the next titles fetch, which carries the
            // reason in match_details. Rip and match progress (sizes,
            // match_progress) ride along the same way.
            const { type, job_id: jobId, title_id: titleId, error, ...fields } = message;
            let stateChanged = false;
            patchTitle(queryClient, jobId, titleId, (title) => {
                if (fields.state !== undefined && fields.state !== title.state) stateChanged = true;
                return {
                    ...title,
                    ...(fields as Partial<Title>),
                    ...(error !== undefined ? { error_message: error || null } : {}),
                };
            });
            invalidateDerived(queryClient, jobId);
            if (stateChanged) invalidateSummaries(queryClient);
            return;
        }
        case 'title_activity':
            patchTitle(queryClient, message.job_id, message.title_id, (title) => ({
                ...title,
                activity: message.activity as Title['activity'],
            }));
            return;
        case 'titles_discovered':
            void queryClient.invalidateQueries({ queryKey: titlesKey(message.job_id) });
            void queryClient.invalidateQueries({ queryKey: jobKey(message.job_id) });
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            invalidateSummaries(queryClient);
            return;
        case 'drive_event':
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            void queryClient.invalidateQueries({ queryKey: drivesKey() });
            // Inserting a disc consumes an armed identity; the server sends drive_armed too, but be sure.
            void queryClient.invalidateQueries({ queryKey: armedDrivesKey() });
            invalidateSummaries(queryClient);
            return;
        case 'parked_discs':
            // The whole list, every time.
            queryClient.setQueryData(parkedDiscsKey(), { discs: message.discs });
            return;
        case 'drive_armed':
            // One drive's change: an identity armed, or null for disarmed / used by an insert.
            queryClient.setQueryData<{ armed: Record<string, ArmedIdentity> }>(armedDrivesKey(), (current) => {
                const armed = { ...(current?.armed ?? {}) };
                if (message.identity) armed[message.drive_id] = message.identity;
                else delete armed[message.drive_id];
                return { armed };
            });
            return;
        case 'subtitle_event':
            patchJob(queryClient, message.job_id, (job) => ({
                ...job,
                subtitle_status: message.status,
                subtitles_downloaded: message.downloaded,
                subtitles_total: message.total,
                subtitles_failed: message.failed_count,
            }));
            return;
        case 'llm_match_result':
            deliverLLMMatchResult(message);
            void queryClient.invalidateQueries({ queryKey: titlesKey(message.job_id) });
            invalidateDerived(queryClient, message.job_id);
            return;
        default:
            return;
    }
}
