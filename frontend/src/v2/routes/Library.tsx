import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { libraryGapsQuery, refreshLibraryGaps, type SeasonGaps, type ShowGaps } from '../api/library';
import { errorText } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import { useCommands } from '../commands/useCommands';
import { discPlace, discRuns, type DiscNumbers } from '../discNumbers';
import { episodeList, plural } from '../format';
import { FIELD, FOCUS } from '../history/styles';
import { LibraryTabs } from '../art/LibraryTabs';

const seasonLabel = (n: number) => (n === 0 ? 'Specials' : `S${n}`);

/** Each disc that holds some of the season's missing episodes, with those episodes. */
function discsForSeason(season: SeasonGaps): { label: string; episodes: number[] }[] {
    const byDisc = new Map<string, number[]>();
    for (const missing of season.missing) {
        for (const disc of missing.discs) {
            const label = disc.volume_label || `Disc ${disc.disc_number ?? '?'} (job ${disc.job_id})`;
            byDisc.set(label, [...(byDisc.get(label) ?? []), missing.episode_number]);
        }
    }
    return [...byDisc].map(([label, episodes]) => ({ label, episodes }));
}

const pad = (n: number) => String(n).padStart(2, '0');

/** The season's missing episodes the show's discs number differently, as disc numbers. */
function discNumbersOf(season: SeasonGaps): DiscNumbers {
    return new Map(
        season.missing.flatMap((m) =>
            m.disc_code ? [[`S${pad(season.season_number)}E${pad(m.episode_number)}`, m.disc_code] as const] : [],
        ),
    );
}

function Chips({ season, numbers }: { season: SeasonGaps; numbers: DiscNumbers }) {
    const missing = new Set(season.missing.map((m) => m.episode_number));
    const onDisc = (n: number) => {
        const place = discPlace(season.season_number, [n], numbers);
        return place ? `, ${place} on the disc` : '';
    };
    const all = [...new Set([...season.present, ...missing])].sort((a, b) => a - b);
    return (
        <ol aria-hidden className="flex flex-wrap gap-0.5">
            {all.map((n) => (
                <li
                    key={n}
                    title={missing.has(n) ? `E${n} missing${onDisc(n)}` : `E${n}`}
                    className={`flex h-6 min-w-6 items-center justify-center rounded-sm border px-1 text-xs ${
                        missing.has(n) ? 'border-warn/60 bg-warn/15 font-semibold text-warn' : 'border-line text-faint'
                    }`}
                >
                    {n}
                </li>
            ))}
        </ol>
    );
}

function SeasonRow({ season }: { season: SeasonGaps }) {
    const missingNumbers = season.missing.map((m) => m.episode_number);
    const discs = discsForSeason(season);
    const numbers = discNumbersOf(season);
    // A disc's line says where its episodes sit on it; the rest are listed on a line of their own.
    const placed = discs.map((disc) => ({ ...disc, place: discPlace(season.season_number, disc.episodes, numbers) }));
    const said = new Set(placed.flatMap((disc) => (disc.place ? disc.episodes : [])));
    const renumbered = discRuns(
        season.season_number,
        missingNumbers.filter((n) => !said.has(n)),
        numbers,
    );
    const count =
        season.episode_count == null
            ? plural(season.present.length, 'episode')
            : `${season.episode_count - missingNumbers.length} of ${season.episode_count}`;
    return (
        <li className="flex flex-col gap-1 px-2.5 py-2 sm:flex-row sm:items-start sm:gap-3">
            <div className="flex shrink-0 items-baseline gap-2 sm:w-28">
                <span className="w-16 font-medium">{seasonLabel(season.season_number)}</span>
                <span className="text-sm text-muted">{count}</span>
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
                <Chips season={season} numbers={numbers} />
                {season.status === 'complete' && <p className="text-xs text-good">Complete</p>}
                {missingNumbers.length > 0 && (
                    <p className="text-sm text-warn">
                        {season.status === 'not_started' ? 'Not started' : `Missing: ${episodeList(missingNumbers)}`}
                    </p>
                )}
                {renumbered.length > 0 && (
                    <p className="text-xs text-muted" data-disc-numbers>
                        On the discs: {renumbered.join(', ')}
                    </p>
                )}
                {placed.map((disc) => (
                    <p key={disc.label} className="text-xs text-muted">
                        <span className="font-mono text-ink">{disc.label}</span> holds {episodeList(disc.episodes)}
                        {disc.place && ` (${disc.place} on the disc)`}
                    </p>
                ))}
                {season.not_in_roster.length > 0 && (
                    <p className="text-xs text-muted">Not in TMDB&apos;s list: {episodeList(season.not_in_roster)}</p>
                )}
                {season.reason && <p className="text-xs text-muted">{season.reason}</p>}
            </div>
        </li>
    );
}

