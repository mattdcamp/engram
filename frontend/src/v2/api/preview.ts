/**
 * Previewing a ripped track in the page: the probe (duration, chapters, size)
 * as a query, and URLs for the stills and the low-res stream. Stills and the
 * stream are loaded by `<img>` and `<video>` themselves, so they are URLs, not
 * queries; they are built by the generated client so the paths and parameter
 * names can't drift from the backend.
 */
import { client } from './generated/client.gen';
import { getTrackPreviewInfoApiJobsJobIdTitlesTitleIdPreviewInfoGetOptions } from './generated/@tanstack/react-query.gen';
import type {
    GetTrackPreviewFrameApiJobsJobIdTitlesTitleIdPreviewFrameGetData as FrameData,
    GetTrackPreviewStreamApiJobsJobIdTitlesTitleIdPreviewStreamGetData as StreamData,
} from './generated/types.gen';
import './queries'; // sets the client's base URL

export type { PreviewChapter, PreviewInfoResponse as PreviewInfo } from './generated/types.gen';

/** The server takes stills on a 2 s grid; asking on the same grid reuses cached URLs. */
export const FRAME_STEP_SECONDS = 2;

/** Duration, chapters, shown size and whether the track can be previewed. A file doesn't change under review. */
export const previewInfoQuery = (jobId: number, titleId: number) => ({
    ...getTrackPreviewInfoApiJobsJobIdTitlesTitleIdPreviewInfoGetOptions({
        path: { job_id: jobId, title_id: titleId },
    }),
    staleTime: Infinity,
    retry: false,
});

/** A time snapped to the stills grid. */
export function frameTime(seconds: number): number {
    return Math.max(0, Math.round(seconds / FRAME_STEP_SECONDS) * FRAME_STEP_SECONDS);
}

/** The JPEG still nearest `seconds`. `version` (from the info) keeps a re-rip from showing stale stills. */
export function previewFrameUrl(
    jobId: number,
    titleId: number,
    seconds: number,
    { width, version }: { width?: number; version?: string } = {},
): string {
    const query: NonNullable<FrameData['query']> = { t: frameTime(seconds) };
    if (width) query.w = width;
    if (version) query.v = version;
    return client.buildUrl<FrameData>({
        url: '/api/jobs/{job_id}/titles/{title_id}/preview/frame',
        path: { job_id: jobId, title_id: titleId },
        query,
    });
}

/** A low-res MP4 of the track from `start`. Its clock starts at 0, so the track position is `start + currentTime`. */
export function previewStreamUrl(jobId: number, titleId: number, start: number): string {
    return client.buildUrl<StreamData>({
        url: '/api/jobs/{job_id}/titles/{title_id}/preview/stream',
        path: { job_id: jobId, title_id: titleId },
        query: { start: Math.max(0, Math.round(start * 10) / 10) },
    });
}
