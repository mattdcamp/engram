import { Dialog } from '@base-ui/react/dialog';
import type { ReactNode } from 'react';
import { BUTTON } from './styles';

/** A dialog over the page: a sheet from the bottom on a phone, centred on a desktop. */
export function Modal({
    open,
    onOpenChange,
    title,
    description,
    children,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description?: ReactNode;
    children: ReactNode;
}) {
    return (
        <Dialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
            <Dialog.Portal>
                <Dialog.Backdrop className="fixed inset-0 z-30 bg-black/50 backdrop-blur-sm" />
                <Dialog.Popup className="fixed inset-x-0 bottom-0 z-40 max-h-[92dvh] overflow-y-auto rounded-t-2xl bg-surface p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] text-ink shadow-2xl ring-1 ring-line focus:outline-none sm:inset-x-auto sm:top-1/2 sm:bottom-auto sm:left-1/2 sm:w-[min(42rem,calc(100vw-2rem))] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-2xl">
                    <Dialog.Title className="pr-6 text-lg font-semibold tracking-tight break-words">{title}</Dialog.Title>
                    {description && <Dialog.Description className="mt-1 text-sm text-muted">{description}</Dialog.Description>}
                    {children}
                </Dialog.Popup>
            </Dialog.Portal>
        </Dialog.Root>
    );
}

/** The dialog's quiet way out. */
export function CloseButton({ children = 'Cancel' }: { children?: ReactNode }) {
    return <Dialog.Close className={BUTTON.plain}>{children}</Dialog.Close>;
}
