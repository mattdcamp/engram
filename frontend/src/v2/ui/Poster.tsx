import { useQuery } from '@tanstack/react-query';
import { posterQuery, type Job } from '../api/queries';
import { jobName } from '../format';

/** The disc's TMDB poster, or a tile with its initial while there's none. */
export function Poster({ job, className = 'w-14' }: { job: Job; className?: string }) {
    const identified = job.tmdb_id != null || !!job.detected_title;
    const { data } = useQuery({ ...posterQuery(job.id), enabled: identified });
    const url = data?.poster_url;
    return (
        <div
            className={`relative aspect-[2/3] shrink-0 overflow-hidden rounded-md bg-raised border border-line ${className}`}
            aria-hidden
        >
            {url ? (
                <img src={url} alt="" loading="lazy" decoding="async" className="size-full object-cover" />
            ) : (
                <span className="absolute inset-0 grid place-items-center text-base font-semibold text-faint">
                    {jobName(job).charAt(0).toUpperCase()}
                </span>
            )}
        </div>
    );
}
