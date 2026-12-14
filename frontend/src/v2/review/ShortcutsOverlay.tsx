import { useEffect } from 'react';
import { CloseButton, Modal } from '../history/Modal';
import { REVIEW_KEYS } from './shortcuts';

/** The review page's keyboard shortcuts, listed. Escape, `?` or Close shuts it. */
export function ShortcutsOverlay({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
    // `?` opened it, so `?` closes it too (the page's shortcuts are off while a dialog is open).
    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== '?' || event.ctrlKey || event.metaKey || event.altKey) return;
            event.preventDefault();
            onOpenChange(false);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [open, onOpenChange]);

    return (
        <Modal
            open={open}
            onOpenChange={onOpenChange}
            title="Keyboard shortcuts"
            description="They work while you aren't typing in a box and no dialog is open. Track keys act on the track whose tick box has focus."
        >
            <div data-testid="review-shortcuts">
                <dl className="mt-3 flex flex-col gap-2 text-sm">
                    {REVIEW_KEYS.map((doc) => (
                        <div key={doc.description} className="flex items-start gap-3">
                            <dt className="flex w-28 shrink-0 flex-wrap gap-1">
                                {doc.keys.map((key) => (
                                    <kbd
                                        key={key}
                                        className="min-w-6 rounded border border-line bg-canvas px-1.5 py-0.5 text-center font-sans text-xs text-ink"
                                    >
                                        {key}
                                    </kbd>
                                ))}
                            </dt>
                            <dd className="min-w-0 break-words text-muted">{doc.description}</dd>
                        </div>
                    ))}
                </dl>
                <div className="mt-4 flex justify-end">
                    <CloseButton>Close</CloseButton>
                </div>
            </div>
        </Modal>
    );
}
