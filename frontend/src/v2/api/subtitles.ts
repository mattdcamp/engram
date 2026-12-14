/**
 * Reference subtitles uploaded by hand, for a TV disc in review whose show has
 * episodes Engram found no subtitles for. Preview reads the episode from each
 * file and writes nothing; commit saves the chosen files as the show's
 * references. Neither matches the disc again: that is a separate re-match.
 */
import type { ManualSubtitleCommitOutcome, ManualSubtitlePreviewResult } from './generated/types.gen';
import {
    commitManualSubtitlesApiJobsJobIdSubtitlesCommitPost,
    previewManualSubtitlesApiJobsJobIdSubtitlesPreviewPost,
} from './generated/sdk.gen';

export type SubtitlePreview = ManualSubtitlePreviewResult;
export type SubtitleOutcome = ManualSubtitleCommitOutcome;

/** The most files the server takes in one go. */
export const MAX_SUBTITLE_FILES = 60;

/** Which episode each file is for, and whether it can be used. Writes nothing. */
export async function previewSubtitles(
    jobId: number,
    files: { filename: string; content: string }[],
): Promise<SubtitlePreview[]> {
    const { data } = await previewManualSubtitlesApiJobsJobIdSubtitlesPreviewPost({
        path: { job_id: jobId },
        body: { files },
        throwOnError: true,
    });
    return data.results;
}

/** Save the chosen files as the show's reference subtitles. The server checks each one again. */
export async function commitSubtitles(
    jobId: number,
    files: { filename: string; season: number; episode: number; content: string }[],
): Promise<SubtitleOutcome[]> {
    const { data } = await commitManualSubtitlesApiJobsJobIdSubtitlesCommitPost({
        path: { job_id: jobId },
        body: { files },
        throwOnError: true,
    });
    return data.outcomes;
}
