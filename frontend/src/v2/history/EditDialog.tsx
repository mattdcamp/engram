import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import {
    applyEditMutation,
    isHistoryListKey,
    previewEditMutation,
    type EditPlan,
    type EditRequest,
    type EditResult,
} from '../api/history';
import { errorText, jobIdOfKey, jobsKey } from '../api/queries';
import { plural } from '../format';
import { CloseButton, Modal } from './Modal';
import { BUTTON, FOCUS } from './styles';

function Path({ children }: { children: string }) {
    return <span className="font-mono text-xs break-all text-ink">{children}</span>;
}

/** The plan in words: every file move (full paths), and every problem. */
export function PlanView({ plan }: { plan: EditPlan }) {
    const blocking = plan.problems.filter((p) => p.blocking && p.code !== 'nothing_to_change');
    const nothing = plan.problems.find((p) => p.code === 'nothing_to_change');
    const warnings = plan.problems.filter((p) => !p.blocking);
    return (
        <div className="mt-3 flex flex-col gap-2" data-plan={plan.token}>
            <p className="font-medium break-words">{plan.summary}</p>
            {blocking.length > 0 && (
                <ul aria-label="Problems" className="flex flex-col gap-2">
                    {blocking.map((problem, i) => (
                        <li key={i} data-problem={problem.code} className="rounded-md bg-bad/10 px-3 py-2 text-sm break-words text-bad">
                            {problem.message}
                        </li>
                    ))}
                </ul>
            )}
            {nothing && <p className="rounded-md bg-raised px-3 py-2 text-sm text-muted">{nothing.message}</p>}
            {warnings.length > 0 && (
                <ul aria-label="Worth knowing" className="flex flex-col gap-2">
                    {warnings.map((problem, i) => (
                        <li key={i} data-problem={problem.code} className="rounded-md bg-warn/10 px-3 py-2 text-sm break-words text-warn">
                            {problem.message}
                        </li>
                    ))}
                </ul>
            )}
            {plan.moves.length > 0 && (
                <section aria-label="Files that will move">
                    <h3 className="text-sm font-medium text-muted">Will move {plural(plan.moves.length, 'file')}</h3>
                    <ol className="mt-2 flex flex-col gap-2">
                        {plan.moves.map((move) => (
                            <li key={move.source} className="rounded-md bg-raised px-3 py-2 text-sm">
                                {move.role === 'sidecar' && <p className="text-xs text-faint">Goes with the video</p>}
                                <p>
                                    <span className="text-muted">From </span>
                                    <Path>{move.source}</Path>
                                </p>
                                <p>
                                    <span className="text-muted">To </span>
                                    <Path>{move.target}</Path>
                                </p>
                            </li>
                        ))}
                    </ol>
                </section>
            )}
            {plan.folders_to_tidy.length > 0 && (
                <p className="text-xs break-words text-muted">
                    Afterwards these folders are removed, but only if nothing at all is left in them:{' '}
                    {plan.folders_to_tidy.map((folder) => (
                        <Path key={folder}>{folder}</Path>
                    ))}
                </p>
            )}
        </div>
    );
}

