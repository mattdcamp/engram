/**
 * A TV show's episode numbering, changed from review: the order its files are
 * named in (aired or a release's order, kept per show), or a move of one disc
 * onto TheTVDB's numbering (which matches the disc again).
 */
import type { QueryClient } from '@tanstack/react-query';
import {
    dismissTvdbSuggestionApiShowsTmdbIdTvdbSuggestionDismissPost,
    setJobEpisodeNamespaceApiJobsJobIdEpisodeNamespacePost,
    setShowOrderingApiShowsTmdbIdOrderingPut,
} from './generated/sdk.gen';
import { jobIdOfKey } from './queries';

/** Name a show's future files in this ordering ("aired", "dvd", ...). Never "tvdb": that is a numbering move. */
export async function setShowOrdering(tmdbId: number, ordering: string): Promise<void> {
    await setShowOrderingApiShowsTmdbIdOrderingPut({ path: { tmdb_id: tmdbId }, body: { ordering }, throwOnError: true });
}

/**
 * Move a disc in review onto TMDB's or TheTVDB's numbering. The disc leaves
 * review while its references download again and it is matched again. Asking
 * for the numbering it already uses retries that.
 */
export async function setEpisodeNamespace(jobId: number, namespace: 'tmdb' | 'tvdb'): Promise<void> {
    await setJobEpisodeNamespaceApiJobsJobIdEpisodeNamespacePost({
        path: { job_id: jobId },
        body: { namespace },
        throwOnError: true,
    });
}

/** Stop suggesting TheTVDB's numbering for this show. */
export async function dismissTvdbSuggestion(tmdbId: number): Promise<void> {
    await dismissTvdbSuggestionApiShowsTmdbIdTvdbSuggestionDismissPost({ path: { tmdb_id: tmdbId }, throwOnError: true });
}

/** Refetch a disc's season roster, for every season asked about. */
export const invalidateRoster = (queryClient: QueryClient, jobId: number) =>
    queryClient.invalidateQueries({
        predicate: (query) =>
            (query.queryKey[0] as { _id?: string } | undefined)?._id === 'getSeasonRosterApiJobsJobIdSeasonRosterGet' &&
            jobIdOfKey(query.queryKey) === jobId,
    });
