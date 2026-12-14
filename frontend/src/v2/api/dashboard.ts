/**
 * The dashboard's server data and actions, under readable names (kept apart
 * from `queries.ts` so the review screen and the dashboard can change
 * independently). Every action is a mutation over the generated client; the
 * screen turns each into a command (`dashboard/useDiscCommands.ts`).
 */
import type { InfiniteData } from '@tanstack/react-query';
import {
    advanceJobApiJobsJobIdAdvancePostMutation,
    cancelJobApiJobsJobIdCancelPostMutation,
    clearCompletedJobsApiJobsCompletedDeleteMutation,
    disarmManualIdentityApiManualDisarmPostMutation,
    armManualIdentityApiManualArmPostMutation,
    ejectJobDiscApiJobsJobIdEjectPostMutation,
    getDiscSummariesApiDashboardDiscsGetOptions,
    getDiscSummariesApiDashboardDiscsGetQueryKey,
    getJobHistoryApiJobsHistoryGetInfiniteOptions,
    getJobHistoryApiJobsHistoryGetOptions,
    getJobHistoryApiJobsHistoryGetInfiniteQueryKey,
    getJobRecoveryApiJobsJobIdRecoveryGetOptions,
    getParkedDiscsApiParkedDiscsGetOptions,
    getParkedDiscsApiParkedDiscsGetQueryKey,
    getStorageApiStorageGetOptions,
    getStorageApiStorageGetQueryKey,
    listArmedDrivesApiManualArmedGetOptions,
    listArmedDrivesApiManualArmedGetQueryKey,
    listDrivesApiDrivesGetOptions,
    listDrivesApiDrivesGetQueryKey,
    reripTitleApiJobsJobIdTitlesTitleIdReripPostMutation,
    retryJobFromStagingApiJobsJobIdRetryFromStagingPostMutation,
    skipRipTitleApiJobsJobIdTitlesTitleIdSkipRipPostMutation,
    setDiscEpisodesApiJobsJobIdDiscEpisodesPutMutation,
    startJobApiJobsJobIdStartPostMutation,
    stopRipTitleApiJobsJobIdTitlesTitleIdStopRipPostMutation,
    unskipRipTitleApiJobsJobIdTitlesTitleIdUnskipRipPostMutation,
} from './generated/@tanstack/react-query.gen';
import type { HistoryJobResponse } from './generated/types.gen';
import { titlesQuery, type Title } from './queries';

export type {
    DiscSummaryResponse as DiscSummary,
    RepeatDiscResponse as RepeatDisc,
    SpaceWarningResponse as SpaceWarning,
    StorageVolumeResponse as StorageVolume,
    HistoryJobResponse as HistoryJob,
} from './generated/types.gen';

/**
 * A title as the dashboard sees it: the REST shape plus what only the live
 * `title_update` message carries (rip and match progress, the failure text).
 */
export type LiveTitle = Title & {
    match_progress?: number | null;
    actual_size_bytes?: number | null;
    expected_size_bytes?: number | null;
    error_message?: string | null;
};

/** Fields only the WebSocket sends; a REST refetch must not drop them while the track is in the same state. */
const LIVE_ONLY = ['match_progress', 'actual_size_bytes', 'expected_size_bytes', 'error_message'] as const;

/** Keep live-only progress across a refetch, so a bar never falls back to nothing mid-track. */
export function keepLiveFields(previous: unknown, next: unknown): unknown {
    if (!Array.isArray(previous) || !Array.isArray(next)) return next;
    const before = new Map((previous as LiveTitle[]).map((title) => [title.id, title]));
    return (next as LiveTitle[]).map((title) => {
        const old = before.get(title.id);
        if (!old || old.state !== title.state) return title;
        const carried: Partial<LiveTitle> = {};
        for (const key of LIVE_ONLY) {
            if (old[key] != null && title[key] == null) Object.assign(carried, { [key]: old[key] });
        }
        return Object.keys(carried).length ? { ...title, ...carried } : title;
    });
}

/** A disc's tracks, with live progress kept across refetches. */
export const liveTitlesQuery = (jobId: number) => ({
    ...titlesQuery(jobId),
    structuralSharing: keepLiveFields,
});

/** Repeat-disc and won't-fit notes for every disc on the dashboard, in one request. */
export const discSummariesQuery = () => getDiscSummariesApiDashboardDiscsGetOptions();
export const discSummariesKey = () => getDiscSummariesApiDashboardDiscsGetQueryKey();

