import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { errorText } from '../api/queries';
import { nextDisc, setCount, setQuery, setScope, type SetDisc, type SetMovie, type SetSeason } from '../api/sets';
import { CommandButton } from '../commands/CommandButton';
import { useCommands } from '../commands/useCommands';
import { episodeList, plural } from '../format';
import { FOCUS } from '../history/styles';
import { useFinishSet } from '../sets/useSetActions';

const OUTCOME: Record<SetDisc['outcome'], { text: string; tone: string }> = {
    added: { text: 'In library', tone: 'text-good' },
    failed: { text: 'Failed', tone: 'text-bad' },
    review: { text: 'Needs you', tone: 'text-warn' },
    working: { text: 'Working', tone: 'text-muted' },
};

function DiscLine({ disc }: { disc: SetDisc }) {
    const outcome = OUTCOME[disc.outcome];
    const label = disc.label || `Disc ${disc.disc_number ?? '?'}`;
    const link =
        disc.outcome === 'review' ? (
            <Link to="/review/$jobId" params={{ jobId: disc.job_id }} className={`font-mono text-ink hover:underline ${FOCUS}`}>
                {label}
            </Link>
        ) : disc.outcome === 'working' ? (
            <Link to="/" hash={`job-${disc.job_id}`} className={`font-mono text-ink hover:underline ${FOCUS}`}>
                {label}
            </Link>
        ) : (
            <Link to="/history/$jobId" params={{ jobId: disc.job_id }} className={`font-mono text-ink hover:underline ${FOCUS}`}>
                {label}
            </Link>
        );
    return (
        <li className="text-xs text-muted">
            {link}
            {disc.disc_number != null && ` · disc ${disc.disc_number}`} · <span className={outcome.tone}>{outcome.text}</span>
            {disc.episodes > 0 && ` · ${plural(disc.episodes, 'episode')}`}
        </li>
    );
}

/** Discs known (from past rips) to hold the season's missing episodes, with those episodes. */
function holders(season: SetSeason): { label: string; episodes: number[] }[] {
    const byDisc = new Map<string, number[]>();
    for (const missing of season.missing) {
        for (const disc of missing.discs) {
            const label = disc.volume_label || `Disc ${disc.disc_number ?? '?'} (job ${disc.job_id})`;
            byDisc.set(label, [...(byDisc.get(label) ?? []), missing.episode_number]);
        }
    }
    return [...byDisc].map(([label, episodes]) => ({ label, episodes }));
}

function SeasonRow({ season, next }: { season: SetSeason; next: boolean }) {
    const missing = season.missing.map((m) => m.episode_number);
    const count = season.aired == null ? plural(season.in_library, 'episode') : `${season.in_library} of ${season.aired}`;
    return (
        <li aria-label={`Season ${season.season_number}`} className="flex flex-col gap-1 px-3 py-2 sm:flex-row sm:items-start sm:gap-3">
            <div className="flex shrink-0 items-baseline gap-2 sm:w-32">
                <span className="w-10 font-medium">S{season.season_number}</span>
                <span className="text-sm text-muted tabular-nums">{count}</span>
            </div>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
                {season.status === 'complete' ? (
                    <p className="text-sm text-good">Complete</p>
                ) : season.status === 'unchecked' ? (
                    <p className="text-sm text-muted">{season.reason ?? 'Not checked'}</p>
                ) : (
                    <p className="text-sm text-warn">
                        {season.status === 'not_started' ? 'Not started' : `Missing: ${episodeList(missing)}`}
                        {next && <span className="ml-2 rounded-sm border border-accent/50 px-1 text-xs text-accent">Next</span>}
                    </p>
                )}
                {season.pending.length > 0 && (
                    <p className="text-xs text-muted">On discs not added yet: {episodeList(season.pending)}</p>
                )}
                {holders(season).map((disc) => (
                    <p key={disc.label} className="text-xs text-muted">
                        <span className="font-mono text-ink">{disc.label}</span> holds {episodeList(disc.episodes)}
                    </p>
                ))}
                {season.discs.length > 0 && (
                    <ul aria-label={`Discs ripped for season ${season.season_number}`} className="flex flex-col gap-0.5">
                        {season.discs.map((disc) => (
                            <DiscLine key={disc.job_id} disc={disc} />
                        ))}
                    </ul>
                )}
            </div>
        </li>
    );
}

