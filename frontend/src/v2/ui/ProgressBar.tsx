/**
 * A progress bar that never jumps.
 *
 * With a figure it is drawn at that figure from the first paint (it never
 * starts at 0 and sweeps up), and afterwards moves only when the figure
 * changes. With no figure yet (`value` null, or 0 while work is under way)
 * it shows a moving barber pole instead of an empty bar.
 */
export function ProgressBar({ value, label }: { value: number | null; label?: string }) {
    const known = value !== null && value > 0;
    const percent = known ? Math.min(100, Math.max(0, value)) : 0;
    return (
        <div
            role="progressbar"
            aria-label={label ?? 'Progress'}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={known ? Math.round(percent) : undefined}
            aria-valuetext={known ? undefined : 'Working'}
            className="h-1.5 overflow-hidden rounded-full bg-raised"
        >
            {known ? (
                <div
                    className="h-full rounded-full bg-accent transition-[width] duration-500 ease-out"
                    style={{ width: `${Math.max(1.5, percent)}%` }}
                />
            ) : (
                <div className="barber-pole h-full w-full rounded-full" data-indeterminate />
            )}
        </div>
    );
}
