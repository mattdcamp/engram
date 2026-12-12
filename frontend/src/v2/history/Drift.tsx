import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { historyDriftQuery } from '../api/history';
import { plural } from '../format';

const FOCUS = 'focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none';

/**
 * Library drift: filed tracks whose file is no longer where Engram put it,
 * because it was renamed, moved or deleted by hand afterwards. Shown only when
 * there are any; each one opens its disc, where the record can be corrected.
 */
export function Drift() {
    const { data } = useQuery(historyDriftQuery());
    const missing = data?.missing ?? [];
    if (missing.length === 0) return null;
    return (
        <details className="rounded-lg bg-warn/10 px-3 py-2 text-sm border border-warn/40" data-drift>
            <summary className={`cursor-pointer rounded font-medium text-warn ${FOCUS}`}>
                {missing.length === 1
                    ? '1 filed file is no longer where Engram put it'
                    : `${missing.length} filed files are no longer where Engram put them`}
            </summary>
            <p className="mt-2 text-muted">
                Renamed, moved or deleted since they were filed. Nothing is changed here: open a disc to see its record
                or correct it.
                {data?.truncated ? ` Only the newest ${plural(data.checked, 'track')} were checked.` : ''}
            </p>
            <ul className="mt-2 flex flex-col gap-2">
                {missing.map((file) => (
                    <li key={file.title_id} className="min-w-0">
                        <Link
                            to="/history/$jobId"
                            params={{ jobId: file.job_id }}
                            className={`rounded font-medium text-ink underline-offset-2 hover:underline ${FOCUS}`}
                        >
                            {file.disc_title || `Disc ${file.job_id}`}
                            {file.is_extra ? ' · extra' : file.matched_episode ? ` · ${file.matched_episode}` : ''}
                        </Link>
                        <p className="font-mono text-xs break-all text-muted">{file.organized_to}</p>
                    </li>
                ))}
            </ul>
        </details>
    );
}
