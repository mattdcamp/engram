import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { errorText } from '../api/queries';
import { setScope, setsQuery } from '../api/sets';
import { plural } from '../format';
import { FOCUS } from '../history/styles';
import { StartSet } from '../sets/StartSet';

const day = (iso: string) => new Date(iso).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });

/** Sets: start one (when none is active), and every set so far. */
export function Sets() {
    const navigate = useNavigate();
    const sets = useQuery(setsQuery());
    const list = sets.data?.sets ?? [];
    const active = list.find((s) => s.active);
    return (
        <div className="flex flex-col gap-3">
            <h1 className="text-xl font-semibold">Sets</h1>
            <p className="text-sm text-muted">
                Rip a show or a set of films disc after disc: while a set is active, each new disc takes its show from the
                set and the season is pre-filled.
            </p>
            {sets.isError && !sets.data && (
                <p role="alert" className="text-sm break-words text-bad">
                    Couldn&apos;t load the sets: {errorText(sets.error)}
                </p>
            )}
            {active ? (
                <p className="rounded-lg border border-line bg-surface px-3 py-2 text-sm">
                    <Link to="/sets/$setId" params={{ setId: active.id }} className={`font-medium text-accent underline underline-offset-2 ${FOCUS}`}>
                        {active.name}
                    </Link>{' '}
                    is active. Finish it to start another.
                </p>
            ) : (
                sets.data && <StartSet onStarted={(setId) => void navigate({ to: '/sets/$setId', params: { setId } })} />
            )}
            {list.length > 0 && (
                <section aria-label="All sets">
                    <h2 className="mb-2 text-sm font-semibold text-muted">All sets</h2>
                    <ul className="divide-y divide-line rounded-lg border border-line bg-surface">
                        {list.map((set) => (
                            <li key={set.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-2 text-sm">
                                <Link to="/sets/$setId" params={{ setId: set.id }} className={`font-medium hover:underline ${FOCUS}`}>
                                    {set.name}
                                </Link>
                                <span className="text-muted">
                                    {setScope(set)} · {plural(set.disc_count, 'disc')}
                                </span>
                                <span className="ml-auto text-xs text-muted">
                                    {set.active ? 'Active' : set.finished_at ? `Finished ${day(set.finished_at)}` : ''}
                                </span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </div>
    );
}
