import { useEffect } from 'react';

/** "(3) Engram" while discs wait on you, so the tab says so from another window; the page's own title otherwise. */
export function useTabTitle(needYou: number): void {
    useEffect(() => {
        const original = document.title;
        if (needYou > 0) document.title = `(${needYou}) Engram`;
        return () => {
            document.title = original;
        };
    }, [needYou]);
}
