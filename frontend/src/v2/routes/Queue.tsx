import { useMutation, useQueries, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import {
    approveDisc,
    destinationsQuery,
    errorText,
    jobsKey,
    jobsQuery,
    reviewPlanKey,
    reviewPlanQuery,
    type Job,
} from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { useCommands } from '../commands/useCommands';
import { jobName, plural } from '../format';
import { sureApproval, tvDeciding, type InLibrary } from '../review/decisions';
import { ReviewPanel } from '../review/ReviewPanel';
import { useReviewShortcuts } from '../review/shortcuts';
import { ShortcutsOverlay } from '../review/ShortcutsOverlay';
import { JobStatus } from '../ui/JobStatus';
import { Poster } from '../ui/Poster';
import { useRevealMore } from '../ui/useRevealMore';

const waiting = (job: Job | undefined) => job?.state === 'review_needed';
/**
 * A disc in this list that is matching was sent back from review to be
 * re-matched: it is still being worked on here, not done, and it comes back
 * to review (or goes to the library) when matching ends.
 */
const rematching = (job: Job | undefined) => job?.state === 'matching';
const KINDS: Record<string, string> = { movie: 'Movie', tv: 'TV' };

type Filter = 'all' | 'needs' | 'ready' | 'done';
const FILTERS: { key: Filter; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'needs', label: 'Needs a choice' },
    { key: 'ready', label: 'Ready' },
    { key: 'done', label: 'Done' },
];

function QueueCard({
    job,
    open,
    ready,
    ticked,
    onTick,
    onOpen,
    onDone,
}: {
    job: Job;
    open: boolean;
    ready: boolean;
    ticked: boolean;
    onTick: () => void;
    onOpen: () => void;
    onDone: () => void;
}) {
    const pending = waiting(job);
    const { data: plan } = useQuery({ ...reviewPlanQuery(job.id), enabled: pending });
    const kind = KINDS[job.content_type ?? ''] ?? 'Unidentified';
    const season = job.content_type === 'tv' && job.detected_season != null ? ` · Season ${job.detected_season}` : '';
    const summary = !plan
        ? null
        : ready
          ? `Ready: ${plan.primary_action.label}`
          : (plan.blockers.find((b) => b.code !== 'runtime_mismatch')?.text ?? plan.blockers[0]?.text ?? plan.primary_action.label);
    return (
        <li
            data-card={job.id}
            data-open={open || undefined}
            className={`scroll-mt-20 rounded-lg bg-surface border ${open ? 'border-accent/50' : 'border-line'}`}
        >
            <div className="flex items-start gap-2 p-2.5">
                {pending && ready && (
                    <input
                        type="checkbox"
                        checked={ticked}
                        onChange={onTick}
                        aria-label={`Select ${jobName(job)}`}
                        className="mt-1 size-4 shrink-0 accent-(--color-accent)"
                    />
                )}
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={onOpen}
                    className="flex min-w-0 flex-1 items-start gap-2 rounded-md text-left focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                >
                    <Poster job={job} className="w-12 shrink-0" />
                    <span className="min-w-0 flex-1">
                        <span className="block font-semibold break-words">{jobName(job)}</span>
                        <span className="mt-0.5 block text-sm text-muted">
                            {kind}
                            {season}
                            {plan ? ` · ${plural(plan.tracks.length, 'track')}` : ''}
                        </span>
                        {pending ? (
                            summary && (
                                <span className={`mt-1 block text-sm break-words ${ready ? 'text-good' : 'text-accent'}`}>
                                    {summary}
                                </span>
                            )
                        ) : (
                            <span className="mt-1 block">
                                <JobStatus job={job} />
                            </span>
                        )}
                    </span>
                </button>
            </div>
            {open && <ReviewPanel job={job} onDone={onDone} />}
        </li>
    );
}

/**
 * The review queue. Every disc waiting on a decision is a card in a list
 * that doesn't reorder; one card is open. Deciding a disc collapses its card
 * in place, marks it done and opens the next one, so a pile of discs is
 * worked through top to bottom without leaving the page.
 */
