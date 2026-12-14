/**
 * Episode ordering on a TV disc in review, worked out from its season roster
 * (as v1's review page does). TMDB orderings (aired, DVD, ...) only rename
 * files and are kept per show; TheTVDB is a different numbering, so moving a
 * disc onto it or off it matches the disc again.
 */
import type { SeasonRosterResponse as RosterResponse } from '../api/generated/types.gen';

/**
 * The ordering this disc is really on. A show can prefer TheTVDB while this
 * disc fell back to TMDB (TheTVDB was down when it matched): it is then on
 * aired order, and picking TheTVDB is a real move.
 */
export function effectiveOrdering(roster: Pick<RosterResponse, 'current_ordering' | 'episode_source'>): string {
    if (roster.episode_source === 'tvdb') return 'tvdb';
    const current = roster.current_ordering ?? 'aired';
    return current === 'tvdb' ? 'aired' : current;
}

/** What the ordering choice is about, or null when there is nothing to choose. */
export function orderingHeading(
    roster: Pick<RosterResponse, 'ordering_available' | 'ordering_diverges' | 'ordering_options'> | undefined,
): string | null {
    if (!roster?.ordering_available || !roster.ordering_options?.length) return null;
    if (roster.ordering_diverges) return 'This show is numbered differently across releases';
    // Offered whenever TheTVDB can be used: the automatic check can miss, and
    // this is then the only way onto TheTVDB's numbering.
    if (roster.ordering_options.some((o) => o.ordering === 'tvdb')) {
        return 'Switch to TheTVDB if this disc follows its numbering';
    }
    return null;
}

/** What picking an ordering does. */
export type OrderingMove =
    /** Rename future files of the show; nothing is matched again. */
    | { kind: 'show'; ordering: string }
    /** Move the disc onto this numbering (or retry the one it is on): it is matched again. */
    | { kind: 'numbering'; namespace: 'tmdb' | 'tvdb'; retry: boolean; then?: string }
    | { kind: 'none' };

export function orderingMove(roster: Pick<RosterResponse, 'current_ordering' | 'episode_source'>, picked: string): OrderingMove {
    const current = effectiveOrdering(roster);
    const onTvdb = roster.episode_source === 'tvdb';
    // A show that prefers TheTVDB, on a disc that fell back: aired is a real pick, not a retry.
    const reselectable = roster.current_ordering === 'tvdb' && !onTvdb ? 'aired' : undefined;
    if (picked === current && picked !== reselectable) {
        // Picking the ordering in use matches the disc again in its numbering (after a failed match).
        return { kind: 'numbering', namespace: onTvdb ? 'tvdb' : 'tmdb', retry: true };
    }
    if (picked === 'tvdb') return { kind: 'numbering', namespace: 'tvdb', retry: false };
    if (onTvdb) {
        // Back to TMDB resets the show to the default (aired); any other ordering is set after.
        return { kind: 'numbering', namespace: 'tmdb', retry: false, then: picked === 'aired' ? undefined : picked };
    }
    return { kind: 'show', ordering: picked };
}

/** One line on what the ordering in use means. */
export function orderingNote(current: string, diverges: boolean): string {
    if (current === 'tvdb') return 'Matching and file names use TheTVDB’s numbering for this show.';
    if (diverges) return 'File names use this order. Matching and history keep the aired numbering.';
    return 'Aired order: the usual numbering.';
}

/** TheTVDB's count against TMDB's for the season, when Engram found they differ. */
export interface TvdbSuggestion {
    season: number;
    tmdb: number;
    tvdb: number;
}

export function tvdbSuggestion(raw: RosterResponse['tvdb_suggestion']): TvdbSuggestion | null {
    if (!raw) return null;
    const { season, tmdb, tvdb } = raw as Record<string, unknown>;
    return typeof season === 'number' && typeof tmdb === 'number' && typeof tvdb === 'number' ? { season, tmdb, tvdb } : null;
}
