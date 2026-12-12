/**
 * Saying what a disc is: TMDB search, a show's seasons, and the two identity
 * answers the server takes. Query options over the generated client, in the
 * style of `queries.ts` (which also configures the client).
 */
import {
    reIdentifyJobApiJobsJobIdReIdentifyPostMutation,
    setJobNameApiJobsJobIdSetNamePostMutation,
    tmdbSearchApiTmdbSearchGetOptions,
    tmdbShowSeasonsApiTmdbTvTmdbIdSeasonsGetOptions,
} from './generated/@tanstack/react-query.gen';
import './queries';

export type {
    ReIdentifyRequest,
    SetNameRequest,
    TmdbSearchResult,
    TmdbShowSeasonsResponse,
} from './generated/types.gen';

/** TV shows and movies on TMDB matching `query`, best name match first. */
export const tmdbSearchQuery = (query: string) => ({
    ...tmdbSearchApiTmdbSearchGetOptions({ query: { query } }),
    staleTime: 5 * 60_000,
    retry: false,
});

/** The season numbers TMDB lists for a show (0 is specials); null when TMDB is unreachable. */
export const showSeasonsQuery = (tmdbId: number) => ({
    ...tmdbShowSeasonsApiTmdbTvTmdbIdSeasonsGetOptions({ path: { tmdb_id: tmdbId } }),
    staleTime: Infinity,
    retry: false,
});

/**
 * Say which show or film a disc is (optionally with its TMDB id and season).
 * The server re-runs identification in the background; the job updates live.
 */
export const reIdentifyMutation = () => reIdentifyJobApiJobsJobIdReIdentifyPostMutation();

/**
 * Name a disc by hand, or answer its season question. The server looks the
 * name up on TMDB itself and resumes the disc's pipeline.
 */
export const setNameMutation = () => setJobNameApiJobsJobIdSetNamePostMutation();
