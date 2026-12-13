import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { showSeasonsQuery, tmdbSearchQuery, type TmdbSearchResult } from '../api/identity';
import { errorText } from '../api/queries';
import { collectionSearchQuery, startSetMutation, type CollectionSearchResult, type StartSetRequest } from '../api/sets';
import { BUTTON, FIELD, FOCUS } from '../history/styles';
import { useDebounced } from '../ui/useDebounced';
import { refreshSets } from './useSetActions';

type Kind = 'tv' | 'movie';
type MovieMode = 'collection' | 'films';

const ROW = `flex w-full items-baseline gap-2 px-2.5 py-1.5 text-left text-sm hover:bg-raised ${FOCUS}`;

function Choice<T extends string>({
    label,
    value,
    options,
    onChange,
}: {
    label: string;
    value: T;
    options: { value: T; label: string }[];
    onChange: (value: T) => void;
}) {
    return (
        <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-line p-0.5">
            {options.map((option) => (
                <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={value === option.value}
                    onClick={() => onChange(option.value)}
                    className={`rounded-sm px-2.5 py-1 text-sm ${value === option.value ? 'bg-raised font-medium text-ink' : 'text-muted hover:text-ink'} ${FOCUS}`}
                >
                    {option.label}
                </button>
            ))}
        </div>
    );
}