function MovieRow({ movie }: { movie: SetMovie }) {
    return (
        <li aria-label={movie.title} className="flex flex-col gap-1 px-3 py-2">
            <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium">{movie.title}</span>
                {movie.year && <span className="text-sm text-muted">({movie.year})</span>}
                <span className={`ml-auto text-sm ${movie.in_library ? 'text-good' : 'text-warn'}`}>
                    {movie.in_library ? 'In library' : 'Not yet'}
                </span>
            </div>
            {movie.added_by_job != null && (
                <p className="text-xs text-muted">
                    Added by{' '}
                    <Link to="/history/$jobId" params={{ jobId: movie.added_by_job }} className={`text-ink hover:underline ${FOCUS}`}>
                        rip {movie.added_by_job}
                    </Link>
                </p>
            )}
            {movie.discs.length > 0 && (
                <ul aria-label={`Discs ripped for ${movie.title}`} className="flex flex-col gap-0.5">
                    {movie.discs.map((disc) => (
                        <DiscLine key={disc.job_id} disc={disc} />
                    ))}
                </ul>
            )}
        </li>
    );
}

/** One set: how far through it the library is, per season or per film. */
export function SetDetail() {
    const { setId } = useParams({ from: '/sets/$setId' });
    const { data: set, error, isPending } = useQuery(setQuery(setId));
    const finish = useFinishSet(set);
    useCommands([finish.command]);

    if (isPending) return <p className="py-16 text-center text-muted">Checking the library…</p>;
    if (!set) {
        return (
            <p role="alert" className="py-16 text-center break-words text-bad">
                Couldn&apos;t load the set: {errorText(error)}
            </p>
        );
    }
    const next = nextDisc(set);
    return (
        <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h1 className="text-xl font-semibold break-words">
                    {set.name}
                    {set.year ? <span className="font-normal text-muted"> ({set.year})</span> : null}
                </h1>
                <span className="text-sm text-muted">
                    {setScope(set)} · <span className="tabular-nums">{setCount(set)}</span>
                    {next && !set.complete ? ` · ${next}` : ''}
                </span>
                {set.active && <CommandButton command={finish.command} look={set.complete ? 'primary' : 'quiet'} className="ml-auto" />}
            </div>
            {set.complete && set.active && <p className="text-sm font-medium text-good">Set complete: everything is in the library.</p>}
            {!set.active && <p className="text-sm text-muted">Finished. New discs are identified on their own.</p>}
            {finish.error && (
                <p role="alert" className="text-sm break-words text-bad">
                    Couldn&apos;t finish the set: {finish.error}
                </p>
            )}
            {set.reason && <p className="text-sm text-muted">{set.reason}</p>}
            {set.kind === 'tv' ? (
                <ul aria-label="Seasons" className="divide-y divide-line rounded-lg border border-line bg-surface">
                    {set.seasons.map((season) => (
                        <SeasonRow key={season.season_number} season={season} next={set.next?.season === season.season_number} />
                    ))}
                </ul>
            ) : (
                <ul aria-label="Films" className="divide-y divide-line rounded-lg border border-line bg-surface">
                    {set.movies.map((movie) => (
                        <MovieRow key={movie.tmdb_id} movie={movie} />
                    ))}
                </ul>
            )}
            {set.library_folder && <p className="text-xs text-faint">Library folder: {set.library_folder}</p>}
            <p className="text-sm">
                <Link to="/sets" className={`text-accent underline underline-offset-2 ${FOCUS}`}>
                    All sets
                </Link>
            </p>
        </div>
    );
}