export function Queue() {
    const params = useParams({ strict: false }) as { jobId?: number };
    const openParam = params.jobId ?? null;
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const { data: jobs } = useSuspenseQuery(jobsQuery());
    const byId = new Map(jobs.map((job) => [job.id, job]));

    // The list is fixed once shown: discs that arrive later join the end, and
    // discs that are decided stay where they were.
    const inReview = jobs.filter(waiting).map((job) => job.id).sort((a, b) => a - b);
    const [order, setOrder] = useState<number[]>(inReview);
    const arrivals = [...inReview, ...(openParam != null ? [openParam] : [])].filter((id) => !order.includes(id));
    if (arrivals.length > 0) setOrder([...order, ...new Set(arrivals)]);

    const rows = order.map((id) => byId.get(id)).filter((job): job is Job => !!job);
    const pending = rows.filter(waiting);
    const inPlay = rows.filter((job) => waiting(job) || rematching(job));
    const done = rows.length - inPlay.length;
    const open = openParam ?? inPlay[0]?.id ?? null;

    const plans = useQueries({ queries: pending.map((job) => reviewPlanQuery(job.id)) });
    const readyIds = new Set(pending.filter((_, i) => plans[i].data && sureApproval(plans[i].data)).map((job) => job.id));

    const [filter, setFilter] = useState<Filter>('all');
    const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set());
    const [outcome, setOutcome] = useState<string | null>(null);
    const visible = rows.filter((job) => {
        if (job.id === open || filter === 'all') return true;
        if (filter === 'done') return !waiting(job) && !rematching(job);
        return waiting(job) && (filter === 'ready') === readyIds.has(job.id);
    });
    const openIndex = visible.findIndex((job) => job.id === open);
    const { shown, sentinel } = useRevealMore(visible.length, 20, openIndex + 1);

    const go = (id: number | null) =>
        id == null
            ? navigate({ to: '/review', replace: true })
            : navigate({ to: '/review/$jobId', params: { jobId: id }, replace: true });
    /** The next disc still waiting after this one, wrapping to the top. */
    const neighbour = (from: number | null, step: 1 | -1): number | null => {
        const ids = pending.map((job) => job.id).filter((id) => id !== from);
        if (ids.length === 0) return null;
        const at = from == null ? -1 : rows.findIndex((job) => job.id === from);
        const later = ids.filter((id) => rows.findIndex((job) => job.id === id) > at);
        const earlier = ids.filter((id) => rows.findIndex((job) => job.id === id) < at);
        return step === 1 ? (later[0] ?? earlier[0]) : (earlier[earlier.length - 1] ?? later[later.length - 1]);
    };

    // Keep the open card in view as the queue moves on.
    useEffect(() => {
        if (open == null) return;
        document.querySelector(`[data-card="${open}"]`)?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }, [open]);

    const approve = useMutation({
        mutationFn: async (ids: number[]) => {
            const failed: string[] = [];
            let filed = 0;
            let skipped = 0;
            for (const id of ids) {
                const name = jobName(byId.get(id)!);
                try {
                    const plan = await queryClient.fetchQuery({ ...reviewPlanQuery(id), staleTime: 0 });
                    // Which of its episodes the library already has, so they are skipped here
                    // as they are on the review card instead of bouncing back from the server.
                    let inLibrary: InLibrary = new Map();
                    const deciding = plan.content_type === 'tv' ? tvDeciding(plan) : [];
                    if (deciding.length > 0) {
                        const destinations = await queryClient
                            .fetchQuery({ ...destinationsQuery(id, deciding), staleTime: 0 })
                            .catch(() => []);
                        inLibrary = new Map(destinations.map((d) => [d.title_id, !!d.exists]));
                    }
                    const approval = sureApproval(plan, inLibrary);
                    if (!approval) {
                        failed.push(`${name}: needs a look first`);
                        continue;
                    }
                    await approveDisc(id, approval);
                    filed += 1;
                    if (approval.kind === 'tv') {
                        skipped += approval.body.decisions.filter((d) => d.conflict_resolution === 'skip').length;
                    }
                } catch (error) {
                    failed.push(`${name}: ${errorText(error)}`);
                }
                void queryClient.invalidateQueries({ queryKey: reviewPlanKey(id) });
            }
            await queryClient.invalidateQueries({ queryKey: jobsKey() });
            return { filed, skipped, failed };
        },
        onSuccess: ({ filed, skipped, failed }) => {
            setTicked(new Set());
            setOutcome(
                `Added ${plural(filed, 'disc')}.${skipped ? ` Skipped ${plural(skipped, 'episode')} already in the library.` : ''}${
                    failed.length ? ` ${failed.length} not added: ${failed.join('; ')}` : ''
                }`,
            );
        },
    });

    const tickedReady = [...ticked].filter((id) => readyIds.has(id));
    const commands: Command[] = [
        {
            id: 'queue.approve-ready',
            name: `Approve all ${readyIds.size} ready`,
            section: 'Review queue',
            keywords: 'add library file sure confident bulk',
            enabled: readyIds.size > 0 && !approve.isPending,
            busy: approve.isPending,
            perform: () => approve.mutate([...readyIds]),
        },
        {
            id: 'queue.approve-selected',
            name: `Approve ${tickedReady.length} selected`,
            section: 'Review queue',
            enabled: tickedReady.length > 0 && !approve.isPending,
            busy: approve.isPending,
            perform: () => approve.mutate(tickedReady),
        },
        {
            id: 'queue.next',
            name: 'Next disc',
            section: 'Review queue',
            enabled: neighbour(open, 1) != null,
            perform: () => void go(neighbour(open, 1)),
        },
        {
            id: 'queue.previous',
            name: 'Previous disc',
            section: 'Review queue',
            enabled: neighbour(open, -1) != null,
            perform: () => void go(neighbour(open, -1)),
        },
    ];
    useCommands(commands);
    // J and K move between discs, ? lists the shortcuts; none of them while typing or with a dialog open.
    const [showKeys, setShowKeys] = useState(false);
    useReviewShortcuts(['disc', 'help'], (shortcut) => {
        if (shortcut.type === 'help') setShowKeys(true);
        else if (shortcut.type === 'disc') {
            const move = commands[shortcut.step === 1 ? 2 : 3];
            if (move.enabled !== false) move.perform();
        }
    });

    if (rows.length === 0) {
        return (
            <div className="mx-auto max-w-md py-16 text-center">
                <h1 className="text-lg font-semibold">Nothing to review</h1>
                <p className="mt-2 text-sm text-muted">Discs that need a decision will be listed here.</p>
                <Link to="/" className="mt-4 inline-block rounded-md bg-accent px-3 py-2 text-sm font-medium text-on-accent">
                    Go to discs
                </Link>
            </div>
        );
    }

    return (
        <div className="flex flex-col gap-3">
            <header className="flex flex-col gap-2">
                <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
                    <h1 className="text-xl font-semibold">Review</h1>
                    <p className="pb-0.5 text-sm text-muted" role="status" data-progress>
                        {done} of {rows.length} done
                        {readyIds.size > 0 ? ` · ${readyIds.size} ready to approve` : ''}
                    </p>
                    <div className="ml-auto flex flex-wrap gap-2">
                        <button
                            type="button"
                            onClick={() => setShowKeys(true)}
                            aria-keyshortcuts="Shift+?"
                            className="rounded-md px-2.5 py-1 text-sm text-muted hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none [@media(hover:none)_and_(pointer:coarse)]:hidden"
                            data-testid="review-shortcuts-open"
                        >
                            Shortcuts
                        </button>
                        {tickedReady.length > 0 && <CommandButton command={commands[1]} look="quiet" />}
                        {readyIds.size > 0 && <CommandButton command={commands[0]} look="primary" className="!py-1.5" />}
                    </div>
                </div>
                <div className="h-1 overflow-hidden rounded-full bg-raised" aria-hidden>
                    <div
                        className="h-full rounded-full bg-good transition-[width] duration-500"
                        style={{ width: `${(done / rows.length) * 100}%` }}
                    />
                </div>
                <div role="group" aria-label="Show" className="flex flex-wrap gap-1.5">
                    {FILTERS.map(({ key, label }) => (
                        <button
                            key={key}
                            type="button"
                            aria-pressed={filter === key}
                            onClick={() => setFilter(key)}
                            className={`rounded-md px-2.5 py-1 text-sm focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                                filter === key ? 'bg-raised font-medium text-ink' : 'text-muted hover:bg-raised hover:text-ink'
                            }`}
                        >
                            {label}
                        </button>
                    ))}
                </div>
                {(outcome || approve.error) && (
                    <p role="status" className="rounded-md bg-raised px-3 py-1.5 text-sm break-words">
                        {approve.error ? errorText(approve.error) : outcome}
                    </p>
                )}
            </header>

            <ul className="flex flex-col gap-2" aria-label="Discs to review">
                {visible.slice(0, shown).map((job) => (
                    <QueueCard
                        key={job.id}
                        job={job}
                        open={job.id === open}
                        ready={readyIds.has(job.id)}
                        ticked={ticked.has(job.id)}
                        onTick={() =>
                            setTicked((prev) => {
                                const next = new Set(prev);
                                if (!next.delete(job.id)) next.add(job.id);
                                return next;
                            })
                        }
                        onOpen={() => void go(job.id === open ? null : job.id)}
                        onDone={() => void go(neighbour(job.id, 1))}
                    />
                ))}
            </ul>
            {sentinel && <div ref={sentinel} className="h-8" aria-hidden />}
            <ShortcutsOverlay open={showKeys} onOpenChange={setShowKeys} />

            {inPlay.length === 0 && (
                <p className="rounded-lg bg-surface px-3 py-6 text-center text-sm text-muted border border-line">
                    All done.{' '}
                    <Link to="/" className="font-medium text-accent">
                        Back to discs
                    </Link>
                </p>
            )}
        </div>
    );
}
