/**
 * The rules behind a disc card, kept out of the components so they can be
 * tested on their own: which phase a disc is in, what a track's state means
 * in words, and which actions apply.
 */
import type { LiveTitle } from '../api/dashboard';
import type { Job } from '../api/queries';

/** What a card shows, one per situation (review_needed alone covers four). */
export type Phase =
    | 'identifying'
    | 'needs-name'
    | 'held'
    | 'review'
    | 'waiting'
    | 'backing-up'
    | 'ripping'
    | 'matching'
    | 'organizing'
    | 'finished'
    | 'failed';

/** Mirrors RIP_HOLD_REASON in backend/app/services/identification_coordinator.py. */
export const RIP_HOLD_REASON_PREFIX = 'Holding before the rip';
/** Mirrors PLAY_ALL_REASON in backend/app/models/disc_job.py. */
const PLAY_ALL_REASON = 'Play All concatenation title';
/** Mirrors RIP_FAILURE_ERROR_CODES in backend/app/services/matching_coordinator.py. */
const RIP_FAILURE_CODES = new Set(['incomplete_rip', 'rip_stalled', 'rip_ejected', 'rerip_stopped']);

export type PromptKind = 'name' | 'season' | 'reidentify';

/** Drive ids of jobs with no disc in a drive. */
export const isPhysical = (job: Pick<Job, 'drive_id'>) => job.drive_id !== 'import' && job.drive_id !== 'staging';