/** Start a set: a show (and seasons), a TMDB collection, or films picked one by one. */
export function StartSet({ onStarted }: { onStarted: (setId: number) => void }) {
    const queryClient = useQueryClient();
    const [kind, setKind] = useState<Kind>('tv');
    const [movieMode, setMovieMode] = useState<MovieMode>('collection');
    const [text, setText] = useState('');
    const searched = useDebounced(text.trim(), 300);
    const [show, setShow] = useState<TmdbSearchResult | null>(null);
    const [first, setFirst] = useState('');
    const [last, setLast] = useState('');
    const [collection, setCollection] = useState<CollectionSearchResult | null>(null);
    const [films, setFilms] = useState<TmdbSearchResult[]>([]);
    const [name, setName] = useState('');
    const ids = { search: useId(), first: useId(), last: useId(), name: useId(), results: useId() };

    const wantsCollections = kind === 'movie' && movieMode === 'collection';
    const titles = useQuery({ ...tmdbSearchQuery(searched), enabled: searched !== '' && !wantsCollections });
    const collections = useQuery({ ...collectionSearchQuery(searched), enabled: searched !== '' && wantsCollections });
    const seasons = useQuery({ ...showSeasonsQuery(show?.tmdb_id ?? 0), enabled: show != null });
    const seasonNumbers = (seasons.data?.season_numbers ?? []).filter((n) => n > 0);

    const start = useMutation({
        ...startSetMutation(),
        onSuccess: (created) => {
            refreshSets(queryClient);
            onStarted(created.id);
        },
    });

    const reset = () => {
        setText('');
        setShow(null);
        setCollection(null);
        setFirst('');
        setLast('');
        start.reset();
    };

    const body: StartSetRequest | null =
        kind === 'tv'
            ? show && {
                  kind: 'tv',
                  tmdb_id: show.tmdb_id,
                  name: show.name,
                  season_first: first ? Number(first) : null,
                  season_last: last ? Number(last) : first ? Number(first) : null,
              }
            : movieMode === 'collection'
              ? collection && { kind: 'movie', tmdb_id: collection.collection_id }
              : films.length > 0
                ? {
                      kind: 'movie',
                      name: name.trim() || null,
                      movies: films.map((f) => ({ tmdb_id: f.tmdb_id, title: f.name, year: f.year ? Number(f.year) : null })),
                  }
                : null;
    const rangeBackwards = kind === 'tv' && first !== '' && last !== '' && Number(first) > Number(last);

    const results = wantsCollections
        ? (collections.data?.results ?? []).map((c) => ({ key: `c${c.collection_id}`, label: c.name, extra: '', pick: () => setCollection(c) }))
        : (titles.data?.results ?? [])
              .filter((r) => r.type === kind)
              .map((r) => ({
                  key: `${r.type}${r.tmdb_id}`,
                  label: r.name,
                  extra: r.year,
                  pick: () => {
                      if (kind === 'tv') {
                          setShow(r);
                      } else if (!films.some((f) => f.tmdb_id === r.tmdb_id)) {
                          setFilms([...films, r]);
                      }
                      setText('');
                  },
              }));
    const chosen = kind === 'tv' ? show : wantsCollections ? collection : null;
    const searchError = (wantsCollections ? collections.error : titles.error) ?? null;

    return (
        <form
            aria-label="Start a set"
            className="flex flex-col gap-3 rounded-lg border border-line bg-surface p-3"
            onSubmit={(e) => {
                e.preventDefault();
                if (body && !rangeBackwards) start.mutate({ body });
            }}
        >
            <div className="flex flex-wrap items-center gap-2">
                <Choice
                    label="Kind of set"
                    value={kind}
                    options={[
                        { value: 'tv', label: 'TV show' },
                        { value: 'movie', label: 'Films' },
                    ]}
                    onChange={(value) => {
                        setKind(value);
                        reset();
                    }}
                />
                {kind === 'movie' && (
                    <Choice
                        label="Films from"
                        value={movieMode}
                        options={[
                            { value: 'collection', label: 'A collection' },
                            { value: 'films', label: 'Pick films' },
                        ]}
                        onChange={(value) => {
                            setMovieMode(value);
                            reset();
                        }}
                    />
                )}
            </div>

            {chosen ? (
                <div className="flex items-center gap-2 text-sm">
                    <span className="font-medium">{'name' in chosen ? chosen.name : ''}</span>
                    {'year' in chosen && chosen.year ? <span className="text-muted">({chosen.year})</span> : null}
                    <button type="button" onClick={reset} className={`${BUTTON.plain} ml-auto`}>
                        Change
                    </button>
                </div>
            ) : (
                <div className="flex flex-col gap-1">
                    <label htmlFor={ids.search} className="text-sm font-medium">
                        {kind === 'tv' ? 'Show' : wantsCollections ? 'Collection' : 'Add a film'}
                    </label>
                    <input
                        id={ids.search}
                        type="search"
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                        placeholder={kind === 'tv' ? 'Game of Thrones' : wantsCollections ? 'Harry Potter' : 'Film title'}
                        aria-controls={ids.results}
                        className={FIELD}
                    />
                    {searchError && (
                        <p role="alert" className="text-sm break-words text-bad">
                            Couldn&apos;t search TMDB: {errorText(searchError)}
                        </p>
                    )}
                    {searched !== '' && results.length > 0 && (
                        <ul id={ids.results} aria-label="Search results" className="divide-y divide-line rounded-md border border-line">
                            {results.slice(0, 8).map((r) => (
                                <li key={r.key}>
                                    <button type="button" onClick={r.pick} className={ROW}>
                                        <span>{r.label}</span>
                                        {r.extra && <span className="text-muted">{r.extra}</span>}
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            {kind === 'tv' && show && (
                <div className="flex flex-wrap items-end gap-2">
                    <div className="flex flex-col gap-1">
                        <label htmlFor={ids.first} className="text-sm font-medium">
                            From
                        </label>
                        <select id={ids.first} value={first} onChange={(e) => setFirst(e.target.value)} className={`${FIELD} w-auto`}>
                            <option value="">All seasons</option>
                            {seasonNumbers.map((n) => (
                                <option key={n} value={n}>
                                    S{n}
                                </option>
                            ))}
                        </select>
                    </div>
                    {first !== '' && (
                        <div className="flex flex-col gap-1">
                            <label htmlFor={ids.last} className="text-sm font-medium">
                                To
                            </label>
                            <select id={ids.last} value={last} onChange={(e) => setLast(e.target.value)} className={`${FIELD} w-auto`}>
                                <option value="">S{first}</option>
                                {seasonNumbers
                                    .filter((n) => n > Number(first))
                                    .map((n) => (
                                        <option key={n} value={n}>
                                            S{n}
                                        </option>
                                    ))}
                            </select>
                        </div>
                    )}
                </div>
            )}

            {kind === 'movie' && movieMode === 'films' && films.length > 0 && (
                <>
                    <ul aria-label="Films in the set" className="divide-y divide-line rounded-md border border-line">
                        {films.map((f) => (
                            <li key={f.tmdb_id} className="flex items-baseline gap-2 px-2.5 py-1.5 text-sm">
                                <span>{f.name}</span>
                                {f.year && <span className="text-muted">{f.year}</span>}
                                <button
                                    type="button"
                                    onClick={() => setFilms(films.filter((x) => x.tmdb_id !== f.tmdb_id))}
                                    className={`${BUTTON.plain} ml-auto py-0.5`}
                                    aria-label={`Remove ${f.name}`}
                                >
                                    Remove
                                </button>
                            </li>
                        ))}
                    </ul>
                    <div className="flex flex-col gap-1">
                        <label htmlFor={ids.name} className="text-sm font-medium">
                            Name (optional)
                        </label>
                        <input id={ids.name} value={name} onChange={(e) => setName(e.target.value)} className={FIELD} />
                    </div>
                </>
            )}

            {rangeBackwards && <p className="text-sm text-bad">The first season comes after the last.</p>}
            {start.error && (
                <p role="alert" className="text-sm break-words text-bad">
                    Couldn&apos;t start the set: {errorText(start.error)}
                </p>
            )}
            <div>
                <button type="submit" disabled={!body || rangeBackwards || start.isPending} className={BUTTON.primary}>
                    {start.isPending ? 'Starting…' : 'Start the set'}
                </button>
            </div>
        </form>
    );
}
