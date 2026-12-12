import { useState } from 'react';

/**
 * Infinite scroll for a list already in memory: show the first `step` rows,
 * and more each time the sentinel element scrolls into view. Put `sentinel`
 * as the `ref` of an empty element after the last row.
 */
export function useRevealMore(total: number, step = 20, atLeast = 0) {
    const [revealed, setRevealed] = useState(step);
    const shown = Math.min(total, Math.max(revealed, atLeast));
    const sentinel = (node: HTMLElement | null) => {
        if (!node || typeof IntersectionObserver === 'undefined') return;
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) setRevealed((n) => n + step);
        });
        observer.observe(node);
        return () => observer.disconnect();
    };
    return { shown, sentinel: shown < total ? sentinel : null };
}
