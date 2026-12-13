import { Link } from '@tanstack/react-router';
import { FOCUS } from '../history/styles';

const TAB = `rounded-md px-2.5 py-1 text-sm text-muted hover:bg-raised hover:text-ink [&.active]:bg-raised [&.active]:font-medium [&.active]:text-ink [&.active]:shadow-[inset_0_-2px_0_var(--color-accent)] ${FOCUS}`;

/** The Library section's views: what's missing, the art, the collections. */
export function LibraryTabs() {
    return (
        <nav aria-label="Library views" className="flex gap-0.5 border-b border-line pb-1">
            <Link to="/library" activeOptions={{ exact: true, includeSearch: false }} className={TAB}>
                Gaps
            </Link>
            <Link to="/library/art" activeOptions={{ includeSearch: false }} className={TAB}>
                Art
            </Link>
            <Link to="/library/collections" className={TAB}>
                Collections
            </Link>
        </nav>
    );
}
