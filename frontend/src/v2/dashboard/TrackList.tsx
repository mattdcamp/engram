import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import type { LiveTitle } from '../api/dashboard';
import { useDiscNumbers } from '../api/discNumbering';
import { rosterQuery, type Job } from '../api/queries';
import { configQuery } from '../api/settings';
import { CommandButton } from '../commands/CommandButton';
import { useCommands } from '../commands/useCommands';
import { discEpisodeText, type DiscNumbers } from '../discNumbers';
import { clock } from '../format';
import { ProgressBar } from '../ui/ProgressBar';
import { Spinner } from '../ui/Spinner';
import { activityOf, isWorking } from '../ui/trackActivity';
import { TrackFacts } from '../ui/TrackFacts';
import {
    activityLabel,
    autoSkipSummary,
    canUnskip,
    canStop,
    bytes,
    inLibrary,
    nothingRippedYet,
    rerippable,
    skipNote,
    trackError,
    trackName,
    trackProgress,
    TRACK_STATE_LABELS,
} from './discPhase';
import { StopTrack } from './StopTrack';
import { useTrackActions, type Outcome } from './useDiscActions';

const STATE_TONE: Record<string, string> = {
    completed: 'text-good',
    matched: 'text-good',
    failed: 'text-bad',
    review: 'text-accent',
    skipped: 'text-faint',
};

/** Episode code → name for a TV disc's season, when the roster is known. */
function useEpisodeNames(job: Job, titles: LiveTitle[]): Map<string, string> {
    const wanted = job.content_type === 'tv' && titles.some((t) => t.matched_episode && /^S\d+/i.test(t.matched_episode));
    const { data } = useQuery({ ...rosterQuery(job.id), enabled: wanted, staleTime: 10 * 60_000 });
    return new Map((data?.episodes ?? []).map((ep) => [ep.episode_code.toUpperCase(), ep.name]));
}

