import { useSuspenseQuery } from '@tanstack/react-query';
import { jobsQuery, type Job } from '../api/queries';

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

function jobName(job: Job): string {
    const title = job.tmdb_name || job.detected_title || job.volume_label || `Job ${job.id}`;
    if (job.content_type === 'tv' && job.detected_season != null) return `${title} · Season ${job.detected_season}`;
    return job.tmdb_year ? `${title} (${job.tmdb_year})` : title;
}

/** v2 home: the discs Engram is working on, the ones that need you first. */
export function Home() {
    const { data: jobs } = useSuspenseQuery(jobsQuery());
    const ordered = [...jobs].sort(
        (a, b) => Number(b.state === 'review_needed') - Number(a.state === 'review_needed') || b.id - a.id,
    );

    if (ordered.length === 0) {
        return <p className="py-12 text-center text-sv-ink-dim">No discs right now.</p>;
    }

    return (
        <ul className="flex flex-col gap-2">
            {ordered.map((job) => (
                <li
                    key={job.id}
                    className="flex items-center gap-3 border border-sv-line bg-sv-bg1 px-4 py-3"
                >
                    <div className="min-w-0 flex-1">
                        <p className="truncate font-medium">{jobName(job)}</p>
                        <p className="truncate font-mono text-xs text-sv-ink-dim">
                            {job.review_reason && job.state === 'review_needed'
                                ? job.review_reason
                                : `${job.volume_label} · ${job.total_titles} tracks`}
                        </p>
                    </div>
                    <span
                        className={`font-mono text-xs tracking-wider uppercase ${
                            job.state === 'review_needed' ? 'text-sv-magenta' : 'text-sv-ink-dim'
                        }`}
                    >
                        {STATE_LABELS[job.state] ?? job.state}
                    </span>
                    {job.state === 'review_needed' && (
                        <a
                            href={`/review/${job.id}`}
                            className="border border-sv-line-hi px-3 py-1.5 font-mono text-xs text-sv-cyan hover:bg-sv-bg2"
                        >
                            Review
                        </a>
                    )}
                </li>
            ))}
        </ul>
    );
}
