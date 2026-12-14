import { keepPreviousData, useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import {
    canExportHistory,
    historyExportUrl,
    historyListQuery,
    isHistoryListKey,
    removeManyFromHistoryMutation,
    type HistoryFilters,
    type HistoryJob,
} from '../api/history';
import { errorText, jobsKey } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import { Drift } from './Drift';
import { SpotChecks } from './SpotChecks';
import { useCommands } from '../commands/useCommands';
import { plural } from '../format';
import { HistoryPoster } from './HistoryPoster';
import { HistoryStats } from './HistoryStats';
import { FIELD, FOCUS } from './styles';
import { OUTCOME_LABELS, OUTCOME_TONES, historyTitle, kindLabel, when } from './describe';
import { RemoveDialog } from './RemoveDialog';

const route = getRouteApi('/history');

/** Calls `onVisible` when the returned element scrolls near the viewport. */
function useSentinel(onVisible: () => void, enabled: boolean) {
    const ref = useRef<HTMLDivElement>(null);
    const latest = useRef(onVisible);
    useEffect(() => {
        latest.current = onVisible;
    });
    useEffect(() => {
        const element = ref.current;
        if (!element || !enabled) return;
        const observer = new IntersectionObserver(
            (entries) => {
                if (entries.some((entry) => entry.isIntersecting)) latest.current();
            },
            { rootMargin: '800px 0px' },
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, [enabled]);
    return ref;
}

function Row({ job, selected, onToggle }: { job: HistoryJob; selected: boolean; onToggle: () => void }) {
    const title = historyTitle(job);
    // A disc still waiting in review reads as that, not as "in progress".
    const outcome = job.state === 'review_needed' ? 'review' : (job.outcome ?? 'in_progress');
    const year = job.content_type === 'movie' ? job.tmdb_year : null;
    return (
        <li className="flex items-center gap-2 px-2.5 py-2">
            <input
                type="checkbox"
                checked={selected}
                onChange={onToggle}
                aria-label={`Select ${title}`}
                className={`size-5 shrink-0 accent-accent ${FOCUS}`}
            />
            <HistoryPoster jobId={job.id} title={title} identified={job.tmdb_id != null || !!job.detected_title} />
            <Link
                to="/history/$jobId"
                params={{ jobId: job.id }}
                className={`min-w-0 flex-1 rounded-md py-0.5 ${FOCUS}`}
            >
                <p className="font-semibold break-words">
                    {title}
                    {year ? <span className="font-normal text-muted"> ({year})</span> : null}
                </p>
                <p className="mt-0.5 text-sm break-words text-muted">
                    {kindLabel(job.content_type, job.detected_season)}
                    {when(job.completed_at ?? job.created_at) ? ` · ${when(job.completed_at ?? job.created_at)}` : ''}
                </p>
            </Link>
            <span className={`shrink-0 rounded-sm border px-1.5 py-0.5 text-xs font-medium ${OUTCOME_TONES[outcome] ?? ''}`}>
                {OUTCOME_LABELS[outcome] ?? outcome}
            </span>
        </li>
    );
}

function Filters({ filters }: { filters: HistoryFilters }) {
    const navigate = route.useNavigate();
    const [text, setText] = useState(filters.q ?? '');
    const ids = { search: useId(), type: useId(), outcome: useId(), from: useId(), to: useId() };
    const set = (patch: Partial<HistoryFilters>) =>
        void navigate({ search: (prev: HistoryFilters) => ({ ...prev, ...patch }), replace: true });

    // Typing searches once it pauses, so each keystroke isn't a request.
    useEffect(() => {
        const q = text.trim() || undefined;
        if (q === filters.q) return;
        const timer = setTimeout(() => set({ q }), 300);
        return () => clearTimeout(timer);
    });

    const filtered = !!(filters.q || filters.type || filters.outcome || filters.from || filters.to);
    return (
        <div className="flex flex-col gap-2 rounded-lg bg-surface p-2.5 border border-line" role="search">
            <label htmlFor={ids.search} className="sr-only">
                Search History
            </label>
            <input
                id={ids.search}
                type="search"
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder="Search by title, label or episode"
                className={FIELD}
            />
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <label htmlFor={ids.type} className="text-xs text-muted">
                    Type
                    <select
                        id={ids.type}
                        value={filters.type ?? ''}
                        onChange={(e) => set({ type: (e.target.value || undefined) as HistoryFilters['type'] })}
                        className={`mt-1 ${FIELD}`}
                    >
                        <option value="">Movies and TV</option>
                        <option value="movie">Movies</option>
                        <option value="tv">TV</option>
                    </select>
                </label>
                <label htmlFor={ids.outcome} className="text-xs text-muted">
                    Outcome
                    <select
                        id={ids.outcome}
                        value={filters.outcome ?? ''}
                        onChange={(e) => set({ outcome: (e.target.value || undefined) as HistoryFilters['outcome'] })}
                        className={`mt-1 ${FIELD}`}
                    >
                        <option value="">Any outcome</option>
                        <option value="filed">In library</option>
                        <option value="failed">Failed</option>
                        <option value="cancelled">Cancelled</option>
                        <option value="review">Needs review</option>
                    </select>
                </label>
                <label htmlFor={ids.from} className="text-xs text-muted">
                    From
                    <input
                        id={ids.from}
                        type="date"
                        value={filters.from ?? ''}
                        max={filters.to}
                        onChange={(e) => set({ from: e.target.value || undefined })}
                        className={`mt-1 ${FIELD}`}
                    />
                </label>
                <label htmlFor={ids.to} className="text-xs text-muted">
                    To
                    <input
                        id={ids.to}
                        type="date"
                        value={filters.to ?? ''}
                        min={filters.from}
                        onChange={(e) => set({ to: e.target.value || undefined })}
                        className={`mt-1 ${FIELD}`}
                    />
                </label>
            </div>
            {filtered && (
                <button
                    type="button"
                    onClick={() => {
                        setText('');
                        void navigate({ search: {}, replace: true });
                    }}
                    className={`self-start rounded-md px-2 py-1 text-sm text-accent hover:bg-accent/10 ${FOCUS}`}
                >
                    Clear search and filters
                </button>
            )}
        </div>
    );
}

/**
 * History: everything Engram has ripped, newest first, loading more as you
 * scroll. Search and filters run on the server, so they cover every page.
 */
export function HistoryList() {
    const filters = route.useSearch();
    const queryClient = useQueryClient();
    const list = useInfiniteQuery({ ...historyListQuery(filters), placeholderData: keepPreviousData });
    const jobs = list.data?.pages.flat() ?? [];
    const [selected, setSelected] = useState<ReadonlySet<number>>(new Set());
    const [confirming, setConfirming] = useState(false);
    const remove = useMutation({
        ...removeManyFromHistoryMutation(),
        onSuccess: async (result) => {
            setSelected((prev) => new Set([...prev].filter((id) => !result.removed.includes(id))));
            if (result.refused.length === 0) setConfirming(false);
            await queryClient.invalidateQueries({ predicate: (q) => isHistoryListKey(q.queryKey) });
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
        },
    });
    const sentinel = useSentinel(() => {
        if (list.hasNextPage && !list.isFetchingNextPage && !list.isFetchNextPageError) void list.fetchNextPage();
    }, !!list.hasNextPage);

    const count = selected.size;
    const removeSelected = {
        id: 'history.remove-selected',
        name: `Remove ${count} selected`,
        section: 'History',
        keywords: 'delete forget clear',
        enabled: count > 0,
        perform: () => {
            remove.reset();
            setConfirming(true);
        },
    };
    const clearSelection = {
        id: 'history.clear-selection',
        name: 'Clear selection',
        section: 'History',
        enabled: count > 0,
        perform: () => setSelected(new Set()),
    };
    const filtered = !!(filters.q || filters.type || filters.outcome || filters.from || filters.to);
    const exportCsv = {
        id: 'history.export-csv',
        name: filtered ? 'Export these to CSV' : 'Export to CSV',
        section: 'History',
        keywords: 'download spreadsheet excel save',
        enabled: canExportHistory(filters),
        // The server sends the file as a download, so the page stays where it is.
        perform: () => window.location.assign(historyExportUrl(filters)),
    };
    useCommands([removeSelected, clearSelection, exportCsv]);

    const toggle = (id: number) =>
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });

    const refused = remove.data?.refused ?? [];
    return (
        <div className="flex flex-col gap-3 pb-28">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <h1 className="text-xl font-semibold">History</h1>
                <CommandButton command={exportCsv} look="quiet" className="ml-auto" />
            </div>
            <Filters filters={filters} />
            <HistoryStats filters={filters} filtered={filtered} />
            <Drift />
            <SpotChecks />

            {list.isPending ? (
                <p className="py-16 text-center text-muted">Loading History…</p>
            ) : list.isError && jobs.length === 0 ? (
                <p role="alert" className="py-16 text-center break-words text-bad">
                    Couldn&apos;t load History: {errorText(list.error)}
                </p>
            ) : jobs.length === 0 ? (
                <p className="py-16 text-center text-muted">{filtered ? 'No discs match.' : 'Nothing ripped yet.'}</p>
            ) : (
                <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line bg-surface" aria-label="Ripped discs">
                    {jobs.map((job) => (
                        <Row key={job.id} job={job} selected={selected.has(job.id)} onToggle={() => toggle(job.id)} />
                    ))}
                </ul>
            )}

            <div ref={sentinel} aria-hidden className="h-px" />
            {list.isFetchingNextPage && <p className="text-center text-sm text-muted">Loading more…</p>}
            {list.isFetchNextPageError && (
                <p role="alert" className="text-center text-sm break-words text-bad">
                    Couldn&apos;t load more: {errorText(list.error)}{' '}
                    <button type="button" onClick={() => void list.fetchNextPage()} className={`rounded underline ${FOCUS}`}>
                        Try again
                    </button>
                </p>
            )}
            {jobs.length > 0 && !list.hasNextPage && !list.isPending && (
                <p className="text-center text-xs text-faint">That&apos;s everything.</p>
            )}

            {count > 0 && (
                <footer className="fixed inset-x-0 bottom-0 z-10 pr-[max(0.75rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(0.75rem,env(safe-area-inset-left))]">
                    <div className="mx-auto flex max-w-4xl items-center gap-2 rounded-lg bg-surface/90 p-2 pl-3 shadow-lg border border-line backdrop-blur-lg">
                        <span className="text-sm text-muted">{plural(count, 'disc')} selected</span>
                        <CommandButton command={clearSelection} look="plain" className="ml-auto" />
                        <CommandButton command={removeSelected} look="danger" />
                    </div>
                </footer>
            )}

            <RemoveDialog
                open={confirming}
                onOpenChange={setConfirming}
                what={plural(count, 'disc')}
                busy={remove.isPending}
                error={
                    remove.error
                        ? errorText(remove.error)
                        : refused.length
                          ? `${plural(refused.length, 'disc')} could not be removed: ${refused[0].reason}`
                          : null
                }
                onConfirm={() => remove.mutate({ body: { job_ids: [...selected] } })}
            />
        </div>
    );
}
