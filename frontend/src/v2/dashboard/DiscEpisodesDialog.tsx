import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { discEpisodesMutation } from '../api/dashboard';
import { useDiscNumbers } from '../api/discNumbering';
import { reIdentifyMutation } from '../api/identity';
import { errorText, rosterQuery, type Job } from '../api/queries';
import { discEpisodeText } from '../discNumbers';
import { CloseButton, Modal } from '../history/Modal';
import { BUTTON, FIELD } from '../history/styles';
import { episodeName, episodeOption, isHad, parseDiscEpisodes } from './discEpisodes';

/** The season can change only where re-identify is accepted. */
const SEASON_EDITABLE = new Set(['ripping', 'review_needed']);

const LABEL = 'flex flex-col gap-1.5 text-sm font-medium';
const SMALL_FIELD = `${FIELD} w-24`;

/**
 * "Episodes on disc": the season and the first and last episode printed on a
 * TV disc, so its tracks are matched only to those. Episodes another disc
 * already added to the library are marked "✓ have (Disc N)". Saves through
 * `PUT /jobs/{id}/disc-episodes`; a changed season is re-identified first.
 */
export function DiscEpisodesDialog({
    job,
    open,
    onOpenChange,
    onSaved,
}: {
    job: Job;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSaved: (text: string) => void;
}) {
    return (
        <Modal
            open={open}
            onOpenChange={onOpenChange}
            title="Episodes on disc"
            description={`Enter what's printed on ${job.detected_title ? `this ${job.detected_title} disc` : 'the disc'}. Tracks are then matched only to these episodes. Tracks already matched keep their match.`}
        >
            {open && <Form job={job} close={() => onOpenChange(false)} onSaved={onSaved} />}
        </Modal>
    );
}

