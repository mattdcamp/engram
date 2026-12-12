import { useEffect, useRef, useState } from 'react';
import type { BrowseEntry, BrowseListing } from '../api/importing';
import { plural } from '../format';
import { crumbs } from './paths';

export const FOCUS = 'focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none';

/** Rows drawn at first and added each time the end of the list scrolls near. */
export const PAGE = 60;

const TAGS: Record<BrowseEntry['type'], string> = {
    dir: '',
    mkv: 'Video',
    disc_image: 'Disc backup',
    iso: 'ISO',
};

function tagOf(entry: BrowseEntry): string {
    if (entry.type !== 'dir') return TAGS[entry.type];
    return entry.mkv_count ? plural(entry.mkv_count, 'video') : '';
}

/** Drives › C:\ › Media › TV. Every part but the last opens that folder. */
export function Breadcrumbs({ cwd, onOpen }: { cwd: string | null; onOpen: (path: string) => void }) {
    const parts = cwd ? crumbs(cwd) : [];
    const all = [{ name: 'Drives', path: '' }, ...parts];
    return (
        <nav aria-label="Folder path">
            <ol className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-sm">
                {all.map((crumb, i) => {
                    const last = i === all.length - 1;
                    return (
                        <li key={crumb.path} className="flex min-w-0 items-center gap-1">
                            {i > 0 && (
                                <span aria-hidden className="text-faint">
                                    ›
                                </span>
                            )}
                            {last ? (
                                <span aria-current="location" className="font-medium break-all">
                                    {crumb.name}
                                </span>
                            ) : (
                                <button
                                    type="button"
                                    onClick={() => onOpen(crumb.path)}
                                    className={`rounded px-1 break-all text-accent hover:underline ${FOCUS}`}
                                >
                                    {crumb.name}
                                </button>
                            )}
                        </li>
                    );
                })}
            </ol>
        </nav>
    );
}

/**
 * One folder's drives or entries. Folders open on click and have a box to
 * select them; files, disc backups and ISOs are selected by clicking the row.
 * Long folders draw more rows as the end scrolls into view.
 */
export function FolderList({
    listing,
    selected,
    cameFrom,
    onOpen,
    onToggle,
}: {
    listing: BrowseListing;
    selected: ReadonlySet<string>;
    /** The folder just left by going up: marked and scrolled to. */
    cameFrom: string | null;
    onOpen: (path: string) => void;
    onToggle: (path: string) => void;
}) {
    const { entries, roots } = listing;
    const cameFromIndex = cameFrom ? entries.findIndex((e) => e.path === cameFrom) : -1;
    const [shown, setShown] = useState(() => Math.max(PAGE, cameFromIndex + PAGE));
    const end = useRef<HTMLLIElement>(null);
    const canObserve = typeof IntersectionObserver !== 'undefined';
    const visible = canObserve ? entries.slice(0, shown) : entries;
    const more = visible.length < entries.length;

    useEffect(() => {
        const sentinel = end.current;
        if (!sentinel || !more) return;
        const observer = new IntersectionObserver(
            (seen) => {
                if (seen.some((entry) => entry.isIntersecting)) setShown((n) => n + PAGE);
            },
            { root: sentinel.closest('[data-scroll]'), rootMargin: '400px' },
        );
        observer.observe(sentinel);
        return () => observer.disconnect();
    }, [more, shown]);

    if (roots.length > 0) {
        return (
            <ul aria-label="Drives" className="flex flex-col gap-1">
                {roots.map((root) => (
                    <li key={root}>
                        <button
                            type="button"
                            onClick={() => onOpen(root)}
                            className={`flex w-full items-center gap-2 rounded-md px-3 py-1.5 text-left hover:bg-raised ${FOCUS}`}
                        >
                            <Icon kind="drive" />
                            <span className="font-medium break-all">{root}</span>
                        </button>
                    </li>
                ))}
            </ul>
        );
    }

    if (entries.length === 0) {
        return <p className="px-3 py-6 text-center text-sm text-muted">Nothing to import in this folder.</p>;
    }

    return (
        <ul aria-label="Folder contents" className="flex flex-col gap-0.5">
            {visible.map((entry) => (
                <Row
                    key={entry.path}
                    entry={entry}
                    checked={selected.has(entry.path)}
                    cameFrom={entry.path === cameFrom}
                    onOpen={onOpen}
                    onToggle={onToggle}
                />
            ))}
            {more && (
                <li ref={end} className="px-3 py-2 text-center text-xs text-faint">
                    {entries.length - visible.length} more
                </li>
            )}
        </ul>
    );
}

function Row({
    entry,
    checked,
    cameFrom,
    onOpen,
    onToggle,
}: {
    entry: BrowseEntry;
    checked: boolean;
    cameFrom: boolean;
    onOpen: (path: string) => void;
    onToggle: (path: string) => void;
}) {
    const tag = tagOf(entry);
    const box = (
        <input
            type="checkbox"
            checked={checked}
            onChange={() => onToggle(entry.path)}
            aria-label={entry.type === 'dir' ? `Select ${entry.name}` : undefined}
            className={`size-4 shrink-0 accent-[var(--color-accent)] ${FOCUS}`}
        />
    );
    const body = (
        <>
            <Icon kind={entry.type === 'dir' ? 'folder' : entry.type === 'mkv' ? 'video' : 'disc'} />
            <span className="min-w-0 flex-1 break-words">{entry.name}</span>
            {tag && <span className="shrink-0 rounded-sm border border-line px-1.5 py-0.5 text-xs text-muted">{tag}</span>}
        </>
    );
    return (
        <li
            data-entry={entry.type}
            data-came-from={cameFrom || undefined}
            ref={cameFrom ? (el) => el?.scrollIntoView?.({ block: 'nearest' }) : undefined}
            className={`flex items-center gap-2 rounded-md pl-3 ${checked ? 'bg-accent/10' : ''} ${cameFrom ? 'border border-accent/40' : ''}`}
        >
            {entry.type === 'dir' ? (
                <>
                    {box}
                    <button
                        type="button"
                        onClick={() => onOpen(entry.path)}
                        className={`flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-raised ${FOCUS}`}
                    >
                        {body}
                    </button>
                </>
            ) : (
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-2 pr-2 text-sm hover:bg-raised">
                    {box}
                    <span className="flex min-w-0 flex-1 items-center gap-2 px-2">{body}</span>
                </label>
            )}
        </li>
    );
}

const ICONS = {
    drive: 'M3 13h18v6H3zM5 13l2-8h10l2 8M17 16h.01',
    folder: 'M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
    video: 'M4 5h16v14H4zM4 9h16M4 15h16M8 5v14M16 5v14',
    disc: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 10a2 2 0 1 0 0 4 2 2 0 0 0 0-4z',
};

function Icon({ kind }: { kind: keyof typeof ICONS }) {
    return (
        <svg
            aria-hidden
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinejoin="round"
            className="size-4 shrink-0 text-muted"
        >
            <path d={ICONS[kind]} />
        </svg>
    );
}
