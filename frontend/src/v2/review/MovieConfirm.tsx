import { useState } from 'react';
import { plural } from '../format';
import type { Comparison } from '../api/queries';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { LibraryCompare } from './LibraryCompare';

/** Confirms filing a movie, saying what happens to the disc's other rips; takes an optional edition. */
export function MovieConfirm({
    title,
    warning,
    keepsExtras,
    deletesRips,
    comparison,
    busy,
    onConfirm,
    onCancel,
}: {
    title: string;
    warning?: string;
    keepsExtras: number;
    deletesRips: number;
    /** A copy of this movie is already in the library: it, beside this rip. */
    comparison?: Comparison;
    busy: boolean;
    onConfirm: (edition: string) => void;
    onCancel: () => void;
}) {
    const [edition, setEdition] = useState('');
    const parts = [
        keepsExtras ? `${plural(keepsExtras, 'extra')} ${keepsExtras === 1 ? 'goes' : 'go'} to the movie's Extras folder.` : '',
        deletesRips ? `${plural(deletesRips, 'other rip')} of this disc ${deletesRips === 1 ? 'is' : 'are'} deleted.` : '',
    ].filter(Boolean);
    return (
        <ConfirmDialog
            title={`${title}?`}
            confirmLabel="Add to library"
            busyLabel="Adding…"
            busy={busy}
            onConfirm={() => onConfirm(edition.trim())}
            onCancel={onCancel}
        >
            {parts.length > 0 && <p>{parts.join(' ')}</p>}
            {warning && <p className="mt-2 rounded-md bg-warn/10 px-3 py-2 text-warn">{warning}</p>}
            {comparison && (
                <div className="mt-2">
                    <p className="mb-1">A copy is already in the library.</p>
                    <LibraryCompare comparison={comparison} label="The movie" />
                </div>
            )}
            <label className="mt-3 block text-sm font-medium text-ink">
                Edition <span className="font-normal text-faint">(optional)</span>
                <input
                    value={edition}
                    onChange={(e) => setEdition(e.target.value)}
                    placeholder="e.g. Director's Cut"
                    className="mt-1.5 block w-full rounded-md border border-line bg-raised px-3 py-2 text-base font-normal sm:text-sm placeholder:text-faint focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                />
            </label>
        </ConfirmDialog>
    );
}