/** Free space on staging and the libraries. */
export const storageQuery = () => ({ ...getStorageApiStorageGetOptions(), refetchInterval: 5 * 60_000 });
export const storageKey = () => getStorageApiStorageGetQueryKey();

/** The optical drives the server can see. */
export const drivesQuery = () => listDrivesApiDrivesGetOptions();
export const drivesKey = () => listDrivesApiDrivesGetQueryKey();

/** Drives armed with an identity for their next disc: `{armed: {drive_id: identity}}`. */
export const armedDrivesQuery = () => listArmedDrivesApiManualArmedGetOptions();
export const armedDrivesKey = () => listArmedDrivesApiManualArmedGetQueryKey();

/** Discs inserted before setup was finished: `{discs: [{drive_id, volume_label}]}`. */
export const parkedDiscsQuery = () => getParkedDiscsApiParkedDiscsGetOptions();
export const parkedDiscsKey = () => getParkedDiscsApiParkedDiscsGetQueryKey();

/** Whether a failed job can be run again from the files it already ripped, and why not. */
export const recoveryQuery = (jobId: number) => getJobRecoveryApiJobsJobIdRecoveryGetOptions({ path: { job_id: jobId } });

export const FINISHED_PAGE = 20;
const historyOptions = { query: { per_page: FINISHED_PAGE } };
/** Finished jobs, newest first, a page at a time (the dashboard list keeps only the newest ten). */
export const finishedPagesQuery = () => ({
    ...getJobHistoryApiJobsHistoryGetInfiniteOptions(historyOptions),
    initialPageParam: 1,
    getNextPageParam: (last: HistoryJobResponse[], pages: HistoryJobResponse[][]) =>
        last.length < FINISHED_PAGE ? undefined : pages.length + 1,
});
export const finishedPagesKey = () => getJobHistoryApiJobsHistoryGetInfiniteQueryKey(historyOptions);

/**
 * The discs that finished on or after the day of `since` (an ISO time), newest
 * first. The server filters by whole days, so the caller drops the ones from
 * earlier that day.
 */
export const finishedSinceQuery = (since: string) => ({
    ...getJobHistoryApiJobsHistoryGetOptions({ query: { date_from: since.slice(0, 10), per_page: 100 } }),
    staleTime: 30_000,
});
export type FinishedPages = InfiniteData<HistoryJobResponse[]>;

export interface ArmedIdentity {
    title: string;
    content_type: string;
    season: number | null;
    tmdb_id: number | null;
    disc_number: number | null;
}
export interface ParkedDisc {
    drive_id: string;
    volume_label: string;
}

// Actions.
export const cancelMutation = () => cancelJobApiJobsJobIdCancelPostMutation();
export const ejectMutation = () => ejectJobDiscApiJobsJobIdEjectPostMutation();
export const advanceMutation = () => advanceJobApiJobsJobIdAdvancePostMutation();
export const startMutation = () => startJobApiJobsJobIdStartPostMutation();
export const retryMutation = () => retryJobFromStagingApiJobsJobIdRetryFromStagingPostMutation();
export const skipTrackMutation = () => skipRipTitleApiJobsJobIdTitlesTitleIdSkipRipPostMutation();
export const unskipTrackMutation = () => unskipRipTitleApiJobsJobIdTitlesTitleIdUnskipRipPostMutation();
export const reripTrackMutation = () => reripTitleApiJobsJobIdTitlesTitleIdReripPostMutation();
/** The episodes printed on a TV disc (`{first, last}`, both null clears); matching then considers only those. */
export const discEpisodesMutation = () => setDiscEpisodesApiJobsJobIdDiscEpisodesPutMutation();
/** Stop the track being ripped and discard it (refused unless `stop_track_enabled` is on). */
export const stopTrackMutation = () => stopRipTitleApiJobsJobIdTitlesTitleIdStopRipPostMutation();
/** Soft-deletes every finished job: off the dashboard, still in History. */
export const clearFinishedMutation = () => clearCompletedJobsApiJobsCompletedDeleteMutation();
export const armMutation = () => armManualIdentityApiManualArmPostMutation();
export const disarmMutation = () => disarmManualIdentityApiManualDisarmPostMutation();
