import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState } from 'react';
import {
    amendTrackMutation,
    tmdbSearchQuery,
    type EditRequest,
    type HistoryDetail,
    type HistoryTrack,
    type TmdbResult,
} from '../api/history';
import { rosterQuery, type RosterEpisode } from '../api/queries';
import { EditDialog, type DirectEdit } from './EditDialog';
import { EpisodeCombobox } from './EpisodeCombobox';
import { FIELD, FOCUS } from './styles';
import { historyTitle, trackBecame, episodeNames } from './describe';

/** Change the disc's identity: pick the right title on TMDB (or type it), and the season. */
export function IdentityEdit({
    detail,
    open,
    onOpenChange,
}: {
    detail: HistoryDetail;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const isTv = detail.content_type === 'tv';
    const [search, setSearch] = useState('');
    const [query, setQuery] = useState('');
    const [title, setTitle] = useState(historyTitle(detail));
    const [tmdbId, setTmdbId] = useState<number | null>(detail.tmdb_id ?? null);
    const [year, setYear] = useState(detail.tmdb_year ? String(detail.tmdb_year) : '');
    const [season, setSeason] = useState(detail.detected_season != null ? String(detail.detected_season) : '');
    const ids = { search: useId(), title: useId(), year: useId(), season: useId() };

    useEffect(() => {
        const timer = setTimeout(() => setQuery(search.trim()), 300);
        return () => clearTimeout(timer);
    }, [search]);
    const results = useQuery({ ...tmdbSearchQuery(query), meta: { localCopy: false } });
    const matches = (results.data ?? []).filter((r) => r.type === detail.content_type);

    const choose = (result: TmdbResult) => {
        setTitle(result.name);
        setTmdbId(result.tmdb_id);
        setYear(result.year ?? '');
    };

    const yearNumber = /^\d{4}$/.test(year) ? Number(year) : null;
    const seasonNumber = /^\d{1,3}$/.test(season) ? Number(season) : null;
    const request: EditRequest | null =
        title.trim() && (!isTv || seasonNumber != null)
            ? {
                  kind: 'identity',
                  identity: {
                      title: title.trim(),
                      content_type: isTv ? 'tv' : 'movie',
                      tmdb_id: tmdbId,
                      year: yearNumber,
                      season: isTv ? seasonNumber : null,
                  },
              }
            : null;

    return (
        <EditDialog
            jobId={detail.id}
            open={open}
            onOpenChange={onOpenChange}
            title="Change what this disc is"
            request={request}
            chooser={
                <div className="flex flex-col gap-3">
                    <p className="text-sm text-muted">
                        Every track in the library is renamed to where Engram would have put it under the right title. You see
                        every move before anything happens.
                    </p>
                    <div>
                        <label htmlFor={ids.search} className="block text-sm font-medium">
                            Search TMDB
                        </label>
                        <input
                            id={ids.search}
                            type="search"
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                            placeholder={isTv ? 'Show name' : 'Movie title'}
                            className={`mt-1.5 ${FIELD}`}
                        />
                        {results.isError && <p className="mt-1.5 text-sm text-bad">TMDB search failed. Type the title below.</p>}
                        {matches.length > 0 && (
                            <ul aria-label="TMDB results" className="mt-2 flex flex-col gap-1">
                                {matches.map((result) => (
                                    <li key={`${result.type}-${result.tmdb_id}`}>
                                        <button
                                            type="button"
                                            aria-pressed={tmdbId === result.tmdb_id}
                                            onClick={() => choose(result)}
                                            className={`w-full rounded-md px-3 py-2 text-left text-sm break-words hover:bg-raised aria-pressed:bg-accent/15 aria-pressed:text-ink ${FOCUS}`}
                                        >
                                            {result.name}
                                            {result.year && <span className="text-muted"> ({result.year})</span>}
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_6rem_6rem]">
                        <label htmlFor={ids.title} className="text-sm font-medium">
                            Title
                            <input
                                id={ids.title}
                                value={title}
                                onChange={(e) => {
                                    setTitle(e.target.value);
                                    setTmdbId(null);
                                }}
                                className={`mt-1.5 ${FIELD}`}
                            />
                        </label>
                        <label htmlFor={ids.year} className="text-sm font-medium">
                            Year
                            <input
                                id={ids.year}
                                inputMode="numeric"
                                value={year}
                                onChange={(e) => setYear(e.target.value)}
                                className={`mt-1.5 ${FIELD}`}
                            />
                        </label>
                        {isTv && (
                            <label htmlFor={ids.season} className="text-sm font-medium">
                                Season
                                <input
                                    id={ids.season}
                                    inputMode="numeric"
                                    value={season}
                                    onChange={(e) => setSeason(e.target.value)}
                                    className={`mt-1.5 ${FIELD}`}
                                />
                            </label>
                        )}
                    </div>
                    {tmdbId == null && <p className="text-xs text-faint">Not linked to a TMDB title: pick a result to link it.</p>}
                </div>
            }
        />
    );
}

type TrackKind = 'episode' | 'extra' | 'movie' | 'discard';

/**
 * Discard is offered for a TV episode only. The server's discard moves the file
 * into the show's Extras folder in the TV library, so on a movie disc it would
 * land in the wrong library, and an extra is already where discard would put it.
 */
function canDiscard(detail: HistoryDetail, track: HistoryTrack | null): boolean {
    return detail.content_type === 'tv' && track != null && track.outcome === 'filed' && !track.is_extra;
}

/** The season folder the server puts a discarded track under: the disc's season, else the episode's, else 1. */
function discardSeason(detail: HistoryDetail, track: HistoryTrack): number {
    if (detail.detected_season != null) return detail.detected_season;
    const match = track.matched_episode?.match(/^S(\d{1,2})E/i);
    return match ? Number(match[1]) : 1;
}

/** What discarding does, said plainly: nothing is deleted. */
function DiscardSummary({ detail, track }: { detail: HistoryDetail; track: HistoryTrack }) {
    const season = discardSeason(detail, track);
    return (
        <div className="flex flex-col gap-2 text-sm" data-discard-summary>
            <p className="font-medium">Nothing is deleted.</p>
            <p className="text-muted">
                The file moves out of the season and into the show&apos;s Extras folder for season {season}, named as an extra of disc{' '}
                {detail.disc_number ?? 1}. History then lists it as an extra. This is the same as marking it an extra.
            </p>
            {track.organized_to && (
                <p className="text-muted">
                    Now at <span className="font-mono text-xs break-all text-ink">{track.organized_to}</span>
                </p>
            )}
            <p className="text-muted">Any fingerprint Engram shared for it is withdrawn.</p>
            <p className="text-muted">To get rid of the file, delete it from the Extras folder yourself.</p>
        </div>
    );
}

/** Change one filed track: another episode, the movie (with an edition), an extra, or discard it. */
export function TrackEdit({
    detail,
    open,
    onOpenChange,
    initialTitleId,
}: {
    detail: HistoryDetail;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    initialTitleId: number | null;
}) {
    const isTv = detail.content_type === 'tv';
    const filed = detail.tracks.filter((t) => t.organized_to && (t.outcome === 'filed' || t.outcome === 'extra'));
    const [titleId, setTitleId] = useState<number | null>(initialTitleId ?? filed[0]?.title_id ?? null);
    const track = filed.find((t) => t.title_id === titleId) ?? null;
    const [kind, setKind] = useState<TrackKind>(isTv ? 'episode' : track?.is_extra ? 'movie' : 'extra');
    const [episode, setEpisode] = useState<RosterEpisode | null>(null);
    const [code, setCode] = useState('');
    const [edition, setEdition] = useState(track?.edition ?? '');
    const roster = useQuery({ ...rosterQuery(detail.id), enabled: isTv && open });
    const episodes = roster.data?.available ? (roster.data.episodes ?? []) : [];
    const names = episodeNames(episodes);
    const ids = { track: useId(), kind: useId(), code: useId(), edition: useId() };

    const amend = useMutation(amendTrackMutation());

    const chosenCode = episodes.length > 0 ? episode?.episode_code : code.trim();
    const discarding = kind === 'discard' && track != null && canDiscard(detail, track);
    const direct: DirectEdit | null =
        discarding && track
            ? {
                  summary: <DiscardSummary detail={detail} track={track} />,
                  confirmLabel: `Discard track ${track.title_index + 1}`,
                  doneMessage: `Track ${track.title_index + 1} was moved to the show's Extras folder.`,
                  run: () =>
                      amend.mutateAsync({
                          path: { job_id: detail.id, title_id: track.title_id },
                          body: { target: { kind: 'discard' } },
                      }),
              }
            : null;
    const request: EditRequest | null =
        track == null || kind === 'discard'
            ? null
            : kind === 'episode'
              ? chosenCode
                  ? { kind: 'track', track: { title_id: track.title_id, kind: 'episode', episode_code: chosenCode } }
                  : null
              : kind === 'movie'
                ? { kind: 'track', track: { title_id: track.title_id, kind: 'movie', edition: edition.trim() || null } }
                : { kind: 'track', track: { title_id: track.title_id, kind: 'extra' } };

    const kinds: { value: TrackKind; label: string }[] = isTv
        ? [
              { value: 'episode', label: 'An episode' },
              { value: 'extra', label: 'An extra' },
              ...(canDiscard(detail, track) ? [{ value: 'discard' as const, label: 'Discard' }] : []),
          ]
        : [
              { value: 'movie', label: 'The movie' },
              { value: 'extra', label: 'An extra' },
          ];

    return (
        <EditDialog
            jobId={detail.id}
            open={open}
            onOpenChange={onOpenChange}
            title={track ? `Change track ${track.title_index + 1}` : 'Change a track'}
            request={request}
            direct={direct}
            chooser={
                filed.length === 0 ? (
                    <p className="text-sm text-muted">No track of this disc is in the library.</p>
                ) : (
                    <div className="flex flex-col gap-3">
                        <label htmlFor={ids.track} className="text-sm font-medium">
                            Track
                            <select
                                id={ids.track}
                                value={titleId ?? ''}
                                onChange={(e) => {
                                    const next = Number(e.target.value);
                                    setTitleId(next);
                                    if (kind === 'discard' && !canDiscard(detail, filed.find((t) => t.title_id === next) ?? null)) {
                                        setKind('episode');
                                    }
                                }}
                                className={`mt-1.5 ${FIELD}`}
                            >
                                {filed.map((t) => (
                                    <option key={t.title_id} value={t.title_id}>
                                        Track {t.title_index + 1}: {trackBecame(t, detail.content_type, names)}
                                    </option>
                                ))}
                            </select>
                        </label>
                        <fieldset>
                            <legend className="text-sm font-medium">It is</legend>
                            <div className="mt-1.5 flex flex-wrap gap-2" role="radiogroup">
                                {kinds.map((option) => (
                                    <label
                                        key={option.value}
                                        className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-sm ring-1 ring-line has-checked:bg-accent/15 has-checked:ring-accent has-focus-visible:ring-2 has-focus-visible:ring-accent`}
                                    >
                                        <input
                                            type="radio"
                                            name={ids.kind}
                                            value={option.value}
                                            checked={kind === option.value}
                                            onChange={() => setKind(option.value)}
                                            className="accent-accent focus:outline-none"
                                        />
                                        {option.label}
                                    </label>
                                ))}
                            </div>
                        </fieldset>
                        {kind === 'episode' &&
                            (episodes.length > 0 ? (
                                <EpisodeCombobox episodes={episodes} value={episode} onChange={setEpisode} />
                            ) : (
                                <label htmlFor={ids.code} className="text-sm font-medium">
                                    Episode code
                                    <input
                                        id={ids.code}
                                        value={code}
                                        onChange={(e) => setCode(e.target.value)}
                                        placeholder="S01E03"
                                        className={`mt-1.5 ${FIELD}`}
                                    />
                                    {roster.data && !roster.data.available && (
                                        <span className="mt-1 block text-xs font-normal text-faint">
                                            The season&apos;s episode list isn&apos;t available ({roster.data.reason}).
                                        </span>
                                    )}
                                </label>
                            ))}
                        {kind === 'movie' && (
                            <label htmlFor={ids.edition} className="text-sm font-medium">
                                Edition <span className="font-normal text-faint">(optional)</span>
                                <input
                                    id={ids.edition}
                                    value={edition}
                                    onChange={(e) => setEdition(e.target.value)}
                                    placeholder="e.g. Director's Cut"
                                    className={`mt-1.5 ${FIELD}`}
                                />
                            </label>
                        )}
                    </div>
                )
            }
        />
    );
}
