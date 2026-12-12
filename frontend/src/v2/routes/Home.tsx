import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { jobsQuery, type Job } from '../api/queries';
import { jobName, plural } from '../format';
import { JobStatus } from '../ui/JobStatus';
import { FINISHED } from '../ui/jobStates';
import { Poster } from '../ui/Poster';

function DiscCard({ job }: { job: Job }) {
    const needsYou = job.state === 'review_needed';
    return (
        <li id={`job-${job.id}`} className="flex scroll-mt-20 items-center gap-4 rounded-2xl bg-surface p-3 pr-4 ring-1 ring-line/70">
            <Poster job={job} />
            <div className="min-w-0 flex-1">
                <p className="font-semibold tracking-tight break-words">{jobName(job)}</p>
                <p className="mt-0.5 text-sm break-words text-muted">
                    {needsYou && job.review_reason
                        ? job.review_reason
                        : `${job.volume_label} · ${plural(job.total_titles, 'track')}`}
                </p>
                <div className="mt-1.5">
                    <JobStatus job={job} />
                </div>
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
    const needYou = newest.filter((j) => j.state === 'review_needed');

    if (newest.length === 0) {
        return <p className="py-24 text-center text-muted">No discs right now.</p>;
    }

    return (
        <div className="flex flex-col gap-8">
            <Section title="Needs you" jobs={needYou} />
            <Section title="Working" jobs={newest.filter((j) => j.state !== 'review_needed' && !FINISHED.has(j.state))} />
            <Section title="Recent" jobs={newest.filter((j) => FINISHED.has(j.state))} />
        </div>
    );
}
