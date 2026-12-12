import { useId, useState } from 'react';

/** Confirms filing a movie, which deletes the other rips; takes an optional edition. */
export function MovieConfirm({
    title,
    warning,
    busy,
    onConfirm,
    onCancel,
}: {
    title: string;
    warning?: string;
    busy: boolean;
    onConfirm: (edition: string) => void;
    onCancel: () => void;
}) {
    const [edition, setEdition] = useState('');
    const headingId = useId();
    return (
        <div className="fixed inset-0 z-20 grid place-items-end bg-black/50 p-4 backdrop-blur-sm sm:place-items-center">
            <form
                role="dialog"
                aria-modal="true"
                aria-labelledby={headingId}
                onSubmit={(e) => {
                    e.preventDefault();
                    onConfirm(edition.trim());
                }}
                onKeyDown={(e) => e.key === 'Escape' && onCancel()}
                className="w-full max-w-md rounded-2xl bg-surface p-5 shadow-2xl ring-1 ring-line"
            >
                <h2 id={headingId} className="text-lg font-semibold tracking-tight">
                    {title}?
                </h2>
                <p className="mt-1 text-sm text-muted">The other rips of this disc are deleted.</p>
                {warning && <p className="mt-3 rounded-xl bg-warn/10 px-3 py-2 text-sm text-warn">{warning}</p>}
                <label className="mt-4 block text-sm font-medium">
                    Edition <span className="font-normal text-faint">(optional)</span>
                    <input
                        value={edition}
                        onChange={(e) => setEdition(e.target.value)}
                        placeholder="e.g. Director's Cut"
                        className="mt-1.5 block w-full rounded-lg bg-raised px-3 py-2 text-sm ring-1 ring-line placeholder:text-faint focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    />
                </label>
                <div className="mt-5 flex justify-end gap-2">
                    <button type="button" onClick={onCancel} className="rounded-xl px-4 py-2 text-sm text-muted hover:text-ink">
                        Cancel
                    </button>
                    <button
                        type="submit"
                        disabled={busy}
                        autoFocus
                        className="rounded-xl bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50"
                    >
                        {busy ? 'Filing…' : 'File it'}
                    </button>
                </div>
            </form>
        </div>
    );
}
