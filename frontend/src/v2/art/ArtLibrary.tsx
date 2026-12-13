import { useSuspenseQuery } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { useId } from 'react';
import { artLibraryQuery, type ArtItemSummary } from '../api/art';
import { FIELD, FOCUS } from '../history/styles';
import { LibraryTabs } from './LibraryTabs';
import { matches, type ArtFilter, type ArtSearch } from './search';

const route = getRouteApi('/library/art');

const ART_MARKS: { key: string; short: string; label: string }[] = [
    { key: 'poster', short: 'P', label: 'poster' },
    { key: 'backdrop', short: 'B', label: 'backdrop' },
    { key: 'logo', short: 'L', label: 'logo' },
    { key: 'banner', short: 'Ba', label: 'banner' },
    { key: 'thumb', short: 'T', label: 'thumb' },
    { key: 'clearart', short: 'C', label: 'clear art' },
    { key: 'disc', short: 'D', label: 'disc' },
];

function ArtTile({ item }: { item: ArtItemSummary }) {
    const marks = ART_MARKS.filter((m) => m.key in item.art);
    const have = marks.filter((m) => item.art[m.key]).map((m) => m.label);
    return (
        <li>
            <Link
                to="/library/art/$kind/$folder"
                params={{ kind: item.kind, folder: item.folder }}
                className={`group flex flex-col gap-1.5 rounded-lg ${FOCUS}`}
            >
                <div className="relative aspect-[2/3] overflow-hidden rounded-md border border-line bg-raised">
                    {item.poster_url ? (
                        <img src={item.poster_url} alt="" loading="lazy" decoding="async" className="size-full object-cover" />
                    ) : (
                        <span className="absolute inset-0 grid place-items-center px-2 text-center text-sm text-faint">No poster</span>
                    )}
                </div>
                <span className="text-sm leading-tight font-medium break-words group-hover:underline">
                    {item.title}
                    {item.year ? <span className="font-normal text-muted"> ({item.year})</span> : null}
                </span>
                <span className="flex flex-wrap gap-0.5" aria-label={have.length ? `Has ${have.join(', ')}` : 'No art yet'}>
                    {marks.map((m) => (
                        <span
                            key={m.key}
                            aria-hidden
                            title={`${m.label}: ${item.art[m.key] ? 'set' : 'missing'}`}
                            className={`rounded-sm border px-1 text-xs tabular-nums ${item.art[m.key] ? 'border-good/50 text-good' : 'border-line text-faint'}`}
                        >
                            {m.short}
                        </span>
                    ))}
                    {item.collection && (
                        <span className="rounded-sm border border-line px-1 text-xs text-muted" title={item.collection.name}>
                            {item.collection_state === 'engram' ? 'Set ✓' : 'Set'}
                        </span>
                    )}
                </span>
            </Link>
        </li>
    );
}

/** Every movie and show in the library, with which art each has. */
export function ArtLibrary() {
    const { data } = useSuspenseQuery(artLibraryQuery());
    const search = route.useSearch();
    const navigate = route.useNavigate();
    const ids = { q: useId(), filter: useId(), kind: useId() };
    const set = (patch: Partial<ArtSearch>) =>
        void navigate({ search: (prev: ArtSearch) => ({ ...prev, ...patch }), replace: true });
    const shown = data.items.filter((item) => matches(item, search));

    return (
        <div className="flex flex-col gap-4">
            <div>
                <h1 className="text-xl font-semibold">Library</h1>
                <p className="mt-1 text-sm text-muted text-pretty">
                    Posters, backdrops, logos and more, saved beside the media for Jellyfin and Plex to pick up on their next scan.
                </p>
            </div>
            <LibraryTabs />
            {!data.sources.includes('tmdb') && (
                <p role="note" className="rounded-md bg-warn/10 px-3 py-2 text-sm text-warn">
                    No TMDB token in Settings, so only pasted links and uploads can be used.
                </p>
            )}
            <div role="search" className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-2.5 sm:flex-row">
                <label htmlFor={ids.q} className="sr-only">
                    Search titles
                </label>
                <input
                    id={ids.q}
                    type="search"
                    placeholder="Search titles"
                    defaultValue={search.q ?? ''}
                    onChange={(e) => set({ q: e.target.value || undefined })}
                    className={FIELD}
                />
                <label htmlFor={ids.kind} className="sr-only">
                    Kind
                </label>
                <select
                    id={ids.kind}
                    value={search.kind ?? ''}
                    onChange={(e) => set({ kind: (e.target.value || undefined) as ArtSearch['kind'] })}
                    className={`${FIELD} sm:w-36`}
                >
                    <option value="">Movies and shows</option>
                    <option value="movie">Movies</option>
                    <option value="show">Shows</option>
                </select>
                <label htmlFor={ids.filter} className="sr-only">
                    Show
                </label>
                <select
                    id={ids.filter}
                    value={search.filter ?? ''}
                    onChange={(e) => set({ filter: (e.target.value || undefined) as ArtFilter | undefined })}
                    className={`${FIELD} sm:w-44`}
                >
                    <option value="">Everything</option>
                    <option value="no-poster">Missing a poster</option>
                    <option value="no-logo">Missing a logo</option>
                    <option value="collection">In a collection</option>
                </select>
            </div>
            <p className="text-sm text-muted tabular-nums">
                {shown.length} of {data.items.length}
            </p>
            {data.items.length === 0 ? (
                <p className="text-sm text-muted">
                    {data.movies_root_set || data.tv_root_set ? 'The library is empty.' : 'Set the library folders in Settings.'}
                </p>
            ) : (
                <ul aria-label="Library titles" className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-5">
                    {shown.map((item) => (
                        <ArtTile key={`${item.kind}/${item.folder}`} item={item} />
                    ))}
                </ul>
            )}
        </div>
    );
}
