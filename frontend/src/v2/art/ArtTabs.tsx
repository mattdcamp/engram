import { Link } from '@tanstack/react-router';
import { FOCUS } from '../history/styles';

const TAB = `rounded-md px-2.5 py-1 text-sm text-muted hover:bg-raised hover:text-ink [&.active]:bg-raised [&.active]:font-medium [&.active]:text-ink [&.active]:shadow-[inset_0_-2px_0_var(--color-accent)] ${FOCUS}`;

/**
 * Art's two views. (Another branch adds a Library page; the two belong under one
 * Library section once both are in.)
 */
export function ArtTabs() {
    return (
        <nav aria-label="Art views" className="flex gap-0.5 border-b border-line pb-1">
            <Link to="/art" activeOptions={{ exact: true, includeSearch: false }} className={TAB}>
                Titles
            </Link>
            <Link to="/art/collections" className={TAB}>
                Collections
            </Link>
        </nav>
    );
}
