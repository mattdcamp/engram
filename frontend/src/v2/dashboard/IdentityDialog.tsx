import type { Job } from '../api/queries';
import { CloseButton, Modal } from '../history/Modal';
import { IdentityStep } from '../review/IdentityStep';

/**
 * The identity step over the dashboard, for a disc that is still ripping:
 * answer its name, season or same-name question, or say the title is wrong.
 * The rip carries on while the dialog is open and after the answer.
 */
export function IdentityDialog({
    job,
    title,
    open,
    onOpenChange,
    onSaved,
}: {
    job: Job;
    title: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSaved: () => void;
}) {
    return (
        <Modal open={open} onOpenChange={onOpenChange} title={title} description="The rip carries on while you answer.">
            {open && (
                <div className="mt-3 flex flex-col gap-3" data-testid="identity-dialog">
                    <IdentityStep
                        job={job}
                        onDone={() => {
                            onOpenChange(false);
                            onSaved();
                        }}
                    />
                    <div className="flex justify-end">
                        <CloseButton>Not now</CloseButton>
                    </div>
                </div>
            )}
        </Modal>
    );
}
