import { Dialog } from '@base-ui/react/dialog';
import { useRef, type ReactNode } from 'react';

/**
 * Asks before something that can't be undone. Focus stays inside, Escape or
 * a click outside cancels, and with `danger` the focus starts on Cancel so
 * Enter can't confirm by accident.
 */
export function ConfirmDialog({
    title,
    children,
    confirmLabel,
    busyLabel = 'Working…',
    busy = false,
    danger = false,
    onConfirm,
    onCancel,
}: {
    title: string;
    children?: ReactNode;
    confirmLabel: string;
    busyLabel?: string;
    busy?: boolean;
    danger?: boolean;
    onConfirm: () => void;
    onCancel: () => void;
}) {
    const cancel = useRef<HTMLButtonElement>(null);
    return (
        <Dialog.Root open onOpenChange={(open) => !open && onCancel()}>
            <Dialog.Portal>
                <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm" />
                <Dialog.Popup
                    initialFocus={danger ? cancel : undefined}
                    className="fixed inset-x-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-50 mx-auto max-w-md rounded-lg bg-surface p-4 shadow-lg border border-line sm:top-1/2 sm:bottom-auto sm:-translate-y-1/2"
                >
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            onConfirm();
                        }}
                    >
                        <Dialog.Title className="text-base font-semibold break-words">{title}</Dialog.Title>
                        <div className="mt-1 text-sm text-muted">{children}</div>
                        <div className="mt-4 flex justify-end gap-2">
                            <button
                                ref={cancel}
                                type="button"
                                onClick={onCancel}
                                className="rounded-md px-3 py-1.5 text-sm text-muted hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                            >
                                Cancel
                            </button>
                            <button
                                type="submit"
                                disabled={busy}
                                className={`rounded-md px-3 py-1.5 text-sm font-medium focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none disabled:opacity-50 ${
                                    danger ? 'bg-bad text-white' : 'bg-accent text-on-accent'
                                }`}
                            >
                                {busy ? busyLabel : confirmLabel}
                            </button>
                        </div>
                    </form>
                </Dialog.Popup>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
