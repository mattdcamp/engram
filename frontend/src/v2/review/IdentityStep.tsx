import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState, type ReactNode } from 'react';
import { useDebounced } from '../ui/useDebounced';
import { useMissingSeasons } from './seasonCheck';
import { SeasonNote } from './SeasonNote';
import {
    reIdentifyMutation,
    setNameMutation,
    showSeasonsQuery,
    tmdbSearchQuery,
    type ReIdentifyRequest,
    type SetNameRequest,
} from '../api/identity';
import { errorText, jobIdOfKey, jobsKey, type Job } from '../api/queries';
import {
    confirmLabel,
    describeAi,
    parseAiIdentity,
    parseCandidates,
    parsePrompt,
    seasonBody,
    seasonWords,
    startText,
    type Choice,
    type Kind,
    type Season,
} from './identity';
import { seasonName } from './season';

const SEARCH_DELAY_MS = 300;
/** Seasons offered when TMDB can't list a show's own (as the old interface does). */
const FALLBACK_SEASONS = 15;
const POSTER_BASE = 'https://image.tmdb.org/t/p/w92';

const FOCUS_RING = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';
const FIELD = `w-full rounded-md border border-line bg-raised px-3 py-1.5 text-base sm:text-sm placeholder:text-faint ${FOCUS_RING}`;

/** Sends an identity answer; refreshes the disc and hands back on success. */
function useAnswer(job: Job, onDone: () => void) {
    const queryClient = useQueryClient();
    const settle = () => {
        void queryClient.invalidateQueries({ predicate: (q) => jobIdOfKey(q.queryKey) === job.id });
        void queryClient.invalidateQueries({ queryKey: jobsKey() });
        onDone();
    };
    const reIdentify = useMutation({ ...reIdentifyMutation(), onSuccess: settle });
    const setName = useMutation({ ...setNameMutation(), onSuccess: settle });
    const path = { job_id: job.id };
    const error = reIdentify.error ?? setName.error;
    return {
        busy: reIdentify.isPending || setName.isPending,
        error: error ? errorText(error) : null,
        reIdentify: (body: ReIdentifyRequest) => {
            setName.reset();
            reIdentify.mutate({ path, body });
        },
        setName: (body: SetNameRequest) => {
            reIdentify.reset();
            setName.mutate({ path, body });
        },
    };
}

function kindLabel(kind: Kind) {
    return kind === 'tv' ? 'TV' : 'Movie';
}

/** A poster thumbnail, or a quiet tile saying what kind of title it is. */
function Thumb({ choice }: { choice: Choice }) {
    return (
        <span
            className="relative aspect-[2/3] w-12 shrink-0 overflow-hidden rounded-md bg-raised border border-line"
            aria-hidden
        >
            {choice.posterPath ? (
                <img
                    src={`${POSTER_BASE}${choice.posterPath}`}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    className="size-full object-cover"
                />
            ) : (
                <span className="absolute inset-0 grid place-items-center text-[11px] font-medium text-faint">
                    {kindLabel(choice.kind)}
                </span>
            )}
        </span>
    );
}

/** One choosable title: a radio in a group, so arrow keys move between them. */
function Option({
    name,
    choice,
    checked,
    onChoose,
    children,
}: {
    name: string;
    choice: Choice;
    checked: boolean;
    onChoose: () => void;
    children?: ReactNode;
}) {
    return (
        <label
            className="flex cursor-pointer items-start gap-2 rounded-md p-2.5 ring-1 ring-line hover:bg-raised/60 has-checked:bg-accent/10 has-checked:ring-2 has-checked:ring-accent has-focus-visible:ring-2 has-focus-visible:ring-accent"
            data-choice={`${choice.kind}-${choice.tmdbId ?? choice.title}`}
        >
            <input type="radio" name={name} checked={checked} onChange={onChoose} className="sr-only" />
            <Thumb choice={choice} />
            <span className="min-w-0 flex-1 py-0.5">
                <span className="block font-medium break-words">{choice.title}</span>{' '}
                <span className="mt-0.5 block text-sm text-muted">
                    {choice.year ? `${choice.year} · ` : ''}
                    {kindLabel(choice.kind)}
                </span>{' '}
                {children}
            </span>
        </label>
    );
}

