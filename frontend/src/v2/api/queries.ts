/**
 * The v2 app's server data: TanStack Query options over the generated client,
 * under readable names. Screens use these, never `fetch` directly, so every
 * read shares one cache that the live WebSocket keeps current (see
 * `live/applyLiveMessage.ts`).
 */
import { reportRequestFailure, suggestsLostReach } from '../live/reach';
import { client } from './generated/client.gen';
import {
    previewReviewDestinationsApiJobsJobIdReviewDestinationsPost,
    submitReviewApiJobsJobIdReviewPost,
    submitReviewBatchApiJobsJobIdReviewBatchPost,
} from './generated/sdk.gen';
import {
    getJobApiJobsJobIdGetOptions,
    getJobApiJobsJobIdGetQueryKey,
    getJobTitlesApiJobsJobIdTitlesGetOptions,
    getJobTitlesApiJobsJobIdTitlesGetQueryKey,
    getJobPosterApiJobsJobIdPosterGetOptions,
    getReviewPlanApiJobsJobIdReviewPlanGetOptions,
    getReviewPlanApiJobsJobIdReviewPlanGetQueryKey,
    getSeasonRosterApiJobsJobIdSeasonRosterGetOptions,
    fileMovieAsExtrasApiJobsJobIdReviewFileAsExtrasPostMutation,
    llmMatchTitleApiJobsJobIdTitlesTitleIdLlmMatchPostMutation,
    reripTitleApiJobsJobIdTitlesTitleIdReripPostMutation,
    setJobNoteApiJobsJobIdNotePutMutation,
    startJobApiJobsJobIdStartPostMutation,
    submitReviewApiJobsJobIdReviewPostMutation,
    submitReviewBatchApiJobsJobIdReviewBatchPostMutation,
    listJobsApiJobsGetOptions,
    listJobsApiJobsGetQueryKey,
} from './generated/@tanstack/react-query.gen';

export type {
    JobResponse as Job,
    ReviewGroupResponse as ReviewGroup,
    ReviewPlanResponse as ReviewPlan,
    ReviewSourceResponse as ReviewSource,
    DestinationResponse as Destination,
    ComparisonResponse as Comparison,
    MediaFactsResponse as MediaFacts,
    ReviewTrackResponse as ReviewTrack,
    RosterEpisode,
    TitleResponse as Title,
} from './generated/types.gen';

// Absolute, so requests also work where relative URLs don't (tests); same
// origin as the page, so the Vite proxy and the production server both work.
// The header asks proxies that know it to answer an expired sign-in with a 401
// rather than a redirect (same origin, so no preflight).
client.setConfig({ baseUrl: globalThis.location?.origin ?? '', headers: { 'X-Requested-With': 'XMLHttpRequest' } });
// A failed request may mean the gateway sign-in ran out: let the notice check.
client.interceptors.error.use((error, response) => {
    if (suggestsLostReach(error, response?.status)) reportRequestFailure();
    return error;
});

export const jobsQuery = () => listJobsApiJobsGetOptions();
export const jobsKey = () => listJobsApiJobsGetQueryKey();

export const jobQuery = (jobId: number) => getJobApiJobsJobIdGetOptions({ path: { job_id: jobId } });
export const jobKey = (jobId: number) => getJobApiJobsJobIdGetQueryKey({ path: { job_id: jobId } });

export const titlesQuery = (jobId: number) =>
    getJobTitlesApiJobsJobIdTitlesGetOptions({ path: { job_id: jobId } });
export const titlesKey = (jobId: number) =>
    getJobTitlesApiJobsJobIdTitlesGetQueryKey({ path: { job_id: jobId } });

/** The server's review plan: groups, a reason per track, blockers, the one action. */
export const reviewPlanQuery = (jobId: number) =>
    getReviewPlanApiJobsJobIdReviewPlanGetOptions({ path: { job_id: jobId } });
export const reviewPlanKey = (jobId: number) =>
    getReviewPlanApiJobsJobIdReviewPlanGetQueryKey({ path: { job_id: jobId } });

