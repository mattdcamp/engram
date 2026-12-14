/**
 * Restart Engram, so settings read only at startup take effect.
 *
 * The server decides everything: the packaged desktop build relaunches itself
 * and in Kubernetes the pod's container is started again; plain Docker and a
 * source run can't restart themselves, so the button stays off with the
 * reason. It refuses while a disc is busy. While sign-in is on, the button
 * is offered to admins only.
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { authSettingsQuery } from '../api/auth';
import { errorText } from '../api/queries';
import { restartEngram, restartStatusQuery, serverAnswers, waitForRestart } from '../api/settings';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { buttonClass, CheckResult } from './fields';

/**
 * How long to wait for Engram to answer again. A pod starts a new container
 * and loads its models before it answers, which can take a minute or two.
 */
function restartWaitSeconds(mode: string | undefined): number {
    return mode === 'kubernetes' ? 300 : 60;
}

/** Why the button is off, or null when it can be pressed. */
function restartBlocker({
    statusError,
    status,
    canChange,
}: {
    statusError: unknown;
    status: { can_restart: boolean; active_jobs: boolean } | undefined;
    canChange: boolean;
}): string | null {
    if (statusError) return `Couldn’t check whether Engram can restart: ${errorText(statusError)}`;
    if (!status) return 'Checking…';
    if (!status.can_restart) {
        return 'Engram can restart itself only as the desktop app or in Kubernetes. Here, restart it where it runs: its container or service.';
    }
    if (!canChange) return 'Only an admin can restart Engram.';
    if (status.active_jobs) {
        return 'A disc is being identified, ripped, matched or added to the library. Restart once it finishes.';
    }
    return null;
}

export function RestartSection({
    wait = (mode) => waitForRestart(serverAnswers, { tries: restartWaitSeconds(mode) }),
    reload = () => window.location.reload(),
}: {
    wait?: (mode: string | undefined) => Promise<boolean>;
    reload?: () => void;
}) {
    const status = useQuery(restartStatusQuery());
    const auth = useQuery(authSettingsQuery());
    const [confirming, setConfirming] = useState(false);
    const [phase, setPhase] = useState<'idle' | 'restarting' | 'lost'>('idle');

    // The sign-in settings say whether this person may change things. If they
    // can't be read, the server's own checks still apply.
    const canChange = !auth.data?.enabled || auth.data.can_change;
    const blocker = restartBlocker({ statusError: status.error, status: status.data, canChange });

    const restart = useMutation({
        mutationFn: restartEngram,
        onSuccess: async () => {
            setConfirming(false);
            setPhase('restarting');
            if (await wait(status.data?.mode)) reload();
            else setPhase('lost');
        },
        onError: () => {
            setConfirming(false);
            void status.refetch();
        },
    });

    const busy = restart.isPending || phase === 'restarting';

    return (
        <section id="restart" aria-label="Restart" className="flex scroll-mt-20 flex-col gap-2">
            <div className="px-1">
                <h3 className="text-sm font-medium text-muted">Restart</h3>
            </div>
            <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface px-3 py-2.5">
                <p className="text-sm text-muted text-pretty">
                    Some settings take effect only after Engram restarts. A restart takes{' '}
                    {status.data?.mode === 'kubernetes' ? 'a minute or two' : 'about a minute'}.
                </p>
                <div className="flex flex-wrap items-center gap-2">
                    <button
                        type="button"
                        className={buttonClass}
                        data-testid="restart-engram"
                        disabled={blocker !== null || busy}
                        aria-describedby={blocker ? 'restart-blocker' : undefined}
                        onClick={() => setConfirming(true)}
                    >
                        {busy ? 'Restarting…' : 'Restart Engram'}
                    </button>
                </div>
                {blocker && phase === 'idle' && (
                    <p id="restart-blocker" className="text-sm text-muted text-pretty" data-testid="restart-blocker">
                        {blocker}
                    </p>
                )}
                {phase === 'restarting' && (
                    <p className="text-sm text-muted" role="status">
                        Waiting for Engram to come back…
                    </p>
                )}
                {phase === 'lost' && (
                    <CheckResult tone="bad">Engram didn’t come back. Check where it runs and start it again.</CheckResult>
                )}
                {restart.isError && <CheckResult tone="bad">Not restarted: {errorText(restart.error)}</CheckResult>}
            </div>
            {confirming && (
                <ConfirmDialog
                    title="Restart Engram?"
                    confirmLabel="Restart"
                    busyLabel="Restarting…"
                    busy={restart.isPending}
                    danger
                    onConfirm={() => restart.mutate()}
                    onCancel={() => setConfirming(false)}
                >
                    Engram stops and starts again. A disc being identified, ripped or matched when it stops fails and has
                    to start over.
                </ConfirmDialog>
            )}
        </section>
    );
}
