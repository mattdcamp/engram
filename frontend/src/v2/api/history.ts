/**
 * History's server data: the paged list (infinite scroll), one disc's record,
 * removing records, and edits after filing. Screens use these names, never the
 * generated client directly.
 */
import type { InfiniteData } from '@tanstack/react-query';
// Sets the client's base URL, which is part of every query key.
import './queries';
import {
    amendTitleApiJobsJobIdTitlesTitleIdAmendPostMutation,
    applyHistoryEditApiHistoryJobIdEditApplyPostMutation,
    getHistoryDetailApiHistoryJobIdGetOptions,
    getHistoryDetailApiHistoryJobIdGetQueryKey,
    getJobDetailApiJobsJobIdDetailGetOptions,
    getJobHistoryApiJobsHistoryGetInfiniteOptions,
    getJobHistoryApiJobsHistoryGetOptions,
    getJobStatsApiJobsStatsGetOptions,
    getLibraryDriftApiHistoryDriftGetOptions,
    getSpotChecksApiHistorySpotChecksGetOptions,
    openJobStagingApiJobsJobIdOpenStagingPostMutation,
    previewHistoryEditApiHistoryJobIdEditPreviewPostMutation,
    removeFromHistoryApiHistoryJobIdDeleteMutation,
    removeManyFromHistoryApiHistoryRemovePostMutation,
    tmdbSearchApiTmdbSearchGetOptions,
} from './generated/@tanstack/react-query.gen';
import type { GetJobHistoryApiJobsHistoryGetData, HistoryJobResponse } from './generated/types.gen';

export type {
    EditApplyResponse as EditResult,
    EditPlanResponse as EditPlan,
    EditRequest,
    HistoryDetailResponse as HistoryDetail,
    HistoryEditResponse as HistoryEdit,
    HistoryJobResponse as HistoryJob,
    HistoryPick,
    HistoryTrackResponse as HistoryTrack,
    IdentityPick,
    ProblemResponse as EditProblem,
} from './generated/types.gen';

/** How many discs one page of the list holds. A shorter page is the last. */
export const HISTORY_PAGE_SIZE = 30;

/** `review` is not an outcome on the server: it lists discs still waiting in review (`state=review_needed`). */
export type HistoryOutcomeFilter = 'filed' | 'failed' | 'cancelled' | 'review';
export type HistoryTypeFilter = 'movie' | 'tv';

