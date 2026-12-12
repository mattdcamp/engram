import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import {
    clearFinishedMutation,
    discSummariesKey,
    finishedPagesKey,
    finishedPagesQuery,
    type DiscSummary,
    type HistoryJob,
} from '../api/dashboard';
import { errorText, jobsKey, type Job } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import { useCommands } from '../commands/useCommands';
import { plural } from '../format';
import { DiscCard } from './DiscCard';
import type { Outcome } from './useDiscActions';

export const BATCH = 10;
/** The jobs list keeps this many finished discs (RECENT_TERMINAL_JOB_LIMIT); only a full list can have more behind it. */
export const LIST_LIMIT = 10;
const OUTCOME_TONE = { good: 'text-good', warn: 'text-warn', bad: 'text-bad' };

/** A History row as a card can draw it. History has no live fields, since the job is finished. */
function historyToJob(row: HistoryJob): Job {
    return {
        ...row,
        drive_id: '',
        error_message: row.error_message ?? null,
        progress_percent: 0,
        current_speed: '',
        current_title: 0,
        eta_seconds: 0,
        total_titles: row.total_titles ?? 0,
    } as Job;
}

/**
 * Calls `onReached` whenever `target` scrolls into view, and again after
 * `generation` changes while it is still in view (a batch was added but the
 * list is still too short to push it off screen).
 */
function useSentinel(onReached: () => void, generation: string) {
    const target = useRef<HTMLDivElement>(null);
    const latest = useRef(onReached);
    useEffect(() => {
        latest.current = onReached;
    });
    useEffect(() => {
        const element = target.current;
        if (!element || typeof IntersectionObserver === 'undefined') return;
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) latest.current();
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [generation]);
    return target;
}

/** Finished discs, newest first, more loading as you scroll; with a way to clear them off the dashboard. */
export function FinishedSection({ jobs, summaries }: { jobs: Job[]; summaries: Map<number, DiscSummary> }) {
    const queryClient = useQueryClient();
    const [shown, setShown] = useState(BATCH);
    const [wantMore, setWantMore] = useState(false);
    const [outcome, setOutcome] = useState<Outcome | null>(null);
    const pages = useInfiniteQuery({ ...finishedPagesQuery(), enabled: wantMore });

    const known = new Set(jobs.map((job) => job.id));
    const older = (pages.data?.pages.flat() ?? []).filter((row) => !row.cleared_at && !known.has(row.id)).map(historyToJob);
    const all = [...jobs, ...older];
    const visible = all.slice(0, shown);
    const capped = jobs.length >= LIST_LIMIT;
    const more = shown < all.length || (capped && (!wantMore || pages.hasNextPage));

    const sentinel = useSentinel(() => {
        if (shown < all.length) setShown(shown + BATCH);
        else if (!capped) return;
        else if (!wantMore) setWantMore(true);
        else if (pages.hasNextPage && !pages.isFetchingNextPage) void pages.fetchNextPage();
    }, `${shown}:${all.length}:${wantMore}:${pages.hasNextPage}:${pages.isFetching}`);

    const clear = useMutation({
        ...clearFinishedMutation(),
        onSuccess: (data) => {
            const count = (data as { cleared_count?: number }).cleared_count ?? 0;
            setOutcome({ tone: 'good', text: `Cleared ${plural(count, 'finished disc')} from this list. They stay in History.` });
            setShown(BATCH);
            setWantMore(false);
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            void queryClient.resetQueries({ queryKey: finishedPagesKey() });
            void queryClient.invalidateQueries({ queryKey: discSummariesKey() });
        },
        onError: (error) => setOutcome({ tone: 'bad', text: `Could not clear the finished discs: ${errorText(error)}` }),
    });
    const clearCommand = {
        id: 'disc.clear-finished',
        name: 'Clear finished discs',
        section: 'Discs',
        keywords: 'remove done completed failed',
        enabled: jobs.length > 0,
        busy: clear.isPending,
        perform: () => clear.mutate({}),
    };
    useCommands([clearCommand]);

    return (
        <section aria-label="Finished">
            <div className="mb-3 flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-medium text-muted">Finished</h2>
                {clearCommand.enabled && (
                    <CommandButton command={clearCommand} look="plain" className="ml-auto">
                        Clear finished
                    </CommandButton>
                )}
            </div>
            <p role="status" className={outcome ? `mb-3 text-sm break-words ${OUTCOME_TONE[outcome.tone]}` : undefined}>
                {outcome?.text}
            </p>
            <ul className="flex flex-col gap-2.5">
                {visible.map((job) => (
                    <DiscCard key={job.id} job={job} summary={summaries.get(job.id)} />
                ))}
            </ul>
            {more && <div ref={sentinel} data-sentinel className="h-8" aria-hidden />}
            {pages.isFetchingNextPage || (wantMore && pages.isFetching && !pages.data) ? (
                <p className="py-2 text-center text-sm text-muted">Fetching older discs…</p>
            ) : null}
            {pages.isError && (
                <p className="py-2 text-center text-sm break-words text-warn">Couldn&apos;t fetch older discs: {errorText(pages.error)}</p>
            )}
        </section>
    );
}
