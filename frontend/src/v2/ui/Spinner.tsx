/**
 * A small turning ring for work in progress. Decorative: the words beside it
 * say what is running, so it is hidden from screen readers. It stands still
 * (a ring with a gap) for people who ask for reduced motion.
 */
export function Spinner({ className = '' }: { className?: string }) {
    return (
        <span
            aria-hidden="true"
            data-spinner
            className={`inline-block size-3 shrink-0 rounded-full border-2 border-current border-r-transparent align-[-0.125em] motion-safe:animate-spin ${className}`}
        />
    );
}
