import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { finishedSinceQuery, type HistoryJob } from '../api/dashboard';
import { preferencesQuery, usePreference } from '../api/preferences';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { useCommands } from '../commands/useCommands';
import { plural } from '../format';
import { historyTitle, when } from '../history/describe';

/** The preference holding when the summary was last dismissed (an ISO time). */
const SEEN_AT = 'dashboard.seen_at';

const GROUPS = [
    { outcome: 'filed', label: 'filed', tone: 'text-good' },
    { outcome: 'failed', label: 'failed', tone: 'text-bad' },
    { outcome: 'cancelled', label: 'cancelled', tone: 'text-muted' },
] as const;

/** The discs that finished after `since`, newest first. */
function finishedAfter(rows: HistoryJob[], since: string): HistoryJob[] {
    const from = Date.parse(since);
    return rows.filter((row) => {
        const at = Date.parse(row.completed_at ?? '');
        return !Number.isNaN(at) && at > from;
    });
}

/**
 * What finished since the dashboard was last looked at: a disc goes in, more
 * follow, and the page is only opened much later. The summary stays until it
 * is dismissed, on every device, because the time is kept on the server.
 */
export function SinceLastVisit() {
    const { isSuccess: loaded } = useQuery(preferencesQuery());
    const [seenAt, setSeenAt] = usePreference<string | null>(SEEN_AT, null);
    // The first visit ever has nothing to compare with: start counting from now.
    // Once per visit: if the server refuses, the value comes back missing, and asking again would loop.
    const started = useRef(false);
    useEffect(() => {
        if (!loaded || seenAt != null || started.current) return;
        started.current = true;
        setSeenAt(new Date().toISOString());
        // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the stored time is known to be missing
    }, [loaded, seenAt]);
    const { data: rows } = useQuery({ ...finishedSinceQuery(seenAt ?? ''), enabled: seenAt != null });
    const finished = seenAt && Array.isArray(rows) ? finishedAfter(rows, seenAt) : [];

    const dismiss: Command = {
        id: 'dashboard.mark-seen',
        name: 'Got it',
        section: 'Discs',
        keywords: 'dismiss seen summary since last looked',
        enabled: finished.length > 0,
        perform: () => setSeenAt(new Date().toISOString()),
    };
    useCommands([dismiss]);

    if (!seenAt || finished.length === 0) return null;
    return (
        <section aria-label="Since you last looked" className="rounded-2xl bg-surface p-4 ring-1 ring-line/70">
            <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
                <div className="min-w-0 flex-1 basis-56">
                    <h2 className="font-medium">
                        {plural(finished.length, 'disc')} finished since you last looked
                    </h2>
                    <p className="text-sm text-muted">That was {when(seenAt)}.</p>
                </div>
                <CommandButton command={dismiss} look="quiet" />
            </div>
            <dl className="mt-3 flex flex-col gap-2 text-sm">
                {GROUPS.map(({ outcome, label, tone }) => {
                    const discs = finished.filter((row) => (row.outcome ?? 'filed') === outcome);
                    if (discs.length === 0) return null;
                    return (
                        <div key={outcome} className="flex flex-wrap gap-x-2 gap-y-1">
                            <dt className={`font-medium ${tone}`}>
                                {discs.length} {label}
                            </dt>
                            <dd className="min-w-0 flex-1 basis-48 break-words">
                                {discs.map((row, i) => (
                                    <span key={row.id}>
                                        {i > 0 && ', '}
                                        <Link
                                            to="/history/$jobId"
                                            params={{ jobId: row.id }}
                                            className="rounded underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                                        >
                                            {historyTitle(row)}
                                            {row.content_type === 'tv' && row.detected_season != null ? ` S${row.detected_season}` : ''}
                                        </Link>
                                    </span>
                                ))}
                            </dd>
                        </div>
                    );
                })}
            </dl>
        </section>
    );
}