function ShowSection({ show }: { show: ShowGaps }) {
    const started = show.seasons.filter((s) => s.status !== 'not_started');
    const notStarted = show.seasons.filter((s) => s.status === 'not_started');
    const notStartedEpisodes = notStarted.reduce((sum, s) => sum + (s.episode_count ?? 0), 0);
    const checked = show.status === 'checked';
    return (
        <section aria-label={show.name} className="overflow-hidden rounded-lg border border-line bg-surface">
            <header className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-b border-line px-2.5 py-2">
                <h2 className="font-semibold break-words">
                    {show.name}
                    {show.year ? <span className="font-normal text-muted"> ({show.year})</span> : null}
                </h2>
                <span className="text-sm text-muted">
                    {show.episode_count != null && checked
                        ? `${show.present_count} of ${plural(show.episode_count, 'episode')}`
                        : plural(show.present_count, 'episode')}
                </span>
                <span
                    className={`ml-auto rounded-sm border px-1.5 py-0.5 text-xs font-medium ${
                        !checked
                            ? 'border-line text-muted'
                            : show.missing_count > 0
                              ? 'border-warn/50 text-warn'
                              : 'border-good/50 text-good'
                    }`}
                >
                    {!checked ? 'Not checked' : show.missing_count > 0 ? `${show.missing_count} missing` : 'Complete'}
                </span>
                {show.reason && <p className="w-full text-xs text-muted">{show.reason}</p>}
                {show.disc_order && (
                    <p className="w-full text-xs text-muted">
                        The discs number some episodes differently (TMDB&apos;s {show.disc_order}). Disc numbers are shown beside
                        what is missing.
                    </p>
                )}
                {checked && show.numbering !== 'aired' && show.numbering !== 'tvdb' && (
                    <p className="w-full text-xs text-muted">
                        Numbered in {show.numbering} order; compared with the aired order.
                    </p>
                )}
            </header>
            <ul className="divide-y divide-line" aria-label={`${show.name} seasons`}>
                {started.map((season) => (
                    <SeasonRow key={season.season_number} season={season} />
                ))}
            </ul>
            {notStarted.length > 0 && (
                <details className="border-t border-line">
                    <summary className={`cursor-pointer px-2.5 py-2 text-sm text-muted hover:bg-raised ${FOCUS}`}>
                        Not started: {notStarted.map((s) => seasonLabel(s.season_number)).join(', ')} (
                        {plural(notStartedEpisodes, 'episode')})
                    </summary>
                    <ul className="divide-y divide-line border-t border-line">
                        {notStarted.map((season) => (
                            <SeasonRow key={season.season_number} season={season} />
                        ))}
                    </ul>
                </details>
            )}
        </section>
    );
}

/**
 * Library: per TV show, what is missing and which disc of the set holds it.
 * Compared with TMDB's season lists; the disc comes from past rips that
 * matched a track to the episode.
 */