/** Season picker: TMDB's own season numbers for a known show, else a plain range. */
function SeasonSelect({
    tmdbId,
    value,
    onChange,
}: {
    tmdbId: number | null;
    value: Season;
    onChange: (season: Season) => void;
}) {
    const id = useId();
    const { data } = useQuery({ ...showSeasonsQuery(tmdbId ?? 0), enabled: tmdbId != null });
    const listed = tmdbId != null ? (data?.season_numbers ?? null) : null;
    const base = listed ?? Array.from({ length: FALLBACK_SEASONS + 1 }, (_, n) => n);
    const numbers = [...new Set([...base, ...(value === 'all' ? [] : [value])])].sort((a, b) => a - b);
    const missing = listed != null && value !== 'all' && !listed.includes(value);
    return (
        <div className="flex flex-col gap-1.5">
            <label htmlFor={id} className="text-sm font-medium">
                Season
            </label>
            <select
                id={id}
                value={String(value)}
                onChange={(e) => onChange(e.target.value === 'all' ? 'all' : Number(e.target.value))}
                className={`${FIELD} sm:max-w-xs`}
            >
                <option value="all">All seasons</option>
                {numbers.map((n) => (
                    <option key={n} value={n}>
                        {seasonName(n)}
                    </option>
                ))}
            </select>
            {missing && (
                <p className="text-sm text-warn" role="status">
                    TMDB lists no {seasonWords(value)} for this show. Check it&apos;s the right one.
                </p>
            )}
        </div>
    );
}

function Confirm({
    label,
    enabled,
    busy,
    error,
    onConfirm,
}: {
    label: string;
    enabled: boolean;
    busy: boolean;
    error: string | null;
    onConfirm: () => void;
}) {
    return (
        <div className="flex flex-col gap-2">
            {error && (
                <p role="alert" className="rounded-md bg-bad/10 px-3 py-1.5 text-sm text-bad">
                    {error}
                </p>
            )}
            <button
                type="button"
                disabled={!enabled || busy}
                onClick={onConfirm}
                className={`w-full rounded-md bg-accent px-3 py-2 text-base font-medium text-balance break-words text-on-accent hover:opacity-90 disabled:opacity-50 sm:w-auto sm:self-end ${FOCUS_RING} focus-visible:ring-offset-2 focus-visible:ring-offset-surface`}
            >
                {busy ? 'Saving…' : label}
            </button>
        </div>
    );
}

function Heading({ children, note }: { children: ReactNode; note?: string | null }) {
    return (
        <div>
            <h2 className="text-base font-semibold">{children}</h2>
            {note && <p className="mt-1 text-sm text-muted">{note}</p>}
        </div>
    );
}

/** The show is known but not the season: ask only that. Answered through set-name. */
function SeasonOnly({
    job,
    reason,
    onDone,
    onDifferentShow,
}: {
    job: Job;
    reason: string;
    onDone: () => void;
    onDifferentShow: () => void;
}) {
    const [season, setSeason] = useState<Season>(job.detected_season ?? 'all');
    const answer = useAnswer(job, onDone);
    const title = job.detected_title || job.volume_label;
    return (
        <section className="flex flex-col gap-3" aria-label="Which season">
            <Heading note={reason || job.review_reason}>Which season of {title} is this?</Heading>
            <SeasonSelect tmdbId={job.tmdb_id ?? null} value={season} onChange={setSeason} />
            <Confirm
                label={`This is ${title}, ${seasonWords(season)}`}
                enabled
                busy={answer.busy}
                error={answer.error}
                onConfirm={() => answer.setName({ name: title, content_type: 'tv', ...seasonBody(season) })}
            />
            <button
                type="button"
                onClick={onDifferentShow}
                className={`self-start rounded text-sm text-muted underline-offset-4 hover:text-ink hover:underline ${FOCUS_RING}`}
            >
                It&apos;s a different show
            </button>
        </section>
    );
}

function SearchStatus({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | 'bad' }) {
    return <p className={`px-1 text-sm ${tone === 'bad' ? 'text-bad' : 'text-muted'}`}>{children}</p>;
}

/**
 * Which show or film the disc is: quick picks (same-name twins, the AI's
 * guess), TMDB search, or a title typed by hand; then the season for TV.
 */
