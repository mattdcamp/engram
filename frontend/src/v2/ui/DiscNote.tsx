import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { historyDetailKey } from '../api/history';
import { errorText, jobKey, jobsKey, noteMutation, type Job } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';

const NOTE_MAX_LENGTH = 2000;
const QUIET =
    'rounded text-xs text-muted underline-offset-2 hover:text-ink hover:underline focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none';

/**
 * A few words about a disc ("scratched, skips at 40 min", "borrowed from Sam"),
 * kept on the server and shown wherever the disc is. Engram never reads it.
 */
export function DiscNote({ jobId, note }: { jobId: number; note: string | null | undefined }) {
    const queryClient = useQueryClient();
    const [draft, setDraft] = useState<string | null>(null);
    const fieldId = useId();
    const save = useMutation({
        ...noteMutation(),
        onSuccess: (saved) => {
            // The note shows on the dashboard, the review and History: put it in each copy now.
            const withNote = <T extends { id?: number }>(job: T): T => (job?.id === jobId ? { ...job, note: saved.note } : job);
            queryClient.setQueryData<Job[]>(jobsKey(), (jobs) => (Array.isArray(jobs) ? jobs.map(withNote) : jobs));
            queryClient.setQueryData<Job>(jobKey(jobId), (job) => (job ? withNote(job) : job));
            void queryClient.invalidateQueries({ queryKey: historyDetailKey(jobId) });
            setDraft(null);
        },
    });

    if (draft === null) {
        return (
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm" data-note>
                {note && <p className="min-w-0 break-words whitespace-pre-wrap text-muted">Note: {note}</p>}
                <button type="button" className={QUIET} onClick={() => setDraft(note ?? '')}>
                    {note ? 'Edit note' : 'Add a note'}
                </button>
            </div>
        );
    }

    const changed = draft.trim() !== (note ?? '');
    const saveNote: Command = {
        id: `disc.note.save.${jobId}`,
        name: 'Save note',
        enabled: changed && !save.isPending,
        busy: save.isPending,
        perform: () => save.mutate({ path: { job_id: jobId }, body: { note: draft } }),
    };
    const cancel: Command = {
        id: `disc.note.cancel.${jobId}`,
        name: 'Cancel',
        enabled: !save.isPending,
        perform: () => {
            save.reset();
            setDraft(null);
        },
    };
    return (
        <div className="flex flex-col gap-2" data-note>
            <label htmlFor={fieldId} className="text-sm font-medium">
                Note on this disc
            </label>
            <textarea
                id={fieldId}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                maxLength={NOTE_MAX_LENGTH}
                rows={2}
                autoFocus
                placeholder="Scratched, skips at 40 minutes"
                className="w-full rounded-md bg-raised px-3 py-2 text-base border border-line placeholder:text-faint focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            />
            <div className="flex flex-wrap items-center gap-2">
                <CommandButton command={saveNote} look="primary" className="!py-1.5" />
                <CommandButton command={cancel} look="plain" />
                {save.error && (
                    <p role="alert" className="text-sm break-words text-bad">
                        Couldn&apos;t save the note: {errorText(save.error)}
                    </p>
                )}
            </div>
        </div>
    );
}
