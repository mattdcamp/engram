/** History in words: names, kinds, outcomes, what a track became, who chose what. */
import type { HistoryJob, HistoryPick, HistoryTrack, IdentityPick } from '../api/history';
import type { RosterEpisode } from '../api/queries';
import { NO_DISC_NUMBERS, withDiscEpisode, type DiscNumbers } from '../discNumbers';

type Named = Pick<HistoryJob, 'tmdb_name' | 'detected_title' | 'volume_label' | 'id'>;

/** The disc's title: TMDB's name, else what Engram detected, else the label. */
export const historyTitle = (job: Named): string =>
    job.tmdb_name || job.detected_title || job.volume_label || `Disc ${job.id}`;

/** "Movie", "TV · Season 2", "TV", "Unidentified". */
export function kindLabel(contentType: string, season: number | null | undefined): string {
    if (contentType === 'movie') return 'Movie';
    if (contentType === 'tv') return season != null ? `TV · Season ${season}` : 'TV';
    return 'Unidentified';
}

export const OUTCOME_LABELS: Record<string, string> = {
    filed: 'In library',
    failed: 'Failed',
    cancelled: 'Cancelled',
    in_progress: 'In progress',
    review: 'Needs review',
};

export const OUTCOME_TONES: Record<string, string> = {
    filed: 'border-good/40 text-good',
    failed: 'border-bad/40 text-bad',
    cancelled: 'border-line text-muted',
    in_progress: 'border-accent/40 text-accent',
    review: 'border-warn/40 text-warn',
};

const WHEN = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** "11 Dec 2026, 14:03" in the device's locale; "" for no date. */
export function when(iso: string | null | undefined): string {
    if (!iso) return '';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? '' : WHEN.format(date);
}

/** "4.2 GB", "700 MB". */
export function size(bytes: number): string {
    if (!bytes) return '';
    const gb = bytes / 1024 ** 3;
    if (gb >= 1) return `${gb.toFixed(1)} GB`;
    return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** Episode code → name, from the season roster (when it could be loaded). */
export type EpisodeNames = ReadonlyMap<string, string>;

export const episodeNames = (roster: RosterEpisode[] | null | undefined): EpisodeNames =>
    new Map((roster ?? []).map((e) => [e.episode_code.toUpperCase(), e.name ?? ''] as const));

function episodeLabel(code: string, names: EpisodeNames, discNumbers: DiscNumbers): string {
    const name = names.get(code.toUpperCase());
    return withDiscEpisode(name ? `${code} · ${name}` : code, code, discNumbers);
}

/**
 * What a track became: "S01E03 · Bushwhacked", "Movie (Final Cut)", "Extra", "Discarded"...
 * With `discNumbers`, an episode the show's discs number differently says so: "… · disc ep 4".
 */
export function trackBecame(
    track: HistoryTrack,
    contentType: string,
    names: EpisodeNames,
    discNumbers: DiscNumbers = NO_DISC_NUMBERS,
): string {
    switch (track.outcome) {
        case 'extra':
            return 'Extra';
        case 'filed':
            if (contentType === 'tv' && track.matched_episode) return episodeLabel(track.matched_episode, names, discNumbers);
            return track.edition ? `Movie (${track.edition})` : 'Movie';
        case 'discarded':
            return 'Discarded';
        case 'skipped':
            return 'Skipped before ripping';
        case 'did_not_rip':
            return 'Failed to rip';
        case 'in_review':
            return 'Waiting for review';
        default:
            return 'Not added';
    }
}

/** A choice in words: "S01E05 (41%)", "Extra", "Movie (Final Cut)", "nothing". */
export function pickLabel(
    pick: HistoryPick,
    contentType: string,
    names: EpisodeNames,
    discNumbers: DiscNumbers = NO_DISC_NUMBERS,
): string {
    const confidence =
        pick.confidence != null && pick.confidence > 0 && pick.confidence < 1 ? ` (${Math.round(pick.confidence * 100)}%)` : '';
    if (pick.is_extra || pick.matched_episode === 'extra') return 'Extra';
    if (pick.matched_episode === 'skip') return 'Discard';
    if (contentType === 'tv') {
        return pick.matched_episode ? `${episodeLabel(pick.matched_episode, names, discNumbers)}${confidence}` : 'nothing';
    }
    return `${pick.edition ? `Movie (${pick.edition})` : 'Movie'}${confidence}`;
}

const SOURCE_LABELS: Record<string, string> = {
    discdb: 'TheDiscDB',
    engram: 'audio match',
    ai_llm: 'AI',
    user: 'you',
    tmdb: 'TMDB',
    heuristic: 'track lengths',
    'tmdb+heuristic': 'TMDB and track lengths',
    ai: 'AI',
    fingerprint_network: 'fingerprints',
    manual: 'you',
    manual_correction: 'you',
};

/** Where a choice came from, in words ("audio match", "TheDiscDB"), or "". */
export const sourceLabel = (source: string | null | undefined): string =>
    source ? (SOURCE_LABELS[source] ?? (source.startsWith('discdb') ? 'TheDiscDB' : source)) : '';

/** An identity in words: "Firefly · Season 1", "Blade Runner (1982)". */
export function identityLabel(pick: IdentityPick): string {
    const title = pick.tmdb_name || pick.title || 'Unnamed';
    if (pick.content_type === 'tv') return pick.season != null ? `${title} · Season ${pick.season}` : title;
    return pick.year ? `${title} (${pick.year})` : title;
}

/**
 * Whether an episode matches what was typed: "s1e3", "S01E03", "1x03", "3"
 * (the episode number) or part of its name.
 */
export function episodeMatches(query: string, episode: Pick<RosterEpisode, 'episode_code' | 'episode_number' | 'name'>): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const code = episode.episode_code.toLowerCase();
    const parsed = /^s?(\d{1,3})\s*[ex]\s*(\d{1,3})$/.exec(q);
    if (parsed) {
        const [, season, number] = parsed;
        const own = /^s(\d+)e(\d+)/.exec(code);
        return !!own && Number(own[1]) === Number(season) && Number(own[2]) === Number(number);
    }
    if (/^\d{1,3}$/.test(q)) return episode.episode_number === Number(q);
    return code.includes(q) || (episode.name ?? '').toLowerCase().includes(q);
}