function WhichTitle({ job, byName, reason, onDone }: { job: Job; byName: boolean; reason: string; onDone: () => void }) {
    const jobKind: Kind = job.content_type === 'tv' ? 'tv' : 'movie';
    const [query, setQuery] = useState(() => startText(job));
    const searched = useDebounced(query.trim(), SEARCH_DELAY_MS);
    const search = useQuery({ ...tmdbSearchQuery(searched), enabled: searched !== '' });
    const [pick, setPick] = useState<Choice | null>(null);
    const [season, setSeason] = useState<Season>(job.detected_season ?? 'all');
    const [typing, setTyping] = useState(false);
    const [typedTitle, setTypedTitle] = useState(() => startText(job));
    const [typedKind, setTypedKind] = useState<Kind>(jobKind);
    const answer = useAnswer(job, onDone);
    const resultsName = useId();
    const quickName = useId();
    const searchId = useId();
    const typedId = useId();

    const twins = parseCandidates(job.candidates_json).map(
        (c): Choice => ({ title: c.name, kind: jobKind, tmdbId: c.tmdb_id, year: c.year }),
    );
    const ai = parseAiIdentity(job.ai_identity_json);
    const aiChoice: Choice | null =
        ai?.status === 'ready' && ai.name && ai.tmdb_id != null && ai.content_type
            ? { title: ai.name, kind: ai.content_type, tmdbId: ai.tmdb_id, year: ai.year }
            : null;

    const results = (search.data?.results ?? []).map(
        (r): Choice => ({
            title: r.name,
            kind: r.type,
            tmdbId: r.tmdb_id,
            year: r.year || undefined,
            posterPath: r.poster_path,
        }),
    );
    // Shows TMDB lists without the disc's season, flagged on each result and twin.
    const missingSeason = useMissingSeasons([...twins, ...results], season);

    const choice: Choice | null = typing
        ? typedTitle.trim()
            ? { title: typedTitle.trim(), kind: typedKind, tmdbId: null }
            : null
        : pick;
    const isPicked = (c: Choice) => !typing && pick?.kind === c.kind && pick.tmdbId === c.tmdbId;
    const choose = (c: Choice, aiSeason?: number | null) => {
        setPick(c);
        if (c.kind === 'tv' && aiSeason != null) setSeason(aiSeason);
    };

    const confirm = () => {
        if (!choice) return;
        // A movie has no season; a null season leaves the job's as it is.
        const seasonFields = choice.kind === 'tv' ? seasonBody(season) : { season: null };
        if (typing && byName) {
            answer.setName({ name: choice.title, content_type: choice.kind, ...seasonFields });
        } else {
            answer.reIdentify({
                title: choice.title,
                content_type: choice.kind,
                ...seasonFields,
                tmdb_id: choice.tmdbId,
            });
        }
    };

    const waiting = query.trim() !== searched || search.isFetching;
    const heading = twins.length >= 2 ? 'More than one show matches this disc. Which is it?' : 'What is this disc?';

    return (
        <section className="flex flex-col gap-3" aria-label="What is this disc">
            <Heading note={reason || job.review_reason}>{heading}</Heading>

            {ai?.status === 'pending' && (
                <p className="rounded-md border border-line bg-raised/50 px-3 py-1.5 text-sm">
                    Asking the AI which movie or show this disc is…
                </p>
            )}
            {ai?.status === 'applied' && ai.name && (
                <p className="rounded-md bg-good/10 px-3 py-1.5 text-sm text-good">
                    Identified by the AI as {describeAi(ai)}
                    {ai.reason ? `: ${ai.reason}` : ''}
                </p>
            )}

            {!typing && (aiChoice || twins.length > 0) && (
                <div role="radiogroup" aria-label="Suggestions" className="flex flex-col gap-2">
                    <p className="text-sm font-medium">Suggestions</p>
                    {aiChoice && ai && (
                        <Option
                            name={quickName}
                            choice={aiChoice}
                            checked={isPicked(aiChoice)}
                            onChoose={() => choose(aiChoice, ai.season)}
                        >
                            <span className="mt-1 block text-sm text-accent">AI suggests {describeAi(ai)}</span>
                            {ai.reason && <span className="mt-0.5 block text-sm text-muted">{ai.reason}</span>}
                        </Option>
                    )}
                    {twins.map((twin) => (
                        <Option
                            key={twin.tmdbId}
                            name={quickName}
                            choice={twin}
                            checked={isPicked(twin)}
                            onChoose={() => choose(twin)}
                        >
                            <span className="mt-1 block text-sm text-faint">TMDB #{twin.tmdbId}</span>
                            <SeasonNote note={twin.tmdbId != null ? missingSeason.get(twin.tmdbId) : undefined} />
                        </Option>
                    ))}
                </div>
            )}

            {typing ? (
                <div className="flex flex-col gap-2">
                    <div className="flex flex-col gap-1.5">
                        <label htmlFor={typedId} className="text-sm font-medium">
                            Title
                        </label>
                        <input
                            id={typedId}
                            value={typedTitle}
                            onChange={(e) => setTypedTitle(e.target.value)}
                            placeholder="e.g. Thunderbirds"
                            className={FIELD}
                            autoComplete="off"
                        />
                    </div>
                    <div role="radiogroup" aria-label="Kind" className="grid grid-cols-2 gap-2 sm:max-w-xs">
                        {(['movie', 'tv'] as const).map((kind) => (
                            <label
                                key={kind}
                                className="cursor-pointer rounded-md px-3 py-1.5 text-center text-sm font-medium ring-1 ring-line has-checked:bg-accent has-checked:text-on-accent has-checked:ring-accent has-focus-visible:ring-2 has-focus-visible:ring-accent"
                            >
                                <input
                                    type="radio"
                                    name={`${typedId}-kind`}
                                    checked={typedKind === kind}
                                    onChange={() => setTypedKind(kind)}
                                    className="sr-only"
                                />
                                {kind === 'tv' ? 'TV show' : 'Movie'}
                            </label>
                        ))}
                    </div>
                    <button
                        type="button"
                        onClick={() => setTyping(false)}
                        className={`self-start rounded text-sm text-muted underline-offset-4 hover:text-ink hover:underline ${FOCUS_RING}`}
                    >
                        Search TMDB instead
                    </button>
                </div>
            ) : (
                <div className="flex flex-col gap-2">
                    <label htmlFor={searchId} className="text-sm font-medium">
                        Search TMDB
                    </label>
                    <input
                        id={searchId}
                        type="search"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder="Title of the show or film"
                        className={FIELD}
                        autoComplete="off"
                        spellCheck={false}
                    />
                    <div aria-live="polite" className="flex flex-col gap-2">
                        {searched === '' ? (
                            <SearchStatus>Type a title to search TMDB.</SearchStatus>
                        ) : waiting ? (
                            <SearchStatus>Searching…</SearchStatus>
                        ) : search.isError ? (
                            <SearchStatus tone="bad">{errorText(search.error)}</SearchStatus>
                        ) : results.length === 0 ? (
                            <SearchStatus>No results for “{searched}”.</SearchStatus>
                        ) : null}
                    </div>
                    {!waiting && results.length > 0 && (
                        <div role="radiogroup" aria-label="TMDB results" className="flex flex-col gap-2">
                            {results.map((result) => (
                                <Option
                                    key={`${result.kind}-${result.tmdbId}`}
                                    name={resultsName}
                                    choice={result}
                                    checked={isPicked(result)}
                                    onChoose={() => choose(result)}
                                >
                                    <SeasonNote note={result.tmdbId != null ? missingSeason.get(result.tmdbId) : undefined} />
                                </Option>
                            ))}
                        </div>
                    )}
                    <button
                        type="button"
                        onClick={() => setTyping(true)}
                        className={`self-start rounded text-sm text-muted underline-offset-4 hover:text-ink hover:underline ${FOCUS_RING}`}
                    >
                        Not on TMDB? Type the title
                    </button>
                </div>
            )}

            {choice?.kind === 'tv' && <SeasonSelect tmdbId={choice.tmdbId} value={season} onChange={setSeason} />}

            <Confirm
                label={choice ? confirmLabel(choice, season) : typing ? 'Type the title' : 'Choose what this disc is'}
                enabled={!!choice}
                busy={answer.busy}
                error={answer.error}
                onConfirm={confirm}
            />
        </section>
    );
}

/**
 * The identity step for a disc whose show or film isn't established: the
 * reviewer says what it is, then `onDone` runs. When only the season is
 * missing it asks just that.
 *
 * Requests: a TMDB pick (or the AI's, or a same-name twin) is a
 * `POST /jobs/{id}/re-identify` with its `tmdb_id`; a title typed by hand is
 * `POST /jobs/{id}/set-name` when the disc asked for a name, else re-identify
 * without an id (the server looks it up); a season answer is set-name with
 * the known title. A TV season of "All seasons" sends `all_seasons: true`.
 */
export function IdentityStep({ job, onDone }: { job: Job; onDone: () => void }) {
    const prompt = parsePrompt(job.identity_prompt_json);
    const [wholeIdentity, setWholeIdentity] = useState(false);
    const reason = prompt?.reason ?? '';
    if (prompt?.kind === 'season' && (job.detected_title || job.volume_label) && !wholeIdentity) {
        return <SeasonOnly job={job} reason={reason} onDone={onDone} onDifferentShow={() => setWholeIdentity(true)} />;
    }
    return (
        <WhichTitle job={job} byName={prompt?.kind === 'name'} reason={wholeIdentity ? '' : reason} onDone={onDone} />
    );
}
