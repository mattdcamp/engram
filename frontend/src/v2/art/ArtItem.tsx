import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, getRouteApi } from '@tanstack/react-router';
import { useId, useRef, useState } from 'react';
import {
    SOURCE_LABELS,
    artItemKey,
    artItemQuery,
    artLibraryKey,
    clearArt,
    collectionsKey,
    removeMovieCollection,
    setArtFromUrl,
    uploadArt,
    writeMovieCollection,
    type ArtCandidate,
    type ArtItemDetail,
    type ArtKind,
    type ArtSlot,
    type CurrentArt,
    type SlotInfo,
} from '../api/art';
import { errorText } from '../api/queries';
import { BUTTON, FIELD, FOCUS } from '../history/styles';

const route = getRouteApi('/library/art/$kind/$folder');

/** How each kind of art is shaped, for its frames. */
const SHAPE: Record<ArtSlot, { frame: string; grid: string; fit: string }> = {
    poster: { frame: 'aspect-[2/3]', grid: 'grid-cols-3 sm:grid-cols-5', fit: 'object-cover' },
    season: { frame: 'aspect-[2/3]', grid: 'grid-cols-3 sm:grid-cols-5', fit: 'object-cover' },
    backdrop: { frame: 'aspect-video', grid: 'grid-cols-2 sm:grid-cols-3', fit: 'object-cover' },
    thumb: { frame: 'aspect-video', grid: 'grid-cols-2 sm:grid-cols-3', fit: 'object-cover' },
    banner: { frame: 'aspect-[54/10]', grid: 'grid-cols-1 sm:grid-cols-2', fit: 'object-cover' },
    logo: { frame: 'aspect-[16/6]', grid: 'grid-cols-2 sm:grid-cols-3', fit: 'object-contain p-2' },
    clearart: { frame: 'aspect-[16/9]', grid: 'grid-cols-2 sm:grid-cols-3', fit: 'object-contain p-2' },
    disc: { frame: 'aspect-square', grid: 'grid-cols-3 sm:grid-cols-5', fit: 'object-contain p-1' },
};

// Transparent art (logos, clear art, disc art) on a checkerboard, so white logos show.
const CHECKER =
    'bg-[repeating-conic-gradient(var(--color-raised)_0%_25%,var(--color-surface)_0%_50%)] bg-[length:16px_16px]';

function caption(c: ArtCandidate): string {
    const parts: string[] = [];
    if (c.width && c.height) parts.push(`${c.width}×${c.height}`);
    parts.push(c.language ? c.language.toUpperCase() : 'No text');
    if (c.votes) parts.push(`★ ${c.votes.toFixed(1)}`);
    if (c.likes) parts.push(`♥ ${c.likes}`);
    return parts.join(' · ');
}

function useInvalidate(kind: ArtKind, folder: string) {
    const queryClient = useQueryClient();
    return () =>
        Promise.all([
            queryClient.invalidateQueries({ queryKey: artItemKey(kind, folder) }),
            queryClient.invalidateQueries({ queryKey: artLibraryKey() }),
        ]);
}

interface SlotProps {
    kind: ArtKind;
    folder: string;
    slot: ArtSlot;
    title: string;
    fileName: string;
    season?: number;
    current: CurrentArt | undefined;
    candidates: ArtCandidate[];
    transparent: boolean;
}