export function Library() {
    const queryClient = useQueryClient();
    const gaps = useQuery(libraryGapsQuery());
    const [onlyGaps, setOnlyGaps] = useState(true);
    const [text, setText] = useState('');
    const ids = { search: useId(), only: useId() };
    const refresh = useMutation({ mutationFn: () => refreshLibraryGaps(queryClient) });
    const recheck = {
        id: 'library.refresh',
        name: 'Check the library again',
        section: 'Library',
        keywords: 'refresh rescan gaps missing episodes',
        busy: refresh.isPending,
        perform: () => refresh.mutate(),
    };
    useCommands([recheck]);

    const data = gaps.data;
    const shows = data?.shows ?? [];
    const needle = text.trim().toLowerCase();
    const matching = shows.filter((s) => !needle || s.name.toLowerCase().includes(needle));
    const visible = matching.filter((s) => !onlyGaps || s.missing_count > 0);
    const hiddenComplete = matching.filter((s) => s.status === 'checked' && s.missing_count === 0).length;
    const hiddenUnchecked = matching.filter((s) => s.status !== 'checked').length;

    return (
        <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <h1 className="text-xl font-semibold">Library</h1>
                {data?.scanned_at && (
                    <span className="text-sm text-muted">
                        Checked {new Date(data.scanned_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </span>
                )}
                <CommandButton command={recheck} look="quiet" className="ml-auto" />
            </div>
            <LibraryTabs />
            {refresh.isError && (
                <p role="alert" className="text-sm break-words text-bad">
                    Couldn&apos;t check the library: {errorText(refresh.error)}
                </p>
            )}

            <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface p-2.5 sm:flex-row sm:items-center" role="search">
                <label htmlFor={ids.search} className="sr-only">
                    Search shows
                </label>
                <input
                    id={ids.search}
                    type="search"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="Search by show"
                    className={`${FIELD} sm:flex-1`}
                />
                <label htmlFor={ids.only} className="flex shrink-0 items-center gap-2 text-sm">
                    <input
                        id={ids.only}
                        type="checkbox"
                        checked={onlyGaps}
                        onChange={(e) => setOnlyGaps(e.target.checked)}
                        className={`size-5 accent-accent ${FOCUS}`}
                    />
                    Only shows with gaps
                </label>
            </div>

            {gaps.isPending ? (
                <p className="py-16 text-center text-muted">Checking the library…</p>
            ) : gaps.isError && !data ? (
                <p role="alert" className="py-16 text-center break-words text-bad">
                    Couldn&apos;t check the library: {errorText(gaps.error)}
                </p>
            ) : data && !data.configured ? (
                <p className="py-16 text-center text-muted">
                    No TV library folder is set.{' '}
                    <Link to="/settings" className={`rounded text-accent underline ${FOCUS}`}>
                        Settings
                    </Link>
                </p>
            ) : data?.reason ? (
                <p role="alert" className="py-16 text-center break-words text-bad">
                    {data.reason}
                </p>
            ) : shows.length === 0 ? (
                <p className="py-16 text-center text-muted">No TV shows in the library yet.</p>
            ) : visible.length === 0 ? (
                <p className="py-16 text-center text-muted">
                    {matching.length === 0 ? 'No shows match.' : 'No gaps: every checked show is complete.'}
                </p>
            ) : (
                <div className="flex flex-col gap-3" aria-label="Shows">
                    {visible.map((show) => (
                        <ShowSection key={show.folder} show={show} />
                    ))}
                </div>
            )}

            {data && onlyGaps && (hiddenComplete > 0 || hiddenUnchecked > 0) && (
                <p className="text-center text-xs text-faint">
                    Hidden:{' '}
                    {[
                        hiddenComplete > 0 ? `${plural(hiddenComplete, 'complete show')}` : null,
                        hiddenUnchecked > 0 ? `${plural(hiddenUnchecked, 'show')} not checked` : null,
                    ]
                        .filter(Boolean)
                        .join(', ')}
                    .
                </p>
            )}
        </div>
    );
}
