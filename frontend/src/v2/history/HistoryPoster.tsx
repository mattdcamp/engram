import { useQuery } from '@tanstack/react-query';
import { posterQuery } from '../api/queries';

/** A disc's TMDB poster, or a tile with its initial while there's none. */
export function HistoryPoster({
    jobId,
    title,
    identified,
    className = 'w-12',
}: {
    jobId: number;
    title: string;
    identified: boolean;
    className?: string;
}) {
    const { data } = useQuery({ ...posterQuery(jobId), enabled: identified });
    const url = data?.poster_url;
    return (
        <div className={`relative aspect-[2/3] shrink-0 overflow-hidden rounded-md bg-raised border border-line ${className}`} aria-hidden>
            {url ? (
                <img src={url} alt="" loading="lazy" decoding="async" className="size-full object-cover" />
            ) : (
                <span className="absolute inset-0 grid place-items-center text-base font-semibold text-faint">
                    {title.charAt(0).toUpperCase()}
                </span>
            )}
        </div>
    );
}
