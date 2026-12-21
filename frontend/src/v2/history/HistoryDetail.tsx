import { useMutation, useQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query';
import { Link, getRouteApi, useNavigate } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import {
    historyDetailQuery,
    isHistoryListKey,
    removeFromHistoryMutation,
    type HistoryDetail as Detail,
    type HistoryEdit,
    type HistoryTrack,
} from '../api/history';
import { artTargetQuery } from '../api/art';
import { errorText, jobsKey, rosterQuery } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import { DiscNote } from '../ui/DiscNote';
import { RipGraph } from '../ui/RipGraph';
import { useCommands } from '../commands/useCommands';
import { clock, plural } from '../format';
import { DiscRecord } from './DiscRecord';
import { useDiscNumbers } from '../api/discNumbering';
import type { DiscNumbers } from '../discNumbers';
import { IdentityEdit, TrackEdit } from './EditForms';
import { HistoryPoster } from './HistoryPoster';
import { JellyfinLink } from './JellyfinLink';
import { FOCUS } from './styles';
import { RemoveDialog } from './RemoveDialog';
import { StagingFolder } from './StagingFolder';
import {
    OUTCOME_LABELS,
    OUTCOME_TONES,
    episodeNames,
    historyTitle,
    identityLabel,
    kindLabel,
    pickLabel,
    size,
    sourceLabel,
    trackBecame,
    when,
    type EpisodeNames,
} from './describe';

const route = getRouteApi('/history/$jobId');

function Section({ title, children }: { title: string; children: ReactNode }) {
    return (
        <section aria-label={title} className="rounded-lg bg-surface p-3 border border-line">
            <h2 className="text-sm font-medium text-muted">{title}</h2>
            <div className="mt-2">{children}</div>
        </section>
    );
}

/** "Choose art" for the library item this disc added to; nothing when there is none. */
function ChooseArtLink({ jobId }: { jobId: number }) {
    const { data } = useQuery(artTargetQuery(jobId));
    if (!data) return null;
    return (
        <Link
            to="/library/art/$kind/$folder"
            params={{ kind: data.kind, folder: data.folder }}
            className={`rounded font-medium text-accent hover:underline ${FOCUS}`}
        >
            Choose art
        </Link>
    );
}

function Path({ children }: { children: string }) {
    return <span className="font-mono text-xs break-all">{children}</span>;
}

function confidenceAndSource(confidence: number | null | undefined, source: string | null | undefined): string {
    const parts = [];
    if (confidence != null && confidence > 0 && confidence < 1) parts.push(`${Math.round(confidence * 100)}% sure`);
    const from = sourceLabel(source);
    if (from && from !== 'you') parts.push(`from ${from}`);
    return parts.length ? ` (${parts.join(', ')})` : '';
}

/** "Engram chose X · You chose Y", saying "not recorded" where nothing was kept. */
function TrackChoice({
    track,
    contentType,
    names,
    discNumbers,
}: {
    track: HistoryTrack;
    contentType: string;
    names: EpisodeNames;
    discNumbers: DiscNumbers;
}) {
    const { engram, user } = track.choice;
    const label = (pick: NonNullable<typeof engram>) => pickLabel({ ...pick, confidence: null }, contentType, names, discNumbers);
    const engramText = engram ? `${label(engram)}${confidenceAndSource(engram.confidence, engram.source)}` : 'not recorded';
    let userText: string;
    if (!user) userText = 'no change recorded';
    else if (engram && label(engram) === label(user)) userText = 'kept it';
    else userText = label(user);
    return (
        <p className="text-sm break-words text-muted" data-choice>
            <span>Engram chose: </span>
            <span className={engram ? 'text-ink' : 'text-faint'}>{engramText}</span>
            <span> · You: </span>
            <span className={user ? 'text-ink' : 'text-faint'}>{userText}</span>
        </p>
    );
}

function TrackRow({
    track,
    detail,
    names,
    discNumbers,
    onChange,
}: {
    track: HistoryTrack;
    detail: Detail;
    names: EpisodeNames;
    /** What the show's discs call each episode, where that differs. */
    discNumbers: DiscNumbers;
    onChange: (() => void) | null;
}) {
    const facts = [clock(track.duration_seconds), size(track.file_size_bytes), track.video_resolution].filter(Boolean);
    const became = trackBecame(track, detail.content_type, names, discNumbers);
    const tone = track.outcome === 'filed' || track.outcome === 'extra' ? 'text-ink' : track.outcome === 'did_not_rip' ? 'text-bad' : 'text-muted';
    return (
        <li className="flex flex-col gap-1.5 py-2" data-track={track.title_id}>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <span className="font-medium">Track {track.title_index + 1}</span>
                <span className="text-sm text-muted tabular-nums">{facts.join(' · ')}</span>
                {onChange && (
                    <button
                        type="button"
                        onClick={onChange}
                        aria-label={`Change track ${track.title_index + 1}`}
                        className={`ml-auto rounded-md border border-line bg-surface px-3 py-1 text-sm font-medium text-ink hover:bg-raised ${FOCUS}`}
                    >
                        Change…
                    </button>
                )}
            </div>
            <p className={`text-sm break-words ${tone}`}>
                <span className="text-muted">Became: </span>
                {became}
            </p>
            {track.organized_to && (
                <p className="text-sm text-muted">
                    <span>In the library at </span>
                    <Path>{track.organized_to}</Path>
                </p>
            )}
            {track.file_missing && (
                <p className="text-sm break-words text-warn" data-missing>
                    This file is no longer there. It was renamed, moved or deleted after Engram added it.
                </p>
            )}
            <TrackChoice track={track} contentType={detail.content_type} names={names} discNumbers={discNumbers} />
            {(track.ripped_before ?? []).length > 0 && (
                <p className="text-xs text-faint">
                    Ripped before:{' '}
                    {(track.ripped_before ?? [])
                        .map((rip) => `${when(rip.created_at) || `disc ${rip.job_id}`}, ${rip.filed_as ? `added as ${rip.filed_as}` : rip.outcome.replace(/_/g, ' ')}`)
                        .join('; ')}
                </p>
            )}
        </li>
    );
}

function EditRow({ edit }: { edit: HistoryEdit }) {
    return (
        <li className="flex flex-col gap-1 py-2">
            <p className="text-sm break-words">
                <span className="font-medium">{edit.summary}</span>
                <span className="text-muted"> · {when(edit.created_at)}</span>
            </p>
            {edit.record_only && <p className="text-xs text-muted">Record only: no files were moved.</p>}
            {edit.moves.length > 0 && (
                <ol className="flex flex-col gap-1">
                    {edit.moves.map((move) => (
                        <li key={move.target} className="text-xs text-muted">
                            <Path>{move.source}</Path> → <Path>{move.target}</Path>
                        </li>
                    ))}
                </ol>
            )}
        </li>
    );
}

type Editing = { kind: 'identity' } | { kind: 'track'; titleId: number | null } | null;

/**
 * One disc's History: what was ripped, what each track became and where its
 * file went, what Engram chose and what you chose, earlier rips of the same
 * disc, and the edits since. A filed disc can be corrected from here.
 */
export function HistoryDetail() {
    const { jobId } = route.useParams();
    const { data: detail } = useSuspenseQuery(historyDetailQuery(jobId));
    const isTv = detail.content_type === 'tv';
    const { data: roster } = useQuery({ ...rosterQuery(jobId), enabled: isTv && detail.tmdb_id != null });
    const names = episodeNames(roster?.available ? roster.episodes : null);
    const discNumbers = useDiscNumbers(isTv ? detail.tmdb_id : null);
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const [confirming, setConfirming] = useState(false);
    const [editing, setEditing] = useState<Editing>(null);
    const remove = useMutation({
        ...removeFromHistoryMutation(),
        onSuccess: async () => {
            setConfirming(false);
            await queryClient.invalidateQueries({ predicate: (q) => isHistoryListKey(q.queryKey) });
            void queryClient.invalidateQueries({ queryKey: jobsKey() });
            await navigate({ to: '/history' });
        },
    });

    const title = historyTitle(detail);
    const filedTracks = detail.tracks.filter((t) => t.organized_to && (t.outcome === 'filed' || t.outcome === 'extra'));
    const commands = {
        remove: {
            id: 'history.remove',
            name: 'Remove from History',
            section: 'History',
            keywords: 'delete forget',
            perform: () => {
                remove.reset();
                setConfirming(true);
            },
        },
        identity: {
            id: 'history.change-identity',
            name: 'Change what this disc is',
            section: 'History',
            keywords: 'wrong movie show season identity rename re-identify',
            enabled: detail.editable,
            perform: () => setEditing({ kind: 'identity' }),
        },
        track: {
            id: 'history.change-track',
            name: 'Change a track',
            section: 'History',
            keywords: 'wrong episode extra edition reassign rename',
            enabled: detail.editable && filedTracks.length > 0,
            perform: () => setEditing({ kind: 'track', titleId: null }),
        },
    };
    useCommands([commands.identity, commands.track, commands.remove]);

    const identity = detail.identity;
    const outcome = detail.outcome;
    const editingTrack = editing?.kind === 'track' ? editing : null;

    return (
        <div className="flex flex-col gap-3">
            <Link to="/history" className={`self-start rounded-md text-sm text-muted hover:text-ink ${FOCUS}`}>
                ← History
            </Link>
            <header className="flex items-end gap-3">
                <HistoryPoster
                    jobId={detail.id}
                    title={title}
                    identified={detail.tmdb_id != null || !!detail.detected_title}
                    className="w-20 sm:w-24"
                />
                <div className="min-w-0 pb-1">
                    <h1 className="text-xl font-semibold text-balance break-words">
                        {title}
                        {!isTv && detail.tmdb_year ? <span className="font-normal text-muted"> ({detail.tmdb_year})</span> : null}
                    </h1>
                    <p className="mt-1 text-sm break-words text-muted">
                        {kindLabel(detail.content_type, detail.detected_season)} · {detail.volume_label} ·{' '}
                        {plural(detail.tracks.length, 'track')}
                    </p>
                    <p className="mt-1.5 flex flex-wrap items-center gap-2 text-sm text-muted">
                        <span className={`rounded-sm border px-1.5 py-0.5 text-xs font-medium ${OUTCOME_TONES[outcome] ?? ''}`}>
                            {OUTCOME_LABELS[outcome] ?? outcome}
                        </span>
                        {when(detail.completed_at ?? detail.created_at)}
                        <JellyfinLink jobId={detail.id} inLibrary={outcome === 'filed' && detail.tmdb_id != null} />
                        {outcome === 'filed' && <ChooseArtLink jobId={detail.id} />}
                    </p>
                </div>
            </header>

            <DiscNote jobId={detail.id} note={detail.note} />

            {detail.error_message && (
                <p role="note" className="rounded-md bg-bad/10 px-3 py-2 text-sm break-words text-bad">
                    {detail.error_message}
                </p>
            )}
            {detail.state === 'failed' && <StagingFolder jobId={detail.id} />}

            {detail.earlier_rips.length > 0 && (
                <section aria-label="You already have this" className="rounded-lg bg-warn/10 p-3 text-sm border border-warn/40">
                    <h2 className="font-medium text-warn">You already have this</h2>
                    <ul className="mt-1.5 flex flex-col gap-1">
                        {detail.earlier_rips.map((rip) => (
                            <li key={rip.job_id} className="break-words">
                                <Link
                                    to="/history/$jobId"
                                    params={{ jobId: rip.job_id }}
                                    className={`rounded text-ink underline underline-offset-2 ${FOCUS}`}
                                >
                                    {when(rip.created_at) || `Disc ${rip.job_id}`}
                                </Link>
                                <span className="text-muted">
                                    {' '}
                                    · {OUTCOME_LABELS[rip.outcome] ?? rip.outcome} · {rip.filed_tracks} of {plural(rip.matching_tracks, 'matching track')} added
                                </span>
                            </li>
                        ))}
                    </ul>
                </section>
            )}

            <Section title="What it is">
                <p className="text-sm break-words">
                    <span className="text-muted">Engram chose: </span>
                    {identity.engram ? (
                        <>
                            {identityLabel(identity.engram)}
                            <span className="text-muted">{confidenceAndSource(identity.engram.confidence, identity.engram.source)}</span>
                        </>
                    ) : (
                        <span className="text-faint">not recorded</span>
                    )}
                </p>
                <p className="mt-1 text-sm break-words">
                    <span className="text-muted">You chose: </span>
                    {identity.user ? identityLabel(identity.user) : <span className="text-faint">no change recorded</span>}
                </p>
                {detail.editable && (
                    <div className="mt-2">
                        <CommandButton command={commands.identity} />
                    </div>
                )}
            </Section>

            <Section title={`Tracks (${detail.tracks.length})`}>
                {detail.tracks.length === 0 ? (
                    <p className="text-sm text-muted">No tracks were recorded (the scan may have failed first).</p>
                ) : (
                    <ul className="divide-y divide-line">
                        {detail.tracks.map((track) => (
                            <TrackRow
                                key={track.title_id}
                                track={track}
                                detail={detail}
                                names={names}
                                discNumbers={discNumbers}
                                onChange={
                                    detail.editable && filedTracks.includes(track)
                                        ? () => setEditing({ kind: 'track', titleId: track.title_id })
                                        : null
                                }
                            />
                        ))}
                    </ul>
                )}
            </Section>

            <Section title="Rip speeds">
                <RipGraph jobId={detail.id} finished />
            </Section>

            <DiscRecord jobId={detail.id} />

            {detail.edits.length > 0 && (
                <Section title="Changed since it was added">
                    <ul className="divide-y divide-line">
                        {detail.edits.map((edit) => (
                            <EditRow key={edit.id} edit={edit} />
                        ))}
                    </ul>
                </Section>
            )}

            <div className="flex justify-end pb-8">
                <CommandButton command={commands.remove} look="danger" />
            </div>

            <RemoveDialog
                open={confirming}
                onOpenChange={setConfirming}
                what={title}
                busy={remove.isPending}
                error={remove.error ? errorText(remove.error) : null}
                onConfirm={() => remove.mutate({ path: { job_id: jobId } })}
            />
            {editing?.kind === 'identity' && (
                <IdentityEdit detail={detail} open onOpenChange={(open) => !open && setEditing(null)} />
            )}
            {editingTrack && (
                <TrackEdit
                    key={editingTrack.titleId ?? 'any'}
                    detail={detail}
                    open
                    onOpenChange={(open) => !open && setEditing(null)}
                    initialTitleId={editingTrack.titleId}
                />
            )}
        </div>
    );
}
