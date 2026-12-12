import type { ArmedIdentity } from '../api/dashboard';
import type { Job } from '../api/queries';
import { isPhysical, promptKind, RIP_HOLD_REASON_PREFIX } from './discPhase';

/**
 * Where a drive stands:
 * - `reading`: a disc is in it and Engram is reading it;
 * - `waiting`: a disc is in it, unread, waiting on the user (held, or needs a name);
 * - `done`: the disc it was reading is finished with; swap in the next one;
 * - `failed`: the last disc failed; take it out;
 * - `empty`: nothing has been put in it since the list was cleared.
 */
export type DriveStatus = 'reading' | 'waiting' | 'done' | 'failed' | 'empty';

export interface DriveState {
    driveId: string;
    status: DriveStatus;
    job: Job | null;
    armed: ArmedIdentity | null;
}

const READING = new Set(['identifying', 'backing_up', 'ripping']);

function statusOf(job: Job | null): DriveStatus {
    if (!job) return 'empty';
    if (READING.has(job.state)) return 'reading';
    if (job.state === 'idle') return 'waiting';
    if (job.state === 'failed') return 'failed';
    if (job.state === 'review_needed') {
        // Before the rip the disc must stay in: held, or a question about its title.
        const preRip = !!job.review_reason?.startsWith(RIP_HOLD_REASON_PREFIX) || promptKind(job) !== null;
        return preRip ? 'waiting' : 'done';
    }
    return 'done';
}

/** Every drive Engram knows of (the server's list, armed drives, drives with discs on the list). */
export function driveStates(jobs: Job[], serverDrives: string[], armed: Record<string, ArmedIdentity>): DriveState[] {
    const latest = new Map<string, Job>();
    for (const job of jobs) {
        if (!isPhysical(job) || !job.drive_id) continue;
        const seen = latest.get(job.drive_id);
        if (!seen || job.id > seen.id) latest.set(job.drive_id, job);
    }
    const ids = [...new Set([...serverDrives, ...Object.keys(armed), ...latest.keys()])].sort();
    return ids.map((driveId) => {
        const job = latest.get(driveId) ?? null;
        return { driveId, status: statusOf(job), job, armed: armed[driveId] ?? null };
    });
}
