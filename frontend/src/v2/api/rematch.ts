/**
 * Matching a disc's tracks again from review. Every call starts the work and
 * returns; the answers arrive over the live connection (`title_update`,
 * `job_update`), which refreshes the review plan.
 */
import {
    rematchConflictApiJobsJobIdRematchConflictPost,
    rematchJobApiJobsJobIdRematchPost,
    rematchTitleApiJobsJobIdTitlesTitleIdRematchPost,
} from './generated/sdk.gen';

/** Where a track's match should come from: Engram's own audio match, or TheDiscDB's stored answer. */
export type MatchSource = 'engram' | 'discdb';

/**
 * Match one track again. `deep` listens to more of it and wants more votes
 * (slower, for a track Engram was unsure of). The job stays in review; the
 * track is "matching" until its answer comes back, and the answer always
 * waits here for a person.
 */
export async function rematchTrack(jobId: number, titleId: number, source: MatchSource, deep = false): Promise<void> {
    await rematchTitleApiJobsJobIdTitlesTitleIdRematchPost({
        path: { job_id: jobId, title_id: titleId },
        body: { source_preference: source, deep },
        throwOnError: true,
    });
}

/** Match several tracks again, one after another (the server has no batch call). */
export async function rematchTracks(jobId: number, titleIds: number[]): Promise<void> {
    for (const titleId of titleIds) await rematchTrack(jobId, titleId, 'engram');
}

/**
 * Match every track of a TV disc again. The disc leaves review for matching
 * while it runs, as a new disc would.
 */
export async function rematchDisc(jobId: number): Promise<void> {
    await rematchJobApiJobsJobIdRematchPost({
        path: { job_id: jobId },
        body: { source_preference: 'engram' },
        throwOnError: true,
    });
}

/** What the server did with a contested episode: the tracks it re-matches and those it could not. */
export interface ConflictRematch {
    title_ids: number[];
    skipped: { title_id: number; reason?: string }[];
}

/** Deep re-match every track the server has on one episode, so the tie can break either way. */
export async function rematchConflict(jobId: number, episodeCode: string): Promise<ConflictRematch> {
    const { data } = await rematchConflictApiJobsJobIdRematchConflictPost({
        path: { job_id: jobId },
        body: { episode_code: episodeCode },
        throwOnError: true,
    });
    const answer = (data ?? {}) as Partial<ConflictRematch>;
    return { title_ids: answer.title_ids ?? [], skipped: answer.skipped ?? [] };
}