function ResultView({ result }: { result: EditResult }) {
    if (result.status === 'applied') {
        return (
            <div className="mt-3 flex flex-col gap-2" role="status">
                <p className="font-medium text-good">{result.message}</p>
                {(result.moved ?? []).length > 0 && (
                    <ol aria-label="Files moved" className="flex flex-col gap-2">
                        {(result.moved ?? []).map((move) => (
                            <li key={move.target} className="rounded-md bg-raised px-3 py-2 text-sm">
                                <span className="text-muted">Now at </span>
                                <Path>{move.target}</Path>
                            </li>
                        ))}
                    </ol>
                )}
            </div>
        );
    }
    return (
        <div className="mt-3 flex flex-col gap-2">
            <p role="alert" className="rounded-md bg-bad/10 px-3 py-2 text-sm break-words text-bad">
                {result.message}
            </p>
            {(result.stuck ?? []).length > 0 && (
                <ul aria-label="Files that could not be put back" className="flex flex-col gap-2">
                    {(result.stuck ?? []).map((stuck) => (
                        <li key={stuck.target} className="rounded-md bg-bad/10 px-3 py-2 text-sm text-bad">
                            Still at <Path>{stuck.target}</Path> (it belongs at <Path>{stuck.source}</Path>): {stuck.error}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

/** An edit the server can't preview: the page says what will happen, then runs it once confirmed. */
export interface DirectEdit {
    /** What will happen, in words, shown in place of a server plan. */
    summary: ReactNode;
    confirmLabel: string;
    doneMessage: string;
    run: () => Promise<unknown>;
}

/**
 * An edit after filing, in two steps: choose (the `chooser`), then see the
 * plan (every move, every problem) and confirm once. A move is shown as done
 * only when the server says it is.
 */
export function EditDialog({
    jobId,
    open,
    onOpenChange,
    title,
    request,
    chooser,
    direct = null,
}: {
    jobId: number;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    /** The edit as chosen so far; null while the choice is incomplete. */
    request: EditRequest | null;
    chooser: ReactNode;
    /** Given instead of `request` for an edit the server can't preview. */
    direct?: DirectEdit | null;
}) {
    const queryClient = useQueryClient();
    const [plan, setPlan] = useState<EditPlan | null>(null);
    const [result, setResult] = useState<EditResult | null>(null);
    const [recordOnly, setRecordOnly] = useState(false);
    const [directShown, setDirectShown] = useState(false);
    const [directDone, setDirectDone] = useState(false);
    const recordOnlyId = useId();
    const refresh = async () => {
        await queryClient.invalidateQueries({ predicate: (q) => jobIdOfKey(q.queryKey) === jobId });
        void queryClient.invalidateQueries({ predicate: (q) => isHistoryListKey(q.queryKey) });
        void queryClient.invalidateQueries({ queryKey: jobsKey() });
    };
    const runDirect = useMutation({
        mutationFn: () => (direct ? direct.run() : Promise.resolve()),
        onSuccess: async () => {
            setDirectDone(true);
            await refresh();
        },
    });
    const preview = useMutation({
        ...previewEditMutation(),
        onSuccess: (next) => {
            setPlan(next);
            setResult(null);
            setRecordOnly(false);
        },
    });
    const apply = useMutation({
        ...applyEditMutation(),
        onSuccess: async (next) => {
            setResult(next);
            if (next.status === 'applied') {
                await refresh();
            } else {
                // The server sends the plan as it stands now; show that one.
                setPlan(next.plan);
                setRecordOnly(false);
            }
        },
    });

    const close = (next: boolean) => {
        onOpenChange(next);
        if (!next) {
            setPlan(null);
            setResult(null);
            setRecordOnly(false);
            setDirectShown(false);
            setDirectDone(false);
            preview.reset();
            apply.reset();
            runDirect.reset();
        }
    };

    const done = result?.status === 'applied' || directDone;
    const showingDirect = directShown && direct != null;
    const canConfirm = !!plan && !!request && (recordOnly ? plan.record_only_possible || plan.can_apply : plan.can_apply);
    const confirmLabel = recordOnly
        ? 'Update the record only'
        : plan && plan.moves.length > 0
          ? `Move ${plural(plan.moves.length, 'file')}`
          : 'Update the record';
    const error = preview.error ?? apply.error ?? runDirect.error;

    return (
        <Modal open={open} onOpenChange={close} title={title}>
            {!plan && !done && !showingDirect && <div className="mt-3">{chooser}</div>}
            {showingDirect && !done && <div className="mt-3">{direct.summary}</div>}
            {directDone && direct && (
                <p role="status" className="mt-3 font-medium text-good">
                    {direct.doneMessage}
                </p>
            )}
            {plan && !done && <PlanView plan={plan} />}
            {plan && !done && plan.record_only_possible && (
                <label htmlFor={recordOnlyId} className="mt-2 flex items-start gap-2 text-sm">
                    <input
                        id={recordOnlyId}
                        type="checkbox"
                        checked={recordOnly}
                        onChange={(e) => setRecordOnly(e.target.checked)}
                        className={`mt-0.5 size-4 accent-accent ${FOCUS}`}
                    />
                    <span>Update the record without moving any file. Use this when you moved or renamed the file yourself.</span>
                </label>
            )}
            {result && <ResultView result={result} />}
            {error && (
                <p role="alert" className="mt-2 rounded-md bg-bad/10 px-3 py-2 text-sm break-words text-bad">
                    {errorText(error)}
                </p>
            )}
            <div className="mt-4 flex flex-wrap justify-end gap-2">
                {done ? (
                    <CloseButton>Close</CloseButton>
                ) : plan ? (
                    <>
                        <button
                            type="button"
                            onClick={() => {
                                setPlan(null);
                                setResult(null);
                            }}
                            className={BUTTON.plain}
                        >
                            Back
                        </button>
                        <button
                            type="button"
                            disabled={!canConfirm || apply.isPending}
                            onClick={() =>
                                request &&
                                plan &&
                                apply.mutate({
                                    path: { job_id: jobId },
                                    body: { request, token: plan.token, record_only: recordOnly },
                                })
                            }
                            className={BUTTON.primary}
                        >
                            {apply.isPending ? 'Working…' : confirmLabel}
                        </button>
                    </>
                ) : showingDirect ? (
                    <>
                        <button
                            type="button"
                            onClick={() => {
                                setDirectShown(false);
                                runDirect.reset();
                            }}
                            className={BUTTON.plain}
                        >
                            Back
                        </button>
                        <button
                            type="button"
                            disabled={runDirect.isPending}
                            onClick={() => runDirect.mutate()}
                            className={BUTTON.danger}
                        >
                            {runDirect.isPending ? 'Working…' : direct.confirmLabel}
                        </button>
                    </>
                ) : (
                    <>
                        <CloseButton />
                        <button
                            type="button"
                            disabled={direct ? false : !request || preview.isPending}
                            onClick={() =>
                                direct ? setDirectShown(true) : request && preview.mutate({ path: { job_id: jobId }, body: request })
                            }
                            className={BUTTON.primary}
                        >
                            {preview.isPending ? 'Checking…' : 'Show what will change'}
                        </button>
                    </>
                )}
            </div>
        </Modal>
    );
}
