import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { discSummariesQuery, type DiscSummary } from '../api/dashboard';
import { jobsQuery, type Job } from '../api/queries';
import { DiscCard } from '../dashboard/DiscCard';
import { needsYou } from '../dashboard/discPhase';
import { Drives } from '../dashboard/Drives';
import { FinishedSection } from '../dashboard/FinishedSection';
import { SinceLastVisit } from '../dashboard/SinceLastVisit';
import { Storage } from '../dashboard/Storage';
import { ActiveSetPanel } from '../sets/ActiveSetPanel';
import { useTabTitle } from '../dashboard/useTabTitle';
import { FINISHED } from '../ui/jobStates';

function Section({
    label,
    heading,
    jobs,
    summaries,
    reviewAll = false,
}: {
    label: string;
    heading: string;
    jobs: Job[];
    summaries: Map<number, DiscSummary>;
    /** Offer the review queue, where these discs are worked through one after another. */
    reviewAll?: boolean;
}) {
    if (jobs.length === 0) return null;
    return (
        <section aria-label={label}>
            <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <h2 className="text-sm font-semibold text-muted">{heading}</h2>
                {reviewAll && (
                    <Link
                        to="/review"
                        className="ml-auto rounded-md bg-accent px-3 py-1 text-sm font-medium text-on-accent hover:opacity-90"
                    >
                        {jobs.length === 1 ? 'Review it' : `Review all ${jobs.length}`}
                    </Link>
                )}
            </div>
            <ul className="flex flex-col gap-2">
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
        <div className="flex flex-col gap-5">
            <Storage />
            <SinceLastVisit />
            <ActiveSetPanel />
            <Drives jobs={newest} />
            {newest.length === 0 && <p className="py-16 text-center text-muted">No discs right now.</p>}
            <Section
                label="Needs you"
                heading={needYou.length === 1 ? '1 disc needs you' : `${needYou.length} discs need you`}
                jobs={needYou}
                summaries={summaries}
                reviewAll={needYou.some((job) => job.state === 'review_needed')}
            />
            <Section label="Working" heading="Working" jobs={working} summaries={summaries} />
            {finished.length > 0 && <FinishedSection jobs={finished} summaries={summaries} />}
        </div>
    );
}
