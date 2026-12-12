import { CloseButton, Modal } from './Modal';
import { BUTTON } from './styles';

/** Confirms taking records out of History. Says plainly that library files stay. */
export function RemoveDialog({
    open,
    onOpenChange,
    what,
    busy,
    error,
    onConfirm,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** "Firefly · Season 1" or "3 discs". */
    what: string;
    busy: boolean;
    error: string | null;
    onConfirm: () => void;
}) {
    return (
        <Modal
            open={open}
            onOpenChange={onOpenChange}
            title={`Remove ${what} from History?`}
            description="This removes the record only. Files already in your library are not touched, moved or deleted."
        >
            {error && (
                <p role="alert" className="mt-3 rounded-xl bg-bad/10 px-3 py-2 text-sm break-words text-bad">
                    {error}
                </p>
            )}
            <div className="mt-5 flex justify-end gap-2">
                <CloseButton />
                <button type="button" onClick={onConfirm} disabled={busy} className={BUTTON.danger}>
                    {busy ? 'Removing…' : 'Remove'}
                </button>
            </div>
        </Modal>
    );
}
