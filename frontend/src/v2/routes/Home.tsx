import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { jobsQuery, type Job } from '../api/queries';
import { jobName } from '../format';
import { Poster } from '../ui/Poster';

const STATE_LABELS: Record<string, string> = {
    idle: 'Waiting',
    identifying: 'Identifying',
    review_needed: 'Needs you',
    backing_up: 'Backing up',
    ripping: 'Ripping',
    matching: 'Matching',
    organizing: 'Filing',
    completed: 'Done',
    failed: 'Failed',
};

const WORKING = new Set(['identifying', 'backing_up', 'ripping', 'matching', 'organizing']);
const FINISHED = new Set(['completed', 'failed']);

function DiscCard({ job }: { job: Job }) {
    const needsYou = job.state === 'review_needed';
    const working = WORKING.has(job.state);
    const progress = Math.round(job.progress_percent);
    return (
        <li className="flex items-center gap-4 rounded-2xl bg-surface p-3 pr-4 ring-1 ring-line/70">
            <Poster job={job} />
            <div className="min-w-0 flex-1">
                <p className="truncate font-semibold tracking-tight">{jobName(job)}</p>
                <p className="mt-0.5 truncate text-sm text-muted">
                    {needsYou && job.review_reason ? job.review_reason : `${job.volume_label} · ${job.total_titles} tracks`}
                </p>
                <p
                    className={`mt-1.5 text-xs font-medium ${
                        needsYou ? 'text-accent' : job.state === 'failed' ? 'text-bad' : 'text-faint'
                    }`}
                >
                    {STATE_LABELS[job.state] ?? job.state}
                    {working && progress > 0 && <span className="tabular-nums"> · {progress}%</span>}
                </p>
                {working && (
                    <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-raised" aria-hidden>
                        <div
                            className="h-full rounded-full bg-accent transition-[width] duration-700"
                            style={{ width: `${Math.min(100, Math.max(2, progress))}%` }}
                        />
                    </div>
                )}
            </div>
            {needsYou && (
                <Link
                    to="/review/$jobId"
                    params={{ jobId: job.id }}
                    className="shrink-0 rounded-full bg-accent px-4 py-2 text-sm font-medium text-on-accent hover:opacity-90"
                >
                    Review
                </Link>
            )}
        </li>
    );
}

function Section({ title, jobs }: { title: string; jobs: Job[] }) {
    if (jobs.length === 0) return null;
    return (
        <section aria-label={title}>
            <h2 className="mb-3 text-sm font-medium text-muted">{title}</h2>
            <ul className="flex flex-col gap-2.5">
                {jobs.map((job) => (
                    <DiscCard key={job.id} job={job} />
                ))}
            </ul>
        </section>
    );
}

/** v2 home: the discs Engram is working on, the ones that need you first. */
export function Home() {
    const { data: jobs } = useSuspenseQuery(jobsQuery());
    const newest = [...jobs].sort((a, b) => b.id - a.id);

    if (newest.length === 0) {
        return <p className="py-24 text-center text-muted">No discs right now.</p>;
    }

    return (
        <div className="flex flex-col gap-8">
            <Section title="Needs you" jobs={newest.filter((j) => j.state === 'review_needed')} />
            <Section title="Working" jobs={newest.filter((j) => j.state !== 'review_needed' && !FINISHED.has(j.state))} />
            <Section title="Recent" jobs={newest.filter((j) => FINISHED.has(j.state))} />
        </div>
    );
}
