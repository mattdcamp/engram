/**
 * The v2 app's server data: TanStack Query options over the generated client,
 * under readable names. Screens use these, never `fetch` directly, so every
 * read shares one cache that the live WebSocket keeps current (see
 * `live/applyLiveMessage.ts`).
 */
import { client } from './generated/client.gen';
import {
    getJobApiJobsJobIdGetOptions,
    getJobApiJobsJobIdGetQueryKey,
    getJobTitlesApiJobsJobIdTitlesGetOptions,
    getJobTitlesApiJobsJobIdTitlesGetQueryKey,
    getJobPosterApiJobsJobIdPosterGetOptions,
    getReviewPlanApiJobsJobIdReviewPlanGetOptions,
    getReviewPlanApiJobsJobIdReviewPlanGetQueryKey,
    getSeasonRosterApiJobsJobIdSeasonRosterGetOptions,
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
    ReviewTrackResponse as ReviewTrack,
    RosterEpisode,
    TitleResponse as Title,
} from './generated/types.gen';

// Absolute, so requests also work where relative URLs don't (tests); same
// origin as the page, so the Vite proxy and the production server both work.
client.setConfig({ baseUrl: globalThis.location?.origin ?? '' });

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
export const rosterQuery = (jobId: number) =>
    getSeasonRosterApiJobsJobIdSeasonRosterGetOptions({ path: { job_id: jobId } });

// Review actions. Each runs the decision (and any filing) inside the request.
/** One movie track: file it as the movie (the other rips are deleted), or skip it. */
export const reviewTitleMutation = () => submitReviewApiJobsJobIdReviewPostMutation();
/** Several TV decisions at once ("S01E03", "extra", "skip"), filed together. */
export const reviewBatchMutation = () => submitReviewBatchApiJobsJobIdReviewBatchPostMutation();
/** Start the rip of a disc that is waiting before it. */
export const startRipMutation = () => startJobApiJobsJobIdStartPostMutation();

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
