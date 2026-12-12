import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { spotChecksQuery } from '../api/history';

const FOCUS = 'focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none';

/**
 * Episodes Engram filed on a weak match that nobody confirmed or changed: the
 * ones worth a second look. Each opens its disc, where the track can be
 * changed. Shown only when there are any.
 */
export function SpotChecks() {
    const { data } = useQuery(spotChecksQuery());
    const tracks = data?.tracks ?? [];
    if (tracks.length === 0) return null;
    return (
        <details className="rounded-2xl bg-surface px-4 py-3 text-sm ring-1 ring-line/70" data-spot-checks>
            <summary className={`cursor-pointer rounded font-medium ${FOCUS}`}>
                {tracks.length === 1
                    ? '1 episode was filed on a weak match'
                    : `${tracks.length} episodes were filed on a weak match`}
            </summary>
            <p className="mt-2 text-muted">
                Engram was under {Math.round((data?.below ?? 0.75) * 100)}% sure of these and nobody has confirmed or
                changed them. Open a disc to check the track, and change it there if it is wrong.
            </p>
            <ul className="mt-2 flex flex-col gap-1.5">
                {tracks.map((track) => (
                    <li key={track.title_id} className="flex flex-wrap items-baseline gap-x-2">
                        <Link
                            to="/history/$jobId"
                            params={{ jobId: track.job_id }}
                            className={`rounded font-medium text-ink underline-offset-2 hover:underline ${FOCUS}`}
                        >
                            {track.disc_title || `Disc ${track.job_id}`} · {track.matched_episode}
                        </Link>
                        <span className="text-muted tabular-nums">
                            track {track.title_index + 1}, {Math.round(track.match_confidence * 100)}% sure
                        </span>
                    </li>
                ))}
            </ul>
        </details>
    );
}
