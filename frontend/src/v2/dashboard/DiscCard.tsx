import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { DiscNote } from '../ui/DiscNote';
import { useId, useState, type ReactNode } from 'react';
import { liveTitlesQuery, recoveryQuery, type DiscSummary, type LiveTitle } from '../api/dashboard';
import type { Job } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import { useCommands } from '../commands/useCommands';
import { jobName, plural } from '../format';
import { JobStatus } from '../ui/JobStatus';
import { Poster } from '../ui/Poster';
import { RipGraph } from '../ui/RipGraph';
import { DiscSetNote } from '../sets/DiscSetNote';
import { AiIdentitySuggestion } from '../review/AiIdentitySuggestion';
import { ConfirmDialog } from './ConfirmDialog';
import {
    bytes,
    isPhysical,
    NOTHING_MISSING_MESSAGE,
    nothingRippedYet,
    phaseOf,
    promptKind,
    promptLabel,
    rerippable,
    shortDate,
    type Phase,
    type PromptKind,
} from './discPhase';
import { DiscEpisodesDialog } from './DiscEpisodesDialog';
import { IdentityDialog } from './IdentityDialog';
import { TrackList } from './TrackList';
import { useDiscActions, type Outcome } from './useDiscActions';
import { useDiscEpisodes } from './useDiscEpisodes';

const PHASE_LABELS: Record<Phase, string> = {
    identifying: 'Identifying',
    'needs-name': 'Needs a name',
    held: 'Waiting for you to start the rip',
    review: 'Needs you',
    waiting: 'Waiting',
    'backing-up': 'Backing up',
    ripping: 'Ripping',
    matching: 'Matching',
    organizing: 'Adding to library',
    finished: 'In library',
    failed: 'Failed',
};

/** The open identity question on a disc that is still ripping, and its answer button. */
const QUESTION_TEXT: Record<PromptKind, string> = {
    name: 'Engram could not tell what this disc is. Give it a name so it can be added to the library.',
    season: 'Engram knows the show but not the season.',
    reidentify: 'More than one show or film has this name. Say which one it is.',
};
const ANSWER_LABELS: Record<PromptKind, string> = { name: 'Name it', season: 'Choose the season', reidentify: 'Choose the title' };

const ROLE_NAMES:Record<string, string> = { staging: 'staging', movies: 'the movie library', tv: 'the TV library' };
const OUTCOME_TONE = { good: 'text-good', warn: 'text-warn', bad: 'text-bad' };

function Note({ tone, children }: { tone: 'warn' | 'bad' | 'info'; children: ReactNode }) {
    const styles = {
        warn: 'border-warn/40 bg-warn/5 text-warn',
        bad: 'border-bad/40 bg-bad/5 text-bad',
        info: 'border-line bg-raised/50 text-muted',
    };
    return <p className={`rounded-md border px-3 py-1.5 text-sm break-words ${styles[tone]}`}>{children}</p>;
}

function counts(phase: Phase, titles: LiveTitle[] | undefined): string | null {
    if (!titles?.length) return null;
    const live = titles.filter((t) => t.state !== 'skipped');
    const n = live.length;
    if (!n) return null;
    const ripped = live.filter((t) => !['pending', 'ripping', 'failed'].includes(t.state ?? 'pending')).length;
    const matched = live.filter((t) => t.state === 'matched' || t.state === 'completed').length;
    const filed = live.filter((t) => t.state === 'completed').length;
    if (phase === 'ripping') return `Ripped ${ripped} of ${n} · matched ${matched} of ${n}`;
    if (phase === 'matching') return `Matched ${matched} of ${n}`;
    if (phase === 'organizing') return `Added ${filed} of ${n}`;
    return null;
}

/** What to do about a failed disc, in words. */
function nextStep(job: Job, titles: LiveTitle[] | undefined, recovery: Record<string, unknown> | undefined): string {
    const readProblem =
        titles?.some((t) => t.state === 'failed' || rerippable(t)) ||
        /read|disc|stall|makemkv|i\/o/i.test(job.error_message ?? '');
    const physical = isPhysical(job);
    if (recovery?.can_retry === true) {
        return physical && readProblem
            ? 'Try again from the files already ripped, or clean the disc and put it back in to rip it fresh.'
            : 'Try again from the files already ripped.';
    }
    const why = typeof recovery?.reason === 'string' && recovery.reason ? ` (${recovery.reason.replace(/\.$/, '')})` : '';
    if (physical) {
        return readProblem
            ? `Clean the disc and put it back in: Engram rips it again as a new disc${why ? `. It can't retry from the ripped files${why}` : ''}.`
            : `Put the disc back in to try again${why ? `. It can't retry from the ripped files${why}` : ''}.`;
    }
    return `Import the files again to try again${why ? `. It can't retry from the ripped files${why}` : ''}.`;
}

