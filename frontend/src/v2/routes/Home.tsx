import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { discSummariesQuery, type DiscSummary } from '../api/dashboard';
import { jobsQuery, type Job } from '../api/queries';
import { DiscCard } from '../dashboard/DiscCard';
import { needsYou } from '../dashboard/discPhase';
import { Drives } from '../dashboard/Drives';
import { FinishedSection } from '../dashboard/FinishedSection';
import { Storage } from '../dashboard/Storage';
import { useTabTitle } from '../dashboard/useTabTitle';
import { FINISHED } from '../ui/jobStates';

function Section({ label, heading, jobs, summaries }: { label: string; heading: string; jobs: Job[]; summaries: Map<number, DiscSummary> }) {
    if (jobs.length === 0) return null;
    return (
        <section aria-label={label}>
            <h2 className="mb-3 text-sm font-medium text-muted">{heading}</h2>
            <ul className="flex flex-col gap-2.5">
                {jobs.map((job) => (
                    <DiscCard key={job.id} job={job} summary={summaries.get(job.id)} />
                ))}
            </ul>
        </section>
    );
}

/** v2 home: the drives, the discs that need you, the ones Engram is working on, then the finished ones. */
export function Home() {
    const { data: jobs } = useSuspenseQuery(jobsQuery());
    const { data: summaryList } = useQuery(discSummariesQuery());
    const summaries = new Map((summaryList ?? []).map((summary) => [summary.job_id, summary]));
    const newest = [...jobs].sort((a, b) => b.id - a.id);
    const needYou = newest.filter((job) => !FINISHED.has(job.state) && needsYou(job));
    const working = newest.filter((job) => !FINISHED.has(job.state) && !needsYou(job));
    const finished = newest.filter((job) => FINISHED.has(job.state));
    useTabTitle(needYou.length);

    return (
        <div className="flex flex-col gap-6">
            <Storage />
            <Drives jobs={newest} />
            {newest.length === 0 && <p className="py-16 text-center text-muted">No discs right now.</p>}
            <Section
                label="Needs you"
                heading={needYou.length === 1 ? '1 disc needs you' : `${needYou.length} discs need you`}
                jobs={needYou}
                summaries={summaries}
            />
            <Section label="Working" heading="Working" jobs={working} summaries={summaries} />
            {finished.length > 0 && <FinishedSection jobs={finished} summaries={summaries} />}
        </div>
    );
}
