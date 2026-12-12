import type { Job } from '../api/queries';
import { timeLeft } from '../format';
import { STATE_LABELS, WORKING } from './jobStates';

/**
 * Where a disc stands, live: what Engram is doing with it, how far along and
 * how fast, and in words what went wrong if it failed or stalled.
 */
export function JobStatus({ job }: { job: Job }) {
    const working = WORKING.has(job.state);
    const progress = Math.round(job.progress_percent);
    const facts: string[] = [];
    if (working) {
        if (job.state === 'ripping' && job.current_title > 0 && job.total_titles > 1) {
            facts.push(`track ${job.current_title} of ${job.total_titles}`);
        }
        if (progress > 0) facts.push(`${progress}%`);
        if (job.current_speed) facts.push(job.current_speed);
        if (job.eta_seconds > 0) facts.push(timeLeft(job.eta_seconds));
    }
    if (job.state === 'failed' && !job.error_message) {
        facts.push('no reason recorded');
    }
    const tone =
        job.state === 'review_needed'
            ? 'text-accent'
            : job.state === 'failed'
              ? 'text-bad'
              : job.state === 'completed'
                ? 'text-good'
                : 'text-muted';
    const stalledMinutes = job.stalled_for_seconds ? Math.round(job.stalled_for_seconds / 60) : 0;
    return (
        <div data-status={job.state}>
            <p className={`text-xs font-medium ${tone}`}>
                {STATE_LABELS[job.state] ?? job.state}
                {facts.length > 0 && <span className="font-normal text-muted tabular-nums"> · {facts.join(' · ')}</span>}
            </p>
            {working && (
                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-raised" aria-hidden>
                    <div
                        className="h-full rounded-full bg-accent transition-[width] duration-700"
                        style={{ width: `${Math.min(100, Math.max(2, progress))}%` }}
                    />
                </div>
            )}
            {working && job.looks_stuck && (
                <p className="mt-1 text-xs text-warn">
                    No progress{stalledMinutes ? ` for ${stalledMinutes} min` : ''}. It may be stuck.
                </p>
            )}
            {job.state === 'failed' && job.error_message && (
                <p className="mt-1 text-sm break-words text-bad">{job.error_message}</p>
            )}
        </div>
    );
}
