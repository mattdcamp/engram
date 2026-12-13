/**
 * Box-set mode: a show (and season range) or a set of films ripped disc after
 * disc. One set is active at a time; while it is, the server gives each new
 * disc its identity from the set where that is safe (see the README).
 */
// Sets the client's base URL, which is part of every query key.
import './queries';
import {
    applySetToDiscApiSetsSetIdApplyJobIdPostMutation,
    finishSetApiSetsSetIdFinishPostMutation,
    getActiveSetApiSetsActiveGetOptions,
    getActiveSetApiSetsActiveGetQueryKey,
    getSetApiSetsSetIdGetOptions,
    getSetApiSetsSetIdGetQueryKey,
    listSetsApiSetsGetOptions,
    listSetsApiSetsGetQueryKey,
    searchSetCollectionsApiSetsCollectionsSearchGetOptions,
    startSetApiSetsPostMutation,
} from './generated/@tanstack/react-query.gen';
import type { BoxSetDetailResponse, BoxSetResponse, JobResponse } from './generated/types.gen';

export type {
    BoxSetDetailResponse as BoxSetDetail,
    BoxSetResponse as BoxSet,
    CollectionSearchResult,
    SetDiscResponse as SetDisc,
    SetMovieResponse as SetMovie,
    SetSeasonResponse as SetSeason,
    StartSetRequest,
} from './generated/types.gen';

/** The active set and its progress (`box_set` null when none is active). */
export const activeSetQuery = () => ({ ...getActiveSetApiSetsActiveGetOptions(), staleTime: 60_000 });
export const activeSetKey = () => getActiveSetApiSetsActiveGetQueryKey();

export const setQuery = (setId: number) => getSetApiSetsSetIdGetOptions({ path: { set_id: setId } });
export const setKey = (setId: number) => getSetApiSetsSetIdGetQueryKey({ path: { set_id: setId } });

export const setsQuery = () => listSetsApiSetsGetOptions();
export const setsKey = () => listSetsApiSetsGetQueryKey();

/** TMDB collections (film series) matching `query`. */
export const collectionSearchQuery = (query: string) => ({
    ...searchSetCollectionsApiSetsCollectionsSearchGetOptions({ query: { query } }),
    staleTime: 5 * 60_000,
    retry: false,
});

export const startSetMutation = () => startSetApiSetsPostMutation();
export const finishSetMutation = () => finishSetApiSetsSetIdFinishPostMutation();
/** Take a disc the set held back ("Not part of …?") as part of it. */
export const applySetMutation = () => applySetToDiscApiSetsSetIdApplyJobIdPostMutation();

/** What the active set did with a disc (`box_set_json`). */
export interface SetNote {
    set_id: number;
    set_name: string;
    outcome: 'applied' | 'linked' | 'not_part';
    season?: number | null;
    season_source?: 'label' | 'discdb' | 'next' | null;
    disc_number?: number | null;
    reason?: string | null;
    picked_by?: 'candidate' | 'runtime';
    by?: 'you';
}

export function setNote(job: Pick<JobResponse, 'box_set_json'>): SetNote | null {
    if (!job.box_set_json) return null;
    try {
        const note = JSON.parse(job.box_set_json) as SetNote;
        return typeof note?.set_id === 'number' && typeof note.outcome === 'string' ? note : null;
    } catch {
        return null;
    }
}

/** "S1–S8", "S3", "All seasons" (TV), "8 films" (movies). */
export function setScope(set: Pick<BoxSetResponse, 'kind' | 'season_first' | 'season_last' | 'movie_count'>): string {
    if (set.kind === 'movie') return set.movie_count === 1 ? '1 film' : `${set.movie_count} films`;
    if (set.season_first == null && set.season_last == null) return 'All seasons';
    const first = set.season_first ?? set.season_last;
    const last = set.season_last ?? set.season_first;
    return first === last ? `S${first}` : `S${first}–S${last}`;
}

/** "23 of 73 episodes", "3 of 8 films in the library". */
export function setCount(set: Pick<BoxSetDetailResponse, 'kind' | 'in_library' | 'total'>): string {
    const unit = set.kind === 'movie' ? 'film' : 'episode';
    if (set.total == null) return `${set.in_library} ${unit}${set.in_library === 1 ? '' : 's'}`;
    return `${set.in_library} of ${set.total} ${unit}${set.total === 1 ? '' : 's'}`;
}

/** "next: S2 disc 3", or null. */
export function nextDisc(set: Pick<BoxSetDetailResponse, 'next'>): string | null {
    return set.next ? `next: S${set.next.season} disc ${set.next.disc_number}` : null;
}

export const SEASON_FROM: Record<NonNullable<SetNote['season_source']>, string> = {
    label: 'the disc label',
    discdb: 'TheDiscDB',
    next: 'the next missing season',
};