function Form({ job, close, onSaved }: { job: Job; close: () => void; onSaved: (text: string) => void }) {
    const current = parseDiscEpisodes(job.disc_episodes_json);
    const [season, setSeason] = useState(job.detected_season != null ? String(job.detected_season) : '');
    const [first, setFirst] = useState(current ? String(current[0]) : '');
    const [last, setLast] = useState(current ? String(current[current.length - 1]) : '');
    const [error, setError] = useState<string | null>(null);
    const reIdentify = useMutation(reIdentifyMutation());
    const save = useMutation(discEpisodesMutation());
    const saving = reIdentify.isPending || save.isPending;
    const seasonEditable = SEASON_EDITABLE.has(job.state);
    const ids = { season: useId(), first: useId(), last: useId(), hint: useId() };

    // The season's real episodes, so first and last can be picked by name.
    const seasonNum = /^\d+$/.test(season.trim()) ? Number(season) : null;
    const roster = useQuery({ ...rosterQuery(job.id, seasonNum), enabled: seasonNum != null, staleTime: 10 * 60_000 });
    const listed = roster.data?.available && seasonNum != null && roster.data.season_number === seasonNum ? (roster.data.episodes ?? []) : [];
    const episodes = [...listed].sort((a, b) => a.episode_number - b.episode_number);
    const hasList = episodes.length > 0;
    // A value from another season (or a saved range off this list) shows as unpicked.
    const inList = (v: string) => episodes.some((e) => String(e.episode_number) === v);
    const firstValue = hasList && !inList(first) ? '' : first;
    const lastValue = hasList && !inList(last) ? '' : last;
    const firstNum = parseInt(firstValue, 10);
    const lastChoices = Number.isNaN(firstNum) ? episodes : episodes.filter((e) => e.episode_number >= firstNum);
    const firstEpisode = episodes.find((e) => e.episode_number === firstNum);
    const had = episodes.filter(isHad).length;
    // The box may count the season differently: each choice then says its printed number.
    const discNumbers = useDiscNumbers(roster.data?.episode_source === 'tvdb' ? null : job.tmdb_id);
    const renumbered = episodes.some((e) => discEpisodeText(e.episode_code, discNumbers) !== null);

    let hint: string | null = null;
    if (seasonNum != null) {
        if (hasList) {
            hint =
                `Season ${seasonNum} has ${episodes.length} episode${episodes.length === 1 ? '' : 's'}: ` +
                `${episodeName(episodes[0])} to ${episodeName(episodes[episodes.length - 1])}` +
                (had ? `. You already have ${had} of them (marked ✓ have).` : '.') +
                (renumbered ? ' The discs number this season differently: go by the "disc ep" number beside each episode.' : '');
        } else if (roster.isFetching) hint = "Looking up this season's episodes…";
        else hint = `Couldn't look up season ${seasonNum}'s episodes. Type the numbers instead.`;
    }

    const failed = (err: unknown) => setError(errorText(err).replace(/^Value error, /, ''));
    const path = { job_id: job.id };

    const submit = async () => {
        const s = parseInt(season, 10);
        const f = parseInt(firstValue, 10);
        const l = lastValue.trim() === '' ? f : parseInt(lastValue, 10);
        if (Number.isNaN(s) || s < 0) return setError('Enter the season (0 for specials).');
        if (Number.isNaN(f) || Number.isNaN(l) || f < 0) return setError(hasList ? 'Pick the first episode.' : 'Enter the first and last episode.');
        if (l < f) return setError('The last episode comes before the first.');
        setError(null);
        try {
            if (s !== job.detected_season) {
                await reIdentify.mutateAsync({
                    path,
                    body: { title: job.detected_title || job.volume_label, content_type: 'tv', season: s, tmdb_id: job.tmdb_id ?? null },
                });
            }
            await save.mutateAsync({ path, body: { first: f, last: l } });
            close();
            onSaved('Episodes on disc saved. Tracks matched from now on use them.');
        } catch (err) {
            failed(err);
        }
    };
    const clear = async () => {
        setError(null);
        try {
            await save.mutateAsync({ path, body: { first: null, last: null } });
            close();
            onSaved('Episodes on disc cleared.');
        } catch (err) {
            failed(err);
        }
    };

    return (
        <form
            className="mt-3 flex flex-col gap-3"
            data-testid="disc-episodes"
            onSubmit={(e) => {
                e.preventDefault();
                if (!saving) void submit();
            }}
        >
            <div className="flex flex-wrap items-end gap-3">
                <label htmlFor={ids.season} className={LABEL}>
                    Season
                    <input
                        id={ids.season}
                        type="number"
                        inputMode="numeric"
                        min={0}
                        max={99}
                        value={season}
                        disabled={!seasonEditable}
                        onChange={(e) => setSeason(e.target.value)}
                        aria-describedby={ids.hint}
                        className={SMALL_FIELD}
                    />
                </label>
                {!hasList && (
                    <>
                        <label htmlFor={ids.first} className={LABEL}>
                            First episode
                            <input
                                id={ids.first}
                                type="number"
                                inputMode="numeric"
                                min={0}
                                max={999}
                                value={first}
                                onChange={(e) => setFirst(e.target.value)}
                                className={SMALL_FIELD}
                            />
                        </label>
                        <label htmlFor={ids.last} className={LABEL}>
                            Last episode
                            <input
                                id={ids.last}
                                type="number"
                                inputMode="numeric"
                                min={0}
                                max={999}
                                value={last}
                                placeholder={first || undefined}
                                onChange={(e) => setLast(e.target.value)}
                                className={SMALL_FIELD}
                            />
                        </label>
                    </>
                )}
            </div>
            {!seasonEditable && <p className="text-sm text-muted">The season can be changed while the disc is ripping or in review.</p>}

            {hasList && (
                <div className="flex flex-col gap-3">
                    <label htmlFor={ids.first} className={LABEL}>
                        First episode
                        <select id={ids.first} value={firstValue} onChange={(e) => setFirst(e.target.value)} className={FIELD}>
                            <option value="">{`Pick one · season starts at ${episodeName(episodes[0])}`}</option>
                            {episodes.map((e) => (
                                <option key={e.episode_number} value={String(e.episode_number)}>
                                    {episodeOption(e, discNumbers)}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label htmlFor={ids.last} className={LABEL}>
                        Last episode
                        <select id={ids.last} value={lastValue} onChange={(e) => setLast(e.target.value)} className={FIELD}>
                            <option value="">
                                {firstEpisode ? `Same as first · ${episodeName(firstEpisode)}` : `Pick one · season ends at ${episodeName(episodes[episodes.length - 1])}`}
                            </option>
                            {lastChoices.map((e) => (
                                <option key={e.episode_number} value={String(e.episode_number)}>
                                    {episodeOption(e, discNumbers)}
                                </option>
                            ))}
                        </select>
                    </label>
                </div>
            )}

            <p id={ids.hint} className="text-sm text-muted empty:hidden" aria-live="polite">
                {hint}
            </p>

            {error && (
                <p role="alert" className="rounded-md bg-bad/10 px-3 py-1.5 text-sm text-bad">
                    {error}
                </p>
            )}

            <div className="flex flex-wrap justify-end gap-2">
                <CloseButton />
                {current && (
                    <button type="button" disabled={saving} onClick={() => void clear()} className={BUTTON.plain}>
                        Clear
                    </button>
                )}
                <button type="submit" disabled={saving} className={BUTTON.primary}>
                    {saving ? 'Saving…' : 'Save'}
                </button>
            </div>
        </form>
    );
}
