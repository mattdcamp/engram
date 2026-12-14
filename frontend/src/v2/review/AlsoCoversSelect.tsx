import { useId } from 'react';
import type { AlsoCovers } from './alsoCovers';

/**
 * "+ Also covers": for a track that holds more than one episode (a double
 * episode, a cartoon's segments), the last episode it runs through. The
 * episode picker holds the first.
 */
export function AlsoCoversSelect({
    trackLabel,
    covers,
    onChange,
}: {
    /** "Track #3". */
    trackLabel: string;
    covers: AlsoCovers;
    onChange: (code: string) => void;
}) {
    const id = useId();
    return (
        <div className="flex w-full items-center gap-2" data-also-covers>
            <label htmlFor={id} className="shrink-0 text-xs text-muted">
                Also covers
            </label>
            <select
                id={id}
                aria-label={`Also covers, ${trackLabel.toLowerCase()}`}
                title="For a track that holds more than one episode, like a double episode"
                value={covers.value}
                onChange={(e) => {
                    const code = covers.codeFor(e.target.value);
                    if (code) onChange(code);
                }}
                className={`min-w-0 flex-1 rounded-md border bg-raised px-2 py-1 text-base sm:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                    covers.value ? 'border-accent/60 text-ink' : 'border-line text-muted'
                }`}
            >
                {covers.options.map((option) => (
                    <option key={option.value} value={option.value}>
                        {option.label}
                    </option>
                ))}
            </select>
        </div>
    );
}