/** One kind of art: what is there now, the choices by source, a link or a file. */
function SlotSection({ kind, folder, slot, title, fileName, season, current, candidates, transparent }: SlotProps) {
    const invalidate = useInvalidate(kind, folder);
    const target = { kind, folder, slot, season };
    const [chosen, setChosen] = useState<string | null>(null);
    const [link, setLink] = useState('');
    const linkId = useId();
    const fileRef = useRef<HTMLInputElement>(null);
    const shape = SHAPE[slot];
    const bg = transparent ? CHECKER : 'bg-raised';

    const choose = useMutation({
        mutationFn: (c: ArtCandidate) => setArtFromUrl(target, c.url, c.source),
        onMutate: (c) => setChosen(c.url),
        onSettled: () => void invalidate(),
    });
    const paste = useMutation({
        mutationFn: () => setArtFromUrl(target, link.trim()),
        onSuccess: () => setLink(''),
        onSettled: () => void invalidate(),
    });
    const upload = useMutation({ mutationFn: (file: File) => uploadArt(target, file), onSettled: () => void invalidate() });
    const remove = useMutation({ mutationFn: () => clearArt(target), onSettled: () => void invalidate() });
    const busy = choose.isPending || paste.isPending || upload.isPending || remove.isPending;
    const failed = [choose, paste, upload, remove].find((m) => m.isError);
    const done = [choose, paste, upload].find((m) => m.isSuccess)?.data;

    const bySource = new Map<string, ArtCandidate[]>();
    for (const c of candidates) bySource.set(c.source, [...(bySource.get(c.source) ?? []), c]);

    return (
        <section aria-label={title} className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3">
            <header className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="font-medium">{title}</h2>
                <span className="font-mono text-xs text-faint">{current?.file ?? fileName}</span>
            </header>
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                <div className={`relative w-full overflow-hidden rounded-md border border-line sm:w-64 sm:shrink-0 ${shape.frame} ${bg}`}>
                    {current ? (
                        <img src={current.url} alt={`Current ${title.toLowerCase()}`} className={`size-full ${shape.fit}`} />
                    ) : (
                        <span className="absolute inset-0 grid place-items-center text-sm text-faint">None yet</span>
                    )}
                </div>
                <div className="flex min-w-0 flex-col gap-2 text-sm">
                    {current && (
                        <button type="button" className={`${BUTTON.plain} self-start`} disabled={busy} onClick={() => remove.mutate()}>
                            {remove.isPending ? 'Removing…' : 'Remove'}
                        </button>
                    )}
                    <form
                        className="flex flex-wrap items-center gap-2"
                        onSubmit={(e) => {
                            e.preventDefault();
                            if (link.trim()) paste.mutate();
                        }}
                    >
                        <label htmlFor={linkId} className="sr-only">
                            Image link for {title.toLowerCase()}
                        </label>
                        <input
                            id={linkId}
                            type="url"
                            inputMode="url"
                            placeholder="Paste an image link"
                            value={link}
                            onChange={(e) => setLink(e.target.value)}
                            className={`${FIELD} min-w-0 flex-1`}
                        />
                        <button type="submit" className={BUTTON.plain} disabled={busy || !link.trim()}>
                            {paste.isPending ? 'Fetching…' : 'Use link'}
                        </button>
                        <button type="button" className={BUTTON.plain} disabled={busy} onClick={() => fileRef.current?.click()}>
                            {upload.isPending ? 'Uploading…' : 'Upload'}
                        </button>
                        <input
                            ref={fileRef}
                            type="file"
                            accept="image/jpeg,image/png"
                            aria-label={`Upload ${title.toLowerCase()}`}
                            className="hidden"
                            onChange={(e) => {
                                const file = e.target.files?.[0];
                                if (file) upload.mutate(file);
                                e.target.value = '';
                            }}
                        />
                    </form>
                    {failed && <p role="alert" className="text-bad break-words">{errorText(failed.error)}</p>}
                    {done && !busy && (
                        <p role="status" className="text-good break-words">
                            Saved <span className="font-mono text-xs">{done.path}</span>
                        </p>
                    )}
                </div>
            </div>
            {candidates.length === 0 ? (
                <p className="text-sm text-muted">No choices from the sources for this.</p>
            ) : (
                [...bySource.entries()].map(([source, list]) => (
                    <div key={source} className="flex flex-col gap-1.5">
                        <h3 className="text-sm text-muted">
                            {SOURCE_LABELS[source] ?? source} · {list.length}
                        </h3>
                        <ul className={`grid gap-2 ${shape.grid}`} aria-label={`${title} from ${SOURCE_LABELS[source] ?? source}`}>
                            {list.map((c) => {
                                const isCurrentChoice = chosen === c.url && choose.isSuccess;
                                return (
                                    <li key={c.url}>
                                        <button
                                            type="button"
                                            disabled={busy}
                                            onClick={() => choose.mutate(c)}
                                            aria-label={`Use this ${title.toLowerCase()}: ${caption(c)}`}
                                            className={`flex w-full flex-col gap-1 rounded-md text-left disabled:cursor-wait ${FOCUS}`}
                                        >
                                            <span
                                                className={`relative block w-full overflow-hidden rounded-md border ${isCurrentChoice ? 'border-accent ring-2 ring-accent' : 'border-line hover:border-ink'} ${shape.frame} ${bg}`}
                                            >
                                                <img
                                                    src={c.thumb_url}
                                                    alt=""
                                                    loading="lazy"
                                                    decoding="async"
                                                    className={`size-full ${shape.fit}`}
                                                    onError={(e) => {
                                                        // fanart.tv previews are not always there; fall back to the full image.
                                                        if (e.currentTarget.src !== c.url) e.currentTarget.src = c.url;
                                                    }}
                                                />
                                                {chosen === c.url && choose.isPending && (
                                                    <span className="absolute inset-0 grid place-items-center bg-surface/70 text-sm">Saving…</span>
                                                )}
                                            </span>
                                            <span className="text-xs text-muted tabular-nums">{caption(c)}</span>
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>
                    </div>
                ))
            )}
        </section>
    );
}

function CollectionLine({ detail }: { detail: ArtItemDetail }) {
    const { item } = detail;
    const queryClient = useQueryClient();
    const invalidate = useInvalidate(item.kind, item.folder);
    const settle = () => {
        void invalidate();
        void queryClient.invalidateQueries({ queryKey: collectionsKey() });
    };
    const write = useMutation({ mutationFn: () => writeMovieCollection(item.folder), onSettled: settle });
    const remove = useMutation({ mutationFn: () => removeMovieCollection(item.folder), onSettled: settle });
    if (!item.collection) return null;
    const failed = write.isError ? write.error : remove.isError ? remove.error : null;
    return (
        <section aria-label="Collection" className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-3 text-sm">
            <span>
                <span className="text-muted">Collection: </span>
                {item.collection.name}
            </span>
            <span className="text-muted">
                {item.collection_state === 'engram'
                    ? '· written to library'
                    : item.collection_state === 'foreign'
                      ? '· has an .nfo Engram didn’t write'
                      : '· not written'}
            </span>
            <span className="ml-auto flex gap-2">
                {item.collection_state === 'engram' ? (
                    <button type="button" className={BUTTON.plain} disabled={remove.isPending} onClick={() => remove.mutate()}>
                        Remove
                    </button>
                ) : (
                    <button
                        type="button"
                        className={BUTTON.plain}
                        disabled={write.isPending || item.collection_state === 'foreign'}
                        onClick={() => write.mutate()}
                    >
                        {write.isPending ? 'Writing…' : 'Write to library'}
                    </button>
                )}
            </span>
            {failed && <p role="alert" className="basis-full text-bad">{errorText(failed)}</p>}
        </section>
    );
}

/** One movie or show: each kind of art, with its choices. */
export function ArtItem() {
    const { kind, folder } = route.useParams();
    const { data } = useSuspenseQuery(artItemQuery(kind, folder));
    const { item } = data;
    const current = (slot: ArtSlot, season?: number) =>
        data.current.find((c) => c.slot === slot && (season == null || c.season === season));
    const candidates = (slot: ArtSlot, season?: number) =>
        data.candidates.filter((c) => c.slot === slot && (season == null || c.season === season));
    const transparent = (slot: ArtSlot) => slot === 'logo' || slot === 'clearart' || slot === 'disc';
    const plain = data.slots.filter((s: SlotInfo) => s.key !== 'season');
    const hasSeasons = data.slots.some((s) => s.key === 'season');

    return (
        <div className="flex flex-col gap-3">
            <Link to="/library/art" className={`self-start rounded-md text-sm text-muted hover:text-ink ${FOCUS}`}>
                ← Library art
            </Link>
            <div>
                <h1 className="text-xl font-semibold text-balance break-words">
                    {item.title}
                    {item.year ? <span className="font-normal text-muted"> ({item.year})</span> : null}
                </h1>
                <p className="mt-1 text-sm text-muted break-words">
                    {item.kind === 'movie' ? 'Movie' : 'Show'} · <span className="font-mono text-xs">{item.folder}</span>
                </p>
                <p className="mt-1 text-sm text-muted">
                    {data.sources.length
                        ? data.sources.map((s) => `${s.label}: ${s.ok ? s.count : 'failed'}`).join(' · ')
                        : 'No sources set up.'}
                </p>
            </div>
            {data.notice && (
                <p role="note" className="rounded-md bg-warn/10 px-3 py-2 text-sm text-warn">
                    {data.notice}
                </p>
            )}
            <CollectionLine detail={data} />
            {plain.map((s) => (
                <SlotSection
                    key={s.key}
                    kind={kind}
                    folder={folder}
                    slot={s.key}
                    title={s.label}
                    fileName={s.file_name}
                    current={current(s.key)}
                    candidates={candidates(s.key)}
                    transparent={transparent(s.key)}
                />
            ))}
            {hasSeasons &&
                item.seasons.map((season) => (
                    <SlotSection
                        key={`season-${season.number}`}
                        kind={kind}
                        folder={folder}
                        slot="season"
                        title={season.number === 0 ? 'Specials poster' : `Season ${season.number} poster`}
                        fileName={`${season.folder}/poster.jpg`}
                        season={season.number}
                        current={current('season', season.number)}
                        candidates={candidates('season', season.number)}
                        transparent={false}
                    />
                ))}
        </div>
    );
}