/** The disc's TMDB poster URL (or null). Posters don't change, so it's cached for good. */
export const posterQuery = (jobId: number) => ({
    ...getJobPosterApiJobsJobIdPosterGetOptions({ path: { job_id: jobId } }),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    meta: { permanent: true },
});

/** A TV disc's season: every episode (code, name) and which tracks claim it. */
export const rosterQuery = (jobId: number, season?: number | null) =>
    getSeasonRosterApiJobsJobIdSeasonRosterGetOptions({
        path: { job_id: jobId },
        ...(season != null ? { query: { season } } : {}),
    });

// Review actions. Each runs the decision (and any filing) inside the request.
/** One movie track: file it as the movie (the other rips are deleted), or skip it. */
export const reviewTitleMutation = () => submitReviewApiJobsJobIdReviewPostMutation();
/** Several TV decisions at once ("S01E03", "extra", "skip"), filed together. */
export const reviewBatchMutation = () => submitReviewBatchApiJobsJobIdReviewBatchPostMutation();
/** Start the rip of a disc that is waiting before it. */
export const startRipMutation = () => startJobApiJobsJobIdStartPostMutation();

/** One choice on a review card, as the destination preview takes it. */
export interface DestinationDecision {
    title_id: number;
    /** TV: an episode code, `extra` or `skip`. Movie: left out for the feature. */
    episode_code?: string;
    edition?: string;
}

/**
 * Where the choices on a review card would file each track. Asked again when a
 * choice changes, and never part of the local copy: it is about choices that
 * exist only on the page.
 */
export const destinationsQuery = (jobId: number, decisions: DestinationDecision[]) => ({
    queryKey: ['review-destinations', jobId, decisions] as const,
    queryFn: async () => {
        const { data } = await previewReviewDestinationsApiJobsJobIdReviewDestinationsPost({
            path: { job_id: jobId },
            body: { decisions },
            throwOnError: true,
        });
        return data.destinations;
    },
    staleTime: 30_000,
    meta: { localCopy: false },
});

/** File a disc with the decisions given, outside any screen (used to approve several discs in a row). */
export async function approveDisc(
    jobId: number,
    approval:
        | { kind: 'movie'; body: { title_id: number } }
        | {
              kind: 'tv';
              body: {
                  decisions: { title_id: number; episode_code: string; conflict_resolution?: 'overwrite' | 'rename' | 'skip' }[];
              };
          },
): Promise<void> {
    const path = { job_id: jobId };
    if (approval.kind === 'movie') await submitReviewApiJobsJobIdReviewPost({ path, body: approval.body, throwOnError: true });
    else await submitReviewBatchApiJobsJobIdReviewBatchPost({ path, body: approval.body, throwOnError: true });
}

/** Rip one track again (it failed or came out wrong). The disc must be in the drive. */
export const reripMutation = () => reripTitleApiJobsJobIdTitlesTitleIdReripPostMutation();
/** A movie disc with no feature worth filing: file its tracks as extras of the movie. */
export const fileAsExtrasMutation = () => fileMovieAsExtrasApiJobsJobIdReviewFileAsExtrasPostMutation();
/** Ask the AI which episode a track is. It answers later, over the live connection. */
export const aiMatchMutation = () => llmMatchTitleApiJobsJobIdTitlesTitleIdLlmMatchPostMutation();

/** Write, change or remove (empty) the user's note on a disc. */
export const noteMutation = () => setJobNoteApiJobsJobIdNotePutMutation();

/** The server's reason for a failed request, in words. */
export function errorText(error: unknown): string {
    const detail = (error as { detail?: unknown } | null)?.detail;
    if (typeof detail === 'string') return detail;
    if (Array.isArray(detail) && typeof detail[0]?.msg === 'string') return detail[0].msg;
    if (error instanceof Error) return error.message;
    return 'Something went wrong. Try again.';
}

/** The job a generated query key is about, if any (`path.job_id`). */
export function jobIdOfKey(queryKey: readonly unknown[]): number | null {
    const head = queryKey[0] as { path?: { job_id?: unknown } } | undefined;
    const id = head?.path?.job_id;
    return typeof id === 'number' ? id : null;
}
