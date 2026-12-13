import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { finishedSinceQuery, type HistoryJob } from '../api/dashboard';
import { preferencesQuery, usePreference } from '../api/preferences';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { useCommands } from '../commands/useCommands';
import { historyTitle, OUTCOME_LABELS, OUTCOME_TONES, when } from '../history/describe';
import { JellyfinLink } from '../history/JellyfinLink';

/** The preference holding when the summary was last dismissed (an ISO time). */
const SEEN_AT = 'dashboard.seen_at';

/** The discs that finished after `since`, newest first. */
function finishedAfter(rows: HistoryJob[], since: string): HistoryJob[] {
    const from = Date.parse(since);
    return rows.filter((row) => {
        const at = Date.parse(row.completed_at ?? '');
        return !Number.isNaN(at) && at > from;
    });
}

/**
 * The discs that finished since the dashboard was last looked at, one per row
 * with what became of it. A disc goes in, more follow, and the page is only
 * opened much later. The list stays until it is dismissed, on every device,
 * because the time is kept on the server.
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
        name: 'Dismiss',
        section: 'Discs',
        keywords: 'got it seen summary since last time looked',
        enabled: finished.length > 0,
        perform: () => setSeenAt(new Date().toISOString()),
    };
    useCommands([dismiss]);

    if (!seenAt || finished.length === 0) return null;
    return (
        <section aria-label="Since last time" className="rounded-lg border border-line bg-surface">
            <div className="flex items-center gap-3 px-3 py-2">
                <h2 className="min-w-0 flex-1 text-sm font-medium">Since last time</h2>
                <CommandButton command={dismiss} look="quiet" />
            </div>
            <ul className="divide-y divide-line border-t border-line text-sm">
                {finished.map((row) => {
                    const outcome = row.outcome ?? 'filed';
                    return (
                        <li key={row.id} className="flex items-center gap-3 px-3 py-1.5">
                            <Link
                                to="/history/$jobId"
                                params={{ jobId: row.id }}
                                className="min-w-0 flex-1 truncate rounded underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                            >
                                {historyTitle(row)}
                                {row.content_type === 'tv' && row.detected_season != null ? ` S${row.detected_season}` : ''}
                            </Link>
                            <JellyfinLink
                                jobId={row.id}
                                inLibrary={outcome === 'filed' && row.tmdb_id != null}
                                quiet
                                className="shrink-0 text-xs"
                            />
                            <span className="hidden shrink-0 text-xs text-muted sm:inline">{when(row.completed_at)}</span>
                            <span className={`shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-medium ${OUTCOME_TONES[outcome] ?? ''}`}>
                                {OUTCOME_LABELS[outcome] ?? outcome}
                            </span>
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}
