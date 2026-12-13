import { useEffect, useId, useRef, useState } from 'react';
import type { ReviewSource } from '../api/queries';
import { badgeText, percent, sourceTone, STANCE_WORDS } from './sources';

/**
 * One small badge per source that had a say (AI, Dialogue, Heuristics, DiscDB,
 * You, ...), each opening its details: on hover with a mouse, on keyboard
 * focus, or on a tap (a second tap, Escape or a tap outside closes it).
 */
export function SourceBadges({ sources, label }: { sources: ReviewSource[]; label: string }) {
    if (sources.length === 0) return null;
    return (
        <ul className="flex flex-wrap items-center gap-1.5" aria-label={label} data-sources>
            {sources.map((source) => (
                <li key={source.key}>
                    <SourceBadge source={source} />
                </li>
            ))}
        </ul>
    );
}

/** The details panel's width on a wide screen (w-72), to keep it on screen. */
const PANEL_WIDTH = 288;

/** hover/focus: shown while the pointer or focus is on it. pinned: tapped open. */
type Open = 'hover' | 'focus' | 'pinned' | null;

function SourceBadge({ source }: { source: ReviewSource }) {
    const [open, setOpen] = useState<Open>(null);
    const [alignRight, setAlignRight] = useState(false);
    const wrapper = useRef<HTMLSpanElement>(null);
    const button = useRef<HTMLButtonElement>(null);
    const id = useId();
    const shown = open !== null;

    // Escape and a tap outside close it.
    useEffect(() => {
        if (!shown) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            const inside = wrapper.current?.contains(document.activeElement);
            setOpen(null);
            if (inside) button.current?.focus({ preventScroll: true });
        };
        const onDown = (event: PointerEvent) => {
            if (!wrapper.current?.contains(event.target as Node)) setOpen(null);
        };
        document.addEventListener('keydown', onKey);
        document.addEventListener('pointerdown', onDown);
        return () => {
            document.removeEventListener('keydown', onKey);
            document.removeEventListener('pointerdown', onDown);
        };
    }, [shown]);

    /** Open it. On a wide screen the panel hangs under the badge, flipped left when it would run off the right edge. */
    const show = (kind: Exclude<Open, null>) => {
        const left = button.current?.getBoundingClientRect().left ?? 0;
        setAlignRight(left + PANEL_WIDTH > window.innerWidth - 8);
        setOpen((o) => (kind === 'pinned' ? 'pinned' : (o ?? kind)));
    };

    const text = badgeText(source);
    const stance = STANCE_WORDS[source.stance];
    const mark = source.stance === 'disagrees' ? '≠' : source.stance === 'unsure' ? '?' : null;

    return (
        <span
            ref={wrapper}
            className="relative inline-flex"
            onPointerEnter={(e) => e.pointerType === 'mouse' && !shown && show('hover')}
            onPointerLeave={(e) => e.pointerType === 'mouse' && setOpen((o) => (o === 'hover' ? null : o))}
        >
            <button
                ref={button}
                type="button"
                aria-expanded={shown}
                aria-controls={id}
                aria-label={`${text}, ${stance.toLowerCase()}: details`}
                onClick={() => (open === 'pinned' ? setOpen(null) : show('pinned'))}
                onFocus={() => !shown && show('focus')}
                onBlur={(e) => {
                    if (!wrapper.current?.contains(e.relatedTarget as Node)) setOpen((o) => (o === 'focus' ? null : o));
                }}
                className={`inline-flex min-h-7 items-center gap-1 rounded-sm border px-2 py-1 text-xs font-medium whitespace-nowrap tabular-nums hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none ${sourceTone(source)}`}
                data-source={source.key}
            >
                {text}
                {mark && (
                    <span aria-hidden className="text-faint">
                        {mark}
                    </span>
                )}
            </button>
            {shown && (
                <div
                    id={id}
                    role="group"
                    aria-label={`${source.label} details`}
                    // A sheet at the bottom of a phone's screen; under the badge on a wider one, the
                    // gap padded rather than margined so the pointer can cross it without closing.
                    className={`z-30 text-left font-normal whitespace-normal max-sm:fixed max-sm:inset-x-2 max-sm:bottom-[max(0.5rem,env(safe-area-inset-bottom))] sm:absolute sm:top-full sm:w-72 sm:pt-1 ${alignRight ? 'sm:right-0' : 'sm:left-0'}`}
                >
                    <div className="rounded-md border border-line bg-surface p-3 text-sm text-ink shadow-lg">
                        <p className="flex items-baseline gap-2">
                            <span className="font-semibold">{source.label}</span>
                            <span className="text-muted">{stance}</span>
                            {source.confidence != null && (
                                <span className="ml-auto font-medium tabular-nums">{percent(source.confidence)}</span>
                            )}
                        </p>
                        <p className="mt-1 break-words">{source.summary}</p>
                        {source.details.length > 0 && (
                            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 border-t border-line pt-2">
                                {source.details.map((detail, index) => (
                                    <div key={`${detail.label}-${index}`} className="contents">
                                        <dt className="text-faint">{detail.label}</dt>
                                        <dd className="break-words">{detail.value}</dd>
                                    </div>
                                ))}
                            </dl>
                        )}
                    </div>
                </div>
            )}
        </span>
    );
}