/** The list's search and filters, as kept in the page address. */
export interface HistoryFilters {
    q?: string;
    type?: HistoryTypeFilter;
    outcome?: HistoryOutcomeFilter;
    from?: string;
    to?: string;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Read the filters from the address, dropping anything malformed. */
export function parseHistoryFilters(search: Record<string, unknown>): HistoryFilters {
    const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
    const filters: HistoryFilters = {};
    const q = text(search.q);
    if (q) filters.q = q.slice(0, 200);
    if (search.type === 'movie' || search.type === 'tv') filters.type = search.type;
    if (search.outcome === 'filed' || search.outcome === 'failed' || search.outcome === 'cancelled' || search.outcome === 'review') {
        filters.outcome = search.outcome;
    }
    const from = text(search.from);
    if (from && DATE.test(from)) filters.from = from;
    const to = text(search.to);
    if (to && DATE.test(to)) filters.to = to;
    return filters;
}

function historyQueryParams(filters: HistoryFilters): NonNullable<GetJobHistoryApiJobsHistoryGetData['query']> {
    return {
        per_page: HISTORY_PAGE_SIZE,
        ...(filters.q ? { q: filters.q } : {}),
        ...(filters.type ? { content_type: filters.type } : {}),
        ...(filters.outcome === 'review' ? { state: 'review_needed' as const } : filters.outcome ? { outcome: filters.outcome } : {}),
        ...(filters.from ? { date_from: filters.from } : {}),
        ...(filters.to ? { date_to: filters.to } : {}),
    };
}

/** Where the server hands out History as a CSV file, with the list's search and filters applied. */
export function historyExportUrl(filters: HistoryFilters): string {
    const { per_page: _page, ...query } = historyQueryParams(filters);
    const search = new URLSearchParams(query as Record<string, string>).toString();
    return `/api/history/export.csv${search ? `?${search}` : ''}`;
}

/** The few discs in History that best match what was typed (for the command palette). A search, so never kept. */
export const historySearchQuery = (text: string) => ({
    ...getJobHistoryApiJobsHistoryGetOptions({ query: { q: text, per_page: 8 } }),
    staleTime: 30_000,
    meta: { localCopy: false },
});

/** Everything ripped, newest first, a page at a time; the server searches and filters. */
export const historyListQuery = (filters: HistoryFilters) => ({
    ...getJobHistoryApiJobsHistoryGetInfiniteOptions({ query: historyQueryParams(filters) }),
    initialPageParam: 1,
    getNextPageParam: (last: HistoryJobResponse[], pages: HistoryJobResponse[][]) =>
        last.length < HISTORY_PAGE_SIZE ? undefined : pages.length + 1,
});

export type HistoryPages = InfiniteData<HistoryJobResponse[]>;

/** Every cached History list, whatever its filters (to refresh after a change). */
export const isHistoryListKey = (queryKey: readonly unknown[]): boolean =>
    (queryKey[0] as { _id?: string } | undefined)?._id === 'getJobHistoryApiJobsHistoryGet';

/**
 * Filed tracks whose file is gone from where Engram put it. The server looks at
 * the disk for each one, so this is asked at most every few minutes.
 */
export const historyDriftQuery = () => ({
    ...getLibraryDriftApiHistoryDriftGetOptions(),
    staleTime: 5 * 60_000,
});

/** Episodes filed on a weak match that nobody has confirmed or changed, newest first. */
export const spotChecksQuery = () => ({
    ...getSpotChecksApiHistorySpotChecksGetOptions(),
    staleTime: 60_000,
});

/** One disc's History record: tracks, choices, earlier rips, edits. */
export const historyDetailQuery = (jobId: number) =>
    getHistoryDetailApiHistoryJobIdGetOptions({ path: { job_id: jobId } });
export const historyDetailKey = (jobId: number) =>
    getHistoryDetailApiHistoryJobIdGetQueryKey({ path: { job_id: jobId } });

/** Remove one disc from History (the record only; library files stay). */
export const removeFromHistoryMutation = () => removeFromHistoryApiHistoryJobIdDeleteMutation();
/** Remove several discs from History (the records only). */
export const removeManyFromHistoryMutation = () => removeManyFromHistoryApiHistoryRemovePostMutation();

/** What an edit would do (every move, every problem). Changes nothing. */
export const previewEditMutation = () => previewHistoryEditApiHistoryJobIdEditPreviewPostMutation();
/** Carry out exactly the previewed edit. */
export const applyEditMutation = () => applyHistoryEditApiHistoryJobIdEditApplyPostMutation();
/**
 * Discard a track already in the library. The server does not delete the file:
 * it moves it into the show's Extras folder, as for an extra, and withdraws any
 * fingerprint shared for it (`job_manager.amend_title_assignment`).
 */
export const amendTrackMutation = () => amendTitleApiJobsJobIdTitlesTitleIdAmendPostMutation();

export interface TmdbResult {
    tmdb_id: number;
    name: string;
    type: 'tv' | 'movie';
    year: string;
    poster_path?: string | null;
}

/** TMDB titles matching a search (the same search v1's re-identify uses). */
export const tmdbSearchQuery = (query: string) => ({
    ...tmdbSearchApiTmdbSearchGetOptions({ query: { query } }),
    enabled: query.trim().length >= 2,
    staleTime: 5 * 60_000,
    select: (data: unknown): TmdbResult[] => {
        const results = (data as { results?: unknown } | null)?.results;
        return Array.isArray(results) ? (results as TmdbResult[]) : [];
    },
});

/** Whether the CSV export can hold what the list shows (it can't filter to discs waiting in review). */
export const canExportHistory = (filters: HistoryFilters): boolean => filters.outcome !== 'review';

/**
 * Totals for the discs the list shows (same search and filters), and the discs
 * added per day over the last 14 days, oldest first.
 */
export const historyStatsQuery = (filters: HistoryFilters) => {
    const { per_page: _page, ...query } = historyQueryParams(filters);
    return { ...getJobStatsApiJobsStatsGetOptions({ query }), staleTime: 60_000, meta: { localCopy: false } };
};

/**
 * The job's own record behind a History page: staging and library folders,
 * subtitle download counts, the disc's content hash and TheDiscDB match. A
 * finished disc's record rarely changes, so it is asked for once a minute at most.
 */
export const jobRecordQuery = (jobId: number) => ({
    ...getJobDetailApiJobsJobIdDetailGetOptions({ path: { job_id: jobId } }),
    staleTime: 60_000,
});

/**
 * Open a failed job's staging folder in the file manager of the machine running
 * Engram. Host-only, so offered only when the recovery answer says `can_open`.
 */
export const openStagingMutation = () => openJobStagingApiJobsJobIdOpenStagingPostMutation();
