import { Dialog } from '@base-ui/react/dialog';
import { useRef, type ReactNode } from 'react';

export interface Confirmation {
    title: string;
    body: ReactNode;
    /** The action's button, e.g. "Cancel rip". */
    confirm: string;
    /** The safe way out, focused first, e.g. "Keep ripping". */
    keep: string;
    danger?: boolean;
    onConfirm: () => void;
}

/**
 * Asks before an action that can't be taken back. Focus is trapped inside,
 * starts on the safe choice, and Escape (or the safe button) closes it.
 */
export function ConfirmDialog({ confirmation, onClose }: { confirmation: Confirmation | null; onClose: () => void }) {
    const keepRef = useRef<HTMLButtonElement>(null);
    return (
        <Dialog.Root open={confirmation !== null} onOpenChange={(open) => !open && onClose()}>
            <Dialog.Portal>
                <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/50 backdrop-blur-sm" />
                <Dialog.Popup
                    initialFocus={keepRef}
                    className="fixed top-1/2 left-1/2 z-50 w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 rounded-2xl bg-surface p-5 text-ink shadow-2xl ring-1 ring-line"
                >
                    {confirmation && (
                        <>
                            <Dialog.Title className="text-base font-semibold tracking-tight">{confirmation.title}</Dialog.Title>
                            <Dialog.Description className="mt-2 text-sm break-words text-muted">{confirmation.body}</Dialog.Description>
                            <div className="mt-5 flex flex-wrap justify-end gap-2">
                                <Dialog.Close
                                    ref={keepRef}
                                    className="rounded-full px-4 py-2 text-sm font-medium text-ink ring-1 ring-line hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                                >
                                    {confirmation.keep}
                                </Dialog.Close>
                                <button
                                    type="button"
                                    onClick={() => {
                                        confirmation.onConfirm();
                                        onClose();
                                    }}
                                    className={`rounded-full px-4 py-2 text-sm font-medium focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${
                                        confirmation.danger ? 'bg-bad text-on-accent hover:opacity-90' : 'bg-accent text-on-accent hover:opacity-90'
                                    }`}
                                >
                                    {confirmation.confirm}
                                </button>
                            </div>
                        </>
                    )}
                </Dialog.Popup>
            </Dialog.Portal>
        </Dialog.Root>
    );
}
