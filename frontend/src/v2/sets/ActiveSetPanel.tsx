import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { activeSetQuery, nextDisc, setCount, setScope } from '../api/sets';
import { CommandButton } from '../commands/CommandButton';
import { useCommands } from '../commands/useCommands';
import { FOCUS } from '../history/styles';
import { useFinishSet } from './useSetActions';

/**
 * Home's line for the active set: "Game of Thrones · S1–S8 · 23 of 73 episodes ·
 * next: S2 disc 3". Nothing at all when no set is active.
 */
export function ActiveSetPanel() {
    const navigate = useNavigate();
    const { data } = useQuery(activeSetQuery());
    const set = data?.box_set ?? null;
    const finish = useFinishSet(set);
    useCommands([
        {
            id: 'set.open',
            name: 'Open the active set',
            section: 'Set',
            keywords: 'box set progress seasons',
            enabled: !!set,
            perform: () => set && void navigate({ to: '/sets/$setId', params: { setId: set.id } }),
        },
        finish.command,
    ]);
    if (!set) return null;
    const next = nextDisc(set);
    return (
        <section aria-label="Active set" className="rounded-lg border border-line bg-surface px-3 py-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <p className="min-w-0 text-sm break-words">
                    <span className="font-semibold">{set.name}</span>
                    <span className="text-muted">
                        {' · '}
                        {setScope(set)} · <span className="tabular-nums">{setCount(set)}</span>
                        {next && !set.complete ? ` · ${next}` : ''}
                    </span>
                </p>
                <Link
                    to="/sets/$setId"
                    params={{ setId: set.id }}
                    className={`ml-auto rounded-md px-2 py-1 text-sm font-medium text-accent hover:bg-raised ${FOCUS}`}
                >
                    Open set
                </Link>
            </div>
            {set.complete && (
                <div className="mt-1.5 flex flex-wrap items-center gap-2">
                    <p className="text-sm font-medium text-good">Set complete</p>
                    <CommandButton command={finish.command} look="primary" />
                </div>
            )}
            {finish.error && (
                <p role="alert" className="mt-1 text-sm break-words text-bad">
                    Couldn&apos;t finish the set: {finish.error}
                </p>
            )}
        </section>
    );
}