/** One disc: where it stands, what needs doing, and (expanded) every track. */
export function DiscCard({ job, summary }: { job: Job; summary?: DiscSummary }) {
    const holdReason = !!job.review_reason?.startsWith('Holding before the rip');
    const [expanded, setExpanded] = useState(holdReason);
    const finished = job.state === 'completed' || job.state === 'failed';
    const { data: titles } = useQuery({
        ...liveTitlesQuery(job.id),
        enabled: expanded || !finished || job.state === 'failed',
    });
    const { data: recovery } = useQuery({ ...recoveryQuery(job.id), enabled: job.state === 'failed' });
    const phase = phaseOf(job, titles);
    const { commands, confirmation, closeConfirmation, outcome, report, refresh, identity, closeIdentity, identitySaved } = useDiscActions(
        job,
        titles,
        recovery,
    );
    const prompt = promptKind(job);
    const tracksId = useId();
    const discEpisodes = useDiscEpisodes(job);
    useCommands([
        discEpisodes.command,
        commands.cancel,
        commands.eject,
        commands.start,
        commands.retry,
        commands.answer,
        commands.wrongTitle,
        { ...commands.force, enabled: commands.force.enabled && !!job.looks_stuck },
    ]);

    const label = phase === 'needs-name' && prompt ? `${promptLabel(prompt)}${job.state === 'ripping' ? ' (still ripping)' : ''}` : PHASE_LABELS[phase];
    const statusLine = counts(phase, titles);
    const failedTracks = titles?.filter((t) => t.state === 'failed').length ?? 0;
    const repeat = summary?.repeat;
    const space = summary?.space_warning;
    const trackCount = titles?.length ?? job.total_titles;

    return (
        <li
            id={`job-${job.id}`}
            className={`@container scroll-mt-20 rounded-lg bg-surface p-2.5 border sm:p-3 ${phase === 'failed' ? 'border-bad/50' : 'border-line'}`}
            data-phase={phase}
            aria-label={jobName(job)}
        >
            <div className="flex items-start gap-2 sm:gap-3">
                <Poster job={job} className="w-12 sm:w-14" />
                <div className="min-w-0 flex-1">
                    <p className="font-semibold break-words">{jobName(job)}</p>
                    <p className="mt-0.5 text-sm break-words text-muted">
                        {[job.volume_label, plural(trackCount, 'track'), !isPhysical(job) ? 'imported' : job.drive_id ? `drive ${job.drive_id}` : null]
                            .filter(Boolean)
                            .join(' · ')}
                    </p>
                    <div className="mt-1.5">
                        <JobStatus job={job} label={label} />
                    </div>
                    {statusLine && <p className="mt-1 text-xs text-muted tabular-nums">{statusLine}</p>}
                </div>
            </div>

            <div className="mt-2">
                <DiscNote jobId={job.id} note={job.note} />
            </div>

            {(job.state === 'ripping' || job.state === 'organizing') && (
                <div className="mt-2">
                    <RipGraph jobId={job.id} finished={false} compact />
                </div>
            )}

            <div className="mt-2 flex flex-col gap-2 empty:hidden">
                <DiscSetNote job={job} />
                {repeat && (
                    <Note tone="warn">
                        {repeat.tracks_in_library > 0
                            ? `Already added${shortDate(repeat.earlier_at) ? ` on ${shortDate(repeat.earlier_at)}` : ''} as ${repeat.earlier_name}: ${repeat.tracks_in_library} of ${repeat.total_tracks} tracks are in the library. `
                            : `Ripped before${shortDate(repeat.earlier_at) ? ` on ${shortDate(repeat.earlier_at)}` : ''} as ${repeat.earlier_name}, but none of it was added to the library. `}
                        <Link
                            to="/history/$jobId"
                            params={{ jobId: repeat.earlier_job_id }}
                            className="font-medium underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                        >
                            See the earlier rip
                        </Link>
                    </Note>
                )}
                {space && (
                    <Note tone="bad">
                        Not enough space: the rest of this disc needs {bytes(space.needed_bytes)}, but {ROLE_NAMES[space.role] ?? space.role} has {bytes(space.free_bytes)} free.
                    </Note>
                )}
                {phase === 'needs-name' && commands.answer.enabled && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border border-accent/50 bg-accent/5 px-3 py-2" data-testid="identity-question">
                        <p className="min-w-0 flex-1 basis-56 text-sm break-words">
                            {QUESTION_TEXT[prompt ?? 'name']} Engram keeps ripping while it waits.
                        </p>
                        <CommandButton command={commands.answer} look="primary">
                            {ANSWER_LABELS[prompt ?? 'name']}
                        </CommandButton>
                    </div>
                )}
                {phase === 'needs-name' && !commands.answer.enabled && (
                    <Note tone="info">
                        Engram needs to know what this disc is before it can go on.{' '}
                        <Link
                            to="/review/$jobId"
                            params={{ jobId: job.id }}
                            className="font-medium text-accent underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                        >
                            {prompt ? promptLabel(prompt) : 'Name it'}
                        </Link>
                    </Note>
                )}
                <AiIdentitySuggestion
                    job={job}
                    where="card"
                    onUsed={() => {
                        report({
                            tone: 'good',
                            text:
                                job.state === 'ripping'
                                    ? 'Saved. Engram is looking at the disc again; the rip carries on.'
                                    : 'Saved. Engram is looking at the disc again.',
                        });
                        refresh();
                    }}
                />
                {phase === 'finished' && job.review_reason === NOTHING_MISSING_MESSAGE && <Note tone="info">{NOTHING_MISSING_MESSAGE}</Note>}
                {phase === 'held' && <Note tone="info">Nothing ripped yet. Leave the disc in the drive, skip the tracks you don't want, then start the rip.</Note>}
                {phase === 'review' && job.review_reason && <p className="text-sm break-words text-muted">{job.review_reason}</p>}
                {phase === 'review' && titles && titles.length > 0 && isPhysical(job) && (
                    <Note tone="info">
                        {nothingRippedYet(job, titles)
                            ? 'Nothing ripped yet. Leave the disc in the drive: the rip starts once you confirm.'
                            : 'Already ripped. The disc is no longer read unless you re-rip a track.'}
                    </Note>
                )}
                {job.conflict_status && phase === 'matching' && (
                    <Note tone="info">{job.conflict_status} Engram is sorting it out itself; each pass reads more of the track, and can take a few minutes.</Note>
                )}
                {job.subtitle_status === 'failed' && !finished && (
                    <Note tone="warn">No subtitles found, so episodes can&apos;t be matched automatically. Choose them in review.</Note>
                )}
                {job.tmdb_degraded_reason && !finished && <Note tone="warn">{job.tmdb_degraded_reason}</Note>}
                {(job.backup_status === 'failed' || job.backup_status === 'skipped') && (
                    <Note tone="warn">
                        Backup {job.backup_status}: {job.backup_status_reason || 'the backup did not run; the disc was ripped directly'}
                    </Note>
                )}
                {phase === 'failed' && (
                    <Note tone="bad">
                        {failedTracks > 0 && `${plural(failedTracks, 'track')} did not rip. `}
                        {nextStep(job, titles, recovery)}
                    </Note>
                )}
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2">
                {phase === 'review' && (
                    <Link
                        to="/review/$jobId"
                        params={{ jobId: job.id }}
                        className="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-on-accent hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-surface focus-visible:outline-none"
                    >
                        Review
                    </Link>
                )}
                {phase === 'held' && (
                    <CommandButton command={commands.start} look="primary">
                        {commands.start.enabled || commands.start.busy ? (commands.start.busy ? 'Starting…' : 'Start the rip') : 'Nothing to rip: un-skip a track'}
                    </CommandButton>
                )}
                {discEpisodes.command.enabled && (
                    <CommandButton command={discEpisodes.command} look="quiet">
                        Episodes on disc: <span className="tabular-nums">{discEpisodes.value ?? 'not set'}</span>
                    </CommandButton>
                )}
                {commands.retry.enabled && (
                    <CommandButton command={commands.retry} look="quiet">
                        Try again
                    </CommandButton>
                )}
                {commands.wrongTitle.enabled && (
                    <CommandButton command={commands.wrongTitle} look="quiet">
                        Wrong title?
                    </CommandButton>
                )}
                {job.looks_stuck && commands.force.enabled && (
                    <CommandButton command={commands.force} look="quiet">
                        Force next step
                    </CommandButton>
                )}
                {commands.eject.enabled && (
                    <CommandButton command={commands.eject} look="plain">
                        Eject, keep finished tracks
                    </CommandButton>
                )}
                {commands.cancel.enabled && (
                    <CommandButton command={commands.cancel} look="danger">
                        Cancel
                    </CommandButton>
                )}
                {trackCount > 0 && (
                    <button
                        type="button"
                        aria-expanded={expanded}
                        aria-controls={tracksId}
                        onClick={() => setExpanded(!expanded)}
                        className="ml-auto rounded-md px-3 py-1.5 text-sm text-muted hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                        {expanded ? 'Hide tracks' : `Show ${plural(trackCount, 'track')}`}
                    </button>
                )}
            </div>

            <OutcomeLine outcome={outcome} />

            {expanded && (
                <div id={tracksId} className="mt-2">
                    {titles ? (
                        <TrackList job={job} titles={titles} report={report} refresh={refresh} />
                    ) : (
                        <p className="text-sm text-muted">Fetching the tracks…</p>
                    )}
                </div>
            )}

            <ConfirmDialog confirmation={confirmation} onClose={closeConfirmation} />
            <DiscEpisodesDialog
                job={job}
                open={discEpisodes.open}
                onOpenChange={discEpisodes.setOpen}
                onSaved={(text) => {
                    report({ tone: 'good', text });
                    refresh();
                }}
            />
            <IdentityDialog
                job={job}
                title={identity === 'wrong-title' ? 'Wrong title?' : prompt ? promptLabel(prompt) : 'What is this disc?'}
                open={identity !== null}
                onOpenChange={(open) => !open && closeIdentity()}
                onSaved={identitySaved}
            />
        </li>
    );
}

/** Always there, so a screen reader announces the outcome when it arrives. */
function OutcomeLine({ outcome }: { outcome: Outcome | null }) {
    return (
        <p role="status" className={outcome ? `mt-2 text-sm break-words ${OUTCOME_TONE[outcome.tone]}` : undefined}>
            {outcome?.text}
        </p>
    );
}