function TrackRow({
    job,
    title,
    names,
    discNumbers,
    report,
    refresh,
    beforeRip,
}: {
    job: Job;
    title: LiveTitle;
    names: Map<string, string>;
    /** What the show's discs call each episode, where that differs. */
    discNumbers: DiscNumbers;
    report: (outcome: Outcome) => void;
    refresh: () => void;
    beforeRip: boolean;
}) {
    const name = trackName(title, names);
    const disc = discEpisodeText(title.matched_episode, discNumbers);
    const label = `track ${title.title_index + 1}`;
    const actions = useTrackActions(job, title, report, refresh, name === `Track ${title.title_index + 1}` ? label : `${label} (${name})`, beforeRip);
    useCommands([actions.skip, actions.unskip, actions.rerip]);
    const { data: config } = useQuery(configQuery());
    const stoppable = config?.stop_track_enabled === true && canStop(job, title);
    const state = title.state ?? 'pending';
    const progress = trackProgress(title);
    const activity = activityLabel(title);
    const activityNow = activityOf(title);
    const activityPhase = activityNow?.phase;
    const working = state === 'ripping' || state === 'matching';
    const error = trackError(title);
    const skip = skipNote(title);
    const held = inLibrary(title);
    const confidence = title.match_confidence > 0 ? Math.round(title.match_confidence * 100) : null;
    const facts = [clock(title.duration_seconds)];
    if (title.file_size_bytes) facts.push(bytes(title.file_size_bytes));
    if (title.video_resolution) facts.push(title.video_resolution);
    if (title.is_extra) facts.push('extra');

    return (
        <li className="border-b border-line px-1 py-1.5" data-track={title.id} data-track-state={state}>
            <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
                <div className="min-w-0 flex-1 basis-48">
                    <p className="text-sm font-medium break-words">
                        <span className="text-faint tabular-nums">{title.title_index + 1}. </span>
                        {name}
                        {disc && (
                            <span data-episode-disc className="font-normal text-muted">
                                {' · '}
                                {disc}
                            </span>
                        )}
                    </p>
                    <p className="text-xs text-muted tabular-nums">{facts.join(' · ')}</p>
                    <TrackFacts title={title} />
                </div>
                <p
                    className={`text-xs font-medium ${activity ? `flex items-center gap-1.5 ${isWorking(activityNow) ? 'text-accent' : 'text-muted'}` : (STATE_TONE[state] ?? 'text-muted')}`}
                    {...(activity ? { role: 'status', 'data-activity': activityPhase } : {})}
                >
                    {isWorking(activityNow) && <Spinner />}
                    {activity ?? (held ? 'Already in the library' : (TRACK_STATE_LABELS[state] ?? state))}
                    {state === 'ripping' && progress !== null && <span className="font-normal tabular-nums"> · {Math.round(progress)}%</span>}
                    {(state === 'matched' || state === 'completed') && confidence !== null && title.match_source !== 'manual' && (
                        <span className="font-normal text-muted tabular-nums"> · {confidence}% sure</span>
                    )}
                </p>
            </div>
            {working && (
                <div className="mt-2">
                    <ProgressBar value={progress} label={`${TRACK_STATE_LABELS[state]} ${label}`} />
                    {state === 'ripping' && title.actual_size_bytes && title.expected_size_bytes ? (
                        <p className="mt-1 text-xs text-muted tabular-nums">
                            {bytes(title.actual_size_bytes)} of {bytes(title.expected_size_bytes)}
                        </p>
                    ) : null}
                </div>
            )}
            {stoppable && (
                <div className="mt-2">
                    <StopTrack job={job} title={title} label={label} report={report} refresh={refresh} />
                </div>
            )}
            {state === 'review' && !rerippable(title) && (
                <p className="mt-1 text-xs break-words text-muted">
                    {title.matched_episode && confidence !== null
                        ? `Best guess ${trackName(title, names)}, ${confidence}% sure. Confirm it in review.`
                        : 'No match found. Choose the episode in review.'}
                </p>
            )}
            {title.organized_to && state === 'completed' && (
                <p className="mt-1 text-xs break-all text-faint">In the library as {title.organized_to.split(/[\\/]/).slice(-2).join('/')}</p>
            )}
            {held ? (
                <p className="mt-1 text-xs break-words text-muted">
                    {held.episode ?? 'Not ripped again'}
                    {held.jobId !== null && (
                        <>
                            {', added by '}
                            <Link
                                to="/history/$jobId"
                                params={{ jobId: held.jobId }}
                                className="underline underline-offset-2 hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                            >
                                job {held.jobId}
                            </Link>
                        </>
                    )}
                </p>
            ) : (
                skip && <p className="mt-1 text-xs break-words text-muted">{skip.kind === 'auto' ? `Skipped by Engram: ${skip.reason}` : skip.reason}</p>
            )}
            {error && <p className="mt-1 text-xs break-words text-bad">{error}</p>}
            {(actions.skip.enabled || actions.unskip.enabled || actions.rerip.enabled) && (
                <div className="mt-2 flex flex-wrap gap-2">
                    {actions.skip.enabled && (
                        <CommandButton command={actions.skip} look="plain">
                            Skip
                        </CommandButton>
                    )}
                    {actions.unskip.enabled && (
                        <CommandButton command={actions.unskip} look="quiet">
                            {held ? 'Rip anyway' : 'Un-skip'}
                        </CommandButton>
                    )}
                    {actions.rerip.enabled && (
                        <CommandButton command={actions.rerip} look="quiet">
                            Re-rip this track
                        </CommandButton>
                    )}
                </div>
            )}
        </li>
    );
}

/** A disc's tracks: what each is doing, what it matched, and why any were skipped or failed. */
export function TrackList({
    job,
    titles,
    report,
    refresh,
}: {
    job: Job;
    titles: LiveTitle[];
    report: (outcome: Outcome) => void;
    refresh: () => void;
}) {
    const names = useEpisodeNames(job, titles);
    const matched = job.content_type === 'tv' && titles.some((t) => t.matched_episode && /^S\d+/i.test(t.matched_episode));
    const discNumbers = useDiscNumbers(matched ? job.tmdb_id : null);
    const beforeRip = nothingRippedYet(job, titles);
    const autoSkip = autoSkipSummary(
        titles,
        titles.some((t) => canUnskip(job, t, beforeRip)),
    );
    if (titles.length === 0) return <p className="text-sm text-muted">No tracks found on this disc yet.</p>;
    return (
        <div className="flex flex-col gap-2">
            {autoSkip && <p className="text-xs break-words text-muted">{autoSkip}</p>}
            <ul className="grid border-t border-line @xl:grid-cols-2 @xl:gap-x-4" aria-label="Tracks">
                {[...titles]
                    .sort((a, b) => a.title_index - b.title_index)
                    .map((title) => (
                        <TrackRow
                            key={title.id}
                            job={job}
                            title={title}
                            names={names}
                            discNumbers={discNumbers}
                            report={report}
                            refresh={refresh}
                            beforeRip={beforeRip}
                        />
                    ))}
            </ul>
        </div>
    );
}
