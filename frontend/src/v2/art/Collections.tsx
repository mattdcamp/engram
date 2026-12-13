import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
    artLibraryKey,
    collectionsKey,
    collectionsQuery,
    removeCollection,
    writeCollection,
    type CollectionPart,
    type CollectionSummary,
} from '../api/art';
import { errorText } from '../api/queries';
import { plural } from '../format';
import { BUTTON, FOCUS } from '../history/styles';
import { LibraryTabs } from './LibraryTabs';

const STATE_TEXT: Record<CollectionPart['state'], string> = {
    missing: 'Not in library',
    none: 'In library',
    engram: 'In library · written',
    foreign: 'In library · has its own .nfo',
};

const STATE_TONE: Record<CollectionPart['state'], string> = {
    missing: 'text-faint',
    none: 'text-muted',
    engram: 'text-good',
    foreign: 'text-warn',
};

function CollectionCard({ collection }: { collection: CollectionSummary }) {
    const queryClient = useQueryClient();
    const settle = () => {
        void queryClient.invalidateQueries({ queryKey: collectionsKey() });
        void queryClient.invalidateQueries({ queryKey: artLibraryKey() });
    };
    const write = useMutation({ mutationFn: () => writeCollection(collection.id), onSettled: settle });
    const remove = useMutation({ mutationFn: () => removeCollection(collection.id), onSettled: settle });
    const total = collection.parts.length;
    const refused = write.data?.refused ?? [];
    const failed = write.isError ? write.error : remove.isError ? remove.error : null;

    return (
        <li className="flex gap-3 rounded-lg border border-line bg-surface p-3">
            <div className="aspect-[2/3] w-20 shrink-0 overflow-hidden rounded-md border border-line bg-raised sm:w-28">
                {collection.poster_url && (
                    <img src={collection.poster_url} alt="" loading="lazy" decoding="async" className="size-full object-cover" />
                )}
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div>
                    <h2 className="font-medium break-words">{collection.name}</h2>
                    <p className="text-sm text-muted tabular-nums">
                        {collection.in_library} of {plural(total, 'movie')} in library
                        {collection.written ? ` · written for ${collection.written}` : ''}
                    </p>
                </div>
                <ul aria-label={`${collection.name} parts`} className="divide-y divide-line text-sm">
                    {collection.parts.map((part) => (
                        <li key={part.tmdb_id} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1">
                            {part.folder ? (
                                <Link
                                    to="/library/art/$kind/$folder"
                                    params={{ kind: 'movie', folder: part.folder }}
                                    className={`rounded break-words hover:underline ${FOCUS}`}
                                >
                                    {part.title}
                                    {part.year ? <span className="text-muted"> ({part.year})</span> : null}
                                </Link>
                            ) : (
                                <span className="break-words text-faint">
                                    {part.title}
                                    {part.year ? ` (${part.year})` : ''}
                                </span>
                            )}
                            <span className={STATE_TONE[part.state]}>{STATE_TEXT[part.state]}</span>
                        </li>
                    ))}
                </ul>
                <div className="flex flex-wrap gap-2">
                    <button type="button" className={BUTTON.primary} disabled={write.isPending} onClick={() => write.mutate()}>
                        {write.isPending ? 'Writing…' : 'Write to library'}
                    </button>
                    {collection.written > 0 && (
                        <button type="button" className={BUTTON.plain} disabled={remove.isPending} onClick={() => remove.mutate()}>
                            {remove.isPending ? 'Removing…' : 'Remove'}
                        </button>
                    )}
                </div>
                {failed && <p role="alert" className="text-sm text-bad">{errorText(failed)}</p>}
                {refused.length > 0 && (
                    <ul role="alert" className="text-sm text-warn">
                        {refused.map((reason) => (
                            <li key={reason} className="break-words">
                                {reason}
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </li>
    );
}

/** TMDB collections with a movie in the library: which parts are in, which are missing. */
export function Collections() {
    const { data } = useSuspenseQuery(collectionsQuery());
    return (
        <div className="flex flex-col gap-4">
            <div>
                <h1 className="text-xl font-semibold">Library</h1>
                <p className="mt-1 text-sm text-muted text-pretty">
                    Writing a collection puts a small .nfo beside each of its movies. Jellyfin groups them into a collection
                    when the library has Automatically add to collection on. Plex doesn’t read it.
                </p>
            </div>
            <LibraryTabs />
            {data.unidentified > 0 && (
                <p className="text-sm text-muted">{plural(data.unidentified, 'movie')} without a TMDB id couldn’t be looked up.</p>
            )}
            {data.collections.length === 0 ? (
                <p className="text-sm text-muted">
                    {data.tmdb === false
                        ? 'No TMDB token in Settings, so collections can’t be looked up.'
                        : 'No movie in the library belongs to a TMDB collection.'}
                </p>
            ) : (
                <ul aria-label="Collections" className="flex flex-col gap-3">
                    {data.collections.map((c) => (
                        <CollectionCard key={c.id} collection={c} />
                    ))}
                </ul>
            )}
        </div>
    );
}