export function details(title: Pick<LiveTitle, 'match_details'>): Record<string, unknown> {
    if (!title.match_details) return {};
    try {
        const parsed: unknown = JSON.parse(title.match_details);
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

/** The identity question a disc is waiting on, if any (same rules as v1's classifyPromptJob). */
export function promptKind(job: Job): PromptKind | null {
    if ((job.state === 'ripping' || job.state === 'review_needed') && job.identity_prompt_json) {
        try {
            const kind = (JSON.parse(job.identity_prompt_json) as { kind?: unknown } | null)?.kind;
            if (kind === 'name' || kind === 'season' || kind === 'reidentify') return kind;
        } catch {
            /* malformed: fall through to the review reason */
        }
    }
    if (job.state !== 'review_needed') return null;
    const reason = job.review_reason ?? '';
    if ((reason.includes('label unreadable') && !job.detected_title) || (reason.includes('merged without separators') && job.content_type === 'tv')) {
        return 'name';
    }
    if (reason.includes('select a season')) return 'season';
    return null;
}

const PROMPT_LABELS: Record<PromptKind, string> = {
    name: 'Needs a name',
    season: 'Needs the season',
    reidentify: 'Check the title',
};
export const promptLabel = (kind: PromptKind) => PROMPT_LABELS[kind];

function isUnrippedPlayAll(title: LiveTitle): boolean {
    return title.state === 'completed' && !title.output_filename && !title.organized_to && details(title).reason === PLAY_ALL_REASON;
}

/** True while nothing has been ripped: the disc must stay in the drive (mirrors start_rip_refusal). */
export function nothingRippedYet(job: Pick<Job, 'backup_status'>, titles: LiveTitle[]): boolean {
    if (job.backup_status === 'completed') return false;
    return titles.every((t) => t.state === 'pending' || t.state === 'skipped' || isUnrippedPlayAll(t));
}

export function isRipHeld(job: Job, titles: LiveTitle[] | undefined): boolean {
    return (
        job.state === 'review_needed' &&
        !!job.review_reason?.startsWith(RIP_HOLD_REASON_PREFIX) &&
        !!titles?.length &&
        nothingRippedYet(job, titles)
    );
}

export function phaseOf(job: Job, titles: LiveTitle[] | undefined): Phase {
    if (promptKind(job) && (job.state === 'review_needed' || job.state === 'ripping')) {
        // A ripping disc with an open question keeps ripping; say so, but it still needs a name.
        return 'needs-name';
    }
    switch (job.state) {
        case 'identifying':
            return 'identifying';
        case 'backing_up':
            return 'backing-up';
        case 'ripping':
            return 'ripping';
        case 'matching':
            return 'matching';
        case 'organizing':
            return 'organizing';
        case 'completed':
            return 'finished';
        case 'failed':
            return 'failed';
        case 'review_needed':
            // Held is told by its reason alone until the tracks load, so the card never flips.
            return job.review_reason?.startsWith(RIP_HOLD_REASON_PREFIX) && (!titles?.length || isRipHeld(job, titles)) ? 'held' : 'review';
        default:
            return 'waiting';
    }
}

/** The disc is waiting on the user: a question, a review, or a held rip. */
export function needsYou(job: Job): boolean {
    return job.state === 'review_needed' || promptKind(job) !== null;
}

/** The disc is still being read, so it must stay in the drive. */
export const READING = new Set(['identifying', 'backing_up', 'ripping']);

/** Rip-level failure on a track parked in review: it can be ripped again with the disc in the drive. */
export function rerippable(title: LiveTitle): { message: string | null } | null {
    if (title.state !== 'review') return null;
    const d = details(title);
    if (typeof d.error !== 'string' || !RIP_FAILURE_CODES.has(d.error)) return null;
    return { message: typeof d.message === 'string' ? d.message : null };
}

/** Mirrors NOTHING_MISSING_MESSAGE in backend/app/services/library_presence.py. */
export const NOTHING_MISSING_MESSAGE = 'Nothing to rip: everything on this disc is already in the library.';

/** What the server knew when it skipped a track as already in the library (rip_only_missing). */
export interface InLibrary {
    /** The episode code, or the file's name for a movie; null when not recorded. */
    episode: string | null;
    /** The earlier job that added it, when the evidence is that job. */
    jobId: number | null;
}

/** The evidence on a track skipped because the library already holds it, if it was. */
export function inLibrary(title: LiveTitle): InLibrary | null {
    if (title.state !== 'skipped') return null;
    const found = details(title).already_in_library;
    if (!found || typeof found !== 'object') return null;
    const { episode, job_id } = found as { episode?: unknown; job_id?: unknown };
    return { episode: typeof episode === 'string' && episode ? episode : null, jobId: typeof job_id === 'number' ? job_id : null };
}

/** Why the server skipped a track before the rip, if it did. Read only while skipped. */
export function skipNote(title: LiveTitle): { kind: 'auto' | 'stopped' | 'user' | 'library'; reason: string } | null {
    if (title.state !== 'skipped') return null;
    const d = details(title);
    if (d.stopped) return { kind: 'stopped', reason: 'Stopped while ripping, not ripped.' };
    if (!d.auto_skipped) return { kind: 'user', reason: 'Skipped, will not rip.' };
    const found = inLibrary(title);
    if (found) return { kind: 'library', reason: found.episode ? `Already in the library: ${found.episode}` : 'Already in the library' };
    const reason =
        typeof d.reason === 'string' && d.reason
            ? d.reason
            : typeof d.alternate_of === 'number'
              ? `Alternate version of track ${d.alternate_of}`
              : typeof d.duplicate_of === 'number'
                ? `Same video as track ${d.duplicate_of}`
                : 'Too short to be an episode';
    return { kind: 'auto', reason };
}

/** A failed track's reason in words, from the live message or the stored details. */
export function trackError(title: LiveTitle): string | null {
    if (title.error_message) return title.error_message;
    const d = details(title);
    if (title.state === 'failed') {
        if (typeof d.reason === 'string' && d.reason) return d.reason;
        if (typeof d.message === 'string' && d.message) return d.message;
        if (title.matched_episode === 'skip') return null;
        return 'This track did not rip.';
    }
    const rerip = rerippable(title);
    if (rerip) return rerip.message ?? 'The rip of this track did not finish.';
    return null;
}

export const TRACK_STATE_LABELS: Record<string, string> = {
    pending: 'Queued to rip',
    ripping: 'Ripping',
    queued: 'Ripped, waiting to match',
    matching: 'Matching',
    matched: 'Matched',
    review: 'Needs review',
    completed: 'In library',
    failed: 'Failed',
    skipped: 'Skipped',
};

/** Percent done on a track, or null when there is no figure. */
export function trackProgress(title: LiveTitle): number | null {
    if (title.state === 'ripping') {
        const actual = title.actual_size_bytes ?? 0;
        const expected = title.expected_size_bytes || title.file_size_bytes;
        return actual > 0 && expected > 0 ? Math.min(100, (actual / expected) * 100) : null;
    }
    if (title.state === 'matching') {
        const activity = title.activity as { percent?: number | null } | null | undefined;
        if (activity && typeof activity.percent === 'number') return activity.percent;
        return title.match_progress != null && title.match_progress > 0 ? title.match_progress : null;
    }
    return null;
}

/** What a track's slow step is doing right now ("Transcribing 40%"), if anything. */
export function activityLabel(title: LiveTitle): string | null {
    const activity = title.activity as { phase?: string; percent?: number | null } | null | undefined;
    if (!activity?.phase) return null;
    if (activity.phase === 'preparing') return 'Preparing the audio';
    if (activity.phase === 'transcribing') return activity.percent != null ? `Transcribing ${activity.percent}%` : 'Transcribing';
    if (activity.phase === 'asking_ai') return 'Asking the AI';
    return null;
}

/** "Auto-skipped 2 tracks: too short to be an episode (2)." */
export function autoSkipSummary(titles: LiveTitle[], canTakeBack = true): string | null {
    const reasons = new Map<string, number>();
    for (const title of titles) {
        const note = skipNote(title);
        // Tracks already in the library are counted together, not one reason each.
        const reason = note?.kind === 'library' ? 'Already in the library' : note?.kind === 'auto' ? note.reason : null;
        if (reason) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    }
    const total = [...reasons.values()].reduce((a, b) => a + b, 0);
    if (!total) return null;
    const parts = [...reasons.entries()].map(([reason, n]) => (n > 1 ? `${reason} (${n})` : reason));
    // The invitation only while a skip can still be taken back (see canUnskip).
    return `Engram skipped ${total} track${total === 1 ? '' : 's'} before the rip: ${parts.join('; ')}.${canTakeBack ? ' Un-skip any you want ripped.' : ''}`;
}

/** Tracks still to rip that the user can skip: queued, not yet touched by MakeMKV. */
export const canSkip = (job: Job, title: LiveTitle) => !FINISHED_STATES.has(job.state) && title.state === 'pending';
/**
 * Skipped tracks that can still be ripped. A rip is handed its tracks when it starts, so a
 * skip can be taken back only before the rip (nothing ripped yet), or during it when the
 * skip itself was made during it; the server refuses once the rip has passed the track.
 * Un-skipped any later, a track would never be ripped and would end as failed.
 */
export const canUnskip = (job: Job, title: LiveTitle, beforeRip = true) => {
    if (title.state !== 'skipped' || details(title).stopped) return false;
    if (job.state === 'identifying') return true;
    if (job.state === 'review_needed') return beforeRip;
    // Tracks Engram left out as already in the library were never given to the rip.
    if (job.state === 'ripping') return !inLibrary(title) && (beforeRip || details(title).during_rip === true);
    return false;
};

const FINISHED_STATES = new Set(['completed', 'failed']);

/** The track MakeMKV is writing right now (a first rip or a re-rip), while the job is still going. */
export const canStop = (job: Job, title: LiveTitle) => !FINISHED_STATES.has(job.state) && title.state === 'ripping';

/** "S01E03" → "S01E03"; with a roster name, "S01E03 · The Train Job". Multi-episode codes join names. */
export function episodeLabel(code: string, names: Map<string, string>): string {
    const parts = code.toUpperCase().match(/^S(\d+)((?:-?E\d+)+)$/);
    if (!parts) return code;
    const season = parts[1];
    const episodes = parts[2].split(/-?E/).filter(Boolean);
    const found = episodes.map((ep) => names.get(`S${season}E${ep}`)).filter((name): name is string => !!name);
    return found.length ? `${code.toUpperCase()} · ${found.join(' / ')}` : code.toUpperCase();
}

/** A track's name: what it matched, else its file name, else its number. */
export function trackName(title: LiveTitle, names: Map<string, string>): string {
    if (title.matched_episode && title.matched_episode !== 'skip' && title.matched_episode !== 'extra') {
        return episodeLabel(title.matched_episode, names);
    }
    if (title.organized_to) return baseName(title.organized_to);
    if (title.output_filename) return baseName(title.output_filename);
    return `Track ${title.title_index + 1}`;
}

function baseName(path: string): string {
    const name = path.split(/[\\/]/).pop() ?? path;
    return name.replace(/\.[^.]+$/, '');
}

/** "4.2 GB", "870 MB". */
export function bytes(n: number): string {
    if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`;
    if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
    if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
    return `${Math.max(0, Math.round(n / 1e3))} KB`;
}

/** "3 Dec". */
export function shortDate(iso: string | null | undefined): string | null {
    if (!iso) return null;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}
