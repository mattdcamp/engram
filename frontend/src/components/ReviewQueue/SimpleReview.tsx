import { useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { IcoRetry } from '../../app/components/icons';
import { SvBadge, SvLabel, sv } from '../../app/components/synapse';
import type { DiscTitle } from '../../types';
import { episodeParts } from './coverage';
import { DamagedTrackNotice } from './DamagedTrackNotice';
import { getRerippableStateFromTitle } from './rerip';
import {
    CHOICE_DISCARD,
    CHOICE_EXTRA,
    choiceValue,
    episodeChoices,
    failureReason,
    groupReviewTitles,
    rowStatus,
    seasonEpisodeNote,
    seasonEpisodeRows,
    seasonSummary,
    type RowStatus,
    type SeasonEpisodeStatus,
} from './simpleReviewLogic';
import type { RosterEpisode } from './types';
import { confidenceColor, formatDuration, formatSize, titleDisplayName, type TitleAction } from './utils';
import { ActivityLabel } from './ActivityLabel';

const truncate: CSSProperties = {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
};

const STATUS: Record<RowStatus, { color: string; mark: string; label: string }> = {
    todo: { color: sv.yellow, mark: 'Choose', label: 'Needs a choice' },
    conflict: { color: sv.red, mark: 'Conflict', label: 'Conflict' },
    done: { color: sv.green, mark: '✓', label: 'Chosen' },
};

/** A track with no choice yet because its rip stopped part-way. */
const RIP_FAILED_TONE = { color: sv.magenta, mark: 'Did not rip', label: 'Did not rip' };

/** A line that opens a group of tracks nothing has to be decided for. */
function OtherTracks({ label, testid, children }: { label: string; testid: string; children: ReactNode }) {
    const [open, setOpen] = useState(false);
    return (
        <div data-testid={testid}>
            <button
                type="button"
                className="sv-simple-more"
                aria-expanded={open}
                onClick={() => setOpen((was) => !was)}
            >
                <span>{label}</span>
                <span style={{ color: sv.cyan }}>{open ? 'Hide' : 'Show'}</span>
            </button>
            {open && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>{children}</div>}
        </div>
    );
}

/** A track with nothing to decide: dimmed, no controls, and a badge that says why. */
function SettledRow({ title, badge, struck }: { title: DiscTitle; badge: string; struck?: boolean }) {
    return (
        <div
            data-testid="simple-settled-row"
            style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '10px 14px',
                border: `1px dashed ${sv.line}`,
                opacity: 0.6,
                fontFamily: sv.mono,
                fontSize: 12,
                color: sv.inkDim,
            }}
        >
            <SvBadge size="sm" tone={sv.inkFaint} dot={false}>
                #{title.title_index}
            </SvBadge>
            <span style={{ ...truncate, flex: 1, minWidth: 0, textDecoration: struck ? 'line-through' : undefined }}>
                {titleDisplayName(title)}
            </span>
            <span style={{ flexShrink: 0 }}>{formatDuration(title.duration_seconds)}</span>
            <SvBadge size="sm" tone={sv.inkFaint} dot={false}>
                {badge}
            </SvBadge>
        </div>
    );
}

/** A track that failed by itself. Nothing to choose, but it must not go unnoticed. */
function FailedRow({ title }: { title: DiscTitle }) {
    // The server's reason may or may not end its own sentence.
    const reason = (failureReason(title.match_details) ?? 'This track failed').replace(/[.!?\s]+$/, '');
    return (
        <div
            data-testid="simple-failed-row"
            style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: '12px 14px',
                background: sv.bg1,
                border: `1px solid ${sv.red}88`,
                fontFamily: sv.mono,
            }}
        >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: sv.ink }}>
                <SvBadge size="sm" tone={sv.inkDim} dot={false}>
                    #{title.title_index}
                </SvBadge>
                <span style={{ ...truncate, flex: 1, minWidth: 0 }}>{titleDisplayName(title)}</span>
                <span style={{ flexShrink: 0, fontSize: 11, color: sv.inkDim }}>
                    {formatDuration(title.duration_seconds)}
                </span>
                <span
                    style={{
                        flexShrink: 0,
                        fontSize: 10,
                        fontWeight: 700,
                        letterSpacing: '0.16em',
                        textTransform: 'uppercase',
                        color: sv.red,
                    }}
                >
                    Failed
                </span>
            </div>
            <div style={{ fontSize: 11, lineHeight: 1.5, color: sv.inkDim }}>
                {reason}. Nothing was saved for it, so it will be missing. Rip the disc again to get it.
            </div>
        </div>
    );
}

const EPISODE_TONE: Record<SeasonEpisodeStatus, string> = {
    conflict: sv.red,
    again: sv.yellow,
    here: sv.green,
    filed: sv.inkDim,
    open: sv.inkFaint,
};

/**
 * The whole season, one line per episode: which track of this disc has it,
 * whether it is in the library already (and from which disc), or that nothing
 * has claimed it yet. It follows the choices as they are made.
 */
function SeasonEpisodes({
    season,
    episodes,
    titles,
    selections,
}: {
    season: number;
    episodes: RosterEpisode[];
    titles: DiscTitle[];
    selections: Record<number, string>;
}) {
    const [open, setOpen] = useState(true);
    const rows = seasonEpisodeRows(episodes, titles, selections);
    const summary = seasonSummary(rows);
    const counts = [
        `${summary.filed} in library`,
        `${summary.here} on this disc`,
        `${summary.open} unclaimed`,
    ].join(' · ');

    return (
        <div data-testid="simple-season">
            <button
                type="button"
                className="sv-simple-more"
                aria-expanded={open}
                onClick={() => setOpen((was) => !was)}
            >
                <span data-testid="simple-season-summary">
                    Season {season} episodes [{summary.total}] &#8212; {counts}
                </span>
                <span style={{ color: sv.cyan }}>{open ? 'Hide' : 'Show'}</span>
            </button>
            {open && (
                <div role="list" style={{ display: 'flex', flexDirection: 'column', marginTop: 6 }}>
                    {rows.map((row) => {
                        const tone = EPISODE_TONE[row.status];
                        return (
                            <div
                                key={row.code}
                                role="listitem"
                                data-testid="simple-season-row"
                                data-status={row.status}
                                style={{
                                    display: 'flex',
                                    flexWrap: 'wrap',
                                    alignItems: 'baseline',
                                    columnGap: 10,
                                    rowGap: 2,
                                    padding: '7px 12px',
                                    borderLeft: `2px solid ${tone}`,
                                    borderBottom: `1px solid ${sv.line}`,
                                    fontFamily: sv.mono,
                                    fontSize: 12,
                                }}
                            >
                                <span style={{ flexShrink: 0, color: sv.ink }}>{row.code}</span>
                                <span
                                    style={{
                                        ...truncate,
                                        flex: '1 1 110px',
                                        minWidth: 0,
                                        color: row.status === 'open' ? sv.inkFaint : sv.inkDim,
                                    }}
                                >
                                    {row.name}
                                </span>
                                <span style={{ marginLeft: 'auto', fontSize: 11, color: tone, textAlign: 'right' }}>
                                    {seasonEpisodeNote(row)}
                                </span>
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

/**
 * The simple episode review: one list of the tracks that were ripped. Each row
 * has one picker (an episode, Extra or Discard) and the page's one button
 * proceeds once every row has a choice. Tracks that were never ripped are kept
 * out of the list, behind a line that says how many there are.
 *
 * A track whose rip stopped part-way has no file to give an episode to. It is
 * still listed, because the disc cannot be filed until it is dealt with: its
 * row says what happened and offers to rip it again or leave it out. A track
 * that failed outright waits on nothing and is shown under the list.
 *
 * Under the tracks is the whole season, episode by episode, with what this
 * disc and the discs before it have claimed: see `SeasonEpisodes`.
 *
 * The full inspector for a track (candidates, AI match, re-match, playback) is
 * still there: the track's name line opens it under the row, in the element
 * handed to `detailSlot`.
 */
export function SimpleReview({
    jobId,
    titles,
    selections,
    collisions,
    holders,
    titleIndexById,
    episodes,
    season,
    disabled,
    openDetailsId,
    onToggleDetails,
    detailSlot,
    onAssign,
    onAction,
    footer,
}: {
    jobId: number;
    titles: DiscTitle[];
    selections: Record<number, string>;
    collisions: Set<string>;
    /** Episode code → ids of the titles claiming it. */
    holders: Map<string, number[]>;
    titleIndexById: Record<number, number>;
    episodes: RosterEpisode[];
    /** Season for numbered slots when there is no roster. */
    season: number;
    /** A save is in flight: choices are frozen until it settles. */
    disabled: boolean;
    /** The title whose inspector is open, if any. */
    openDetailsId: number | null;
    onToggleDetails: (titleId: number) => void;
    /** Receives the element under the open row, for the page to put the inspector in. */
    detailSlot: (element: HTMLDivElement | null) => void;
    onAssign: (titleId: number, code: string) => void;
    onAction: (titleId: number, action: TitleAction) => void;
    /** Secondary actions, shown under the lists. */
    footer?: ReactNode;
}) {
    const { decide, notRipped, failed, processed } = groupReviewTitles(titles);
    const ripFailedCount = decide.filter(
        (title) => getRerippableStateFromTitle(title.match_details).isRerippable,
    ).length;

    const choose = (titleId: number, value: string) => {
        if (value === '') onAction(titleId, 'skip');
        else if (value === CHOICE_EXTRA) onAction(titleId, 'extra');
        else if (value === CHOICE_DISCARD) onAction(titleId, 'discard');
        else onAssign(titleId, value);
    };

    return (
        <div className="sv-simple-review" data-testid="simple-review">
            <SvLabel>
                Ripped tracks [{decide.length}] &#8212; each needs a choice
                {ripFailedCount > 0 && (
                    <span data-testid="simple-rip-failed-count" style={{ color: sv.magenta }}>
                        {' '}
                        &#183; {ripFailedCount} did not rip
                    </span>
                )}
            </SvLabel>

            {decide.length === 0 && (
                <div
                    style={{
                        padding: 20,
                        border: `1px solid ${sv.line}`,
                        background: sv.bg1,
                        fontFamily: sv.mono,
                        fontSize: 12,
                        color: sv.inkDim,
                        textAlign: 'center',
                    }}
                >
                    No ripped track is waiting for a choice.
                </div>
            )}

            {decide.map((title) => {
                const selection = selections[title.id];
                const status = rowStatus(selection, collisions);
                // The rip of this track stopped part-way: there is no file, so
                // an episode cannot be chosen for it.
                const rerip = getRerippableStateFromTitle(title.match_details);
                const ripFailed = rerip.isRerippable;
                const tone = ripFailed && status === 'todo' ? RIP_FAILED_TONE : STATUS[status];
                const open = openDetailsId === title.id;
                const isMatching = title.state === 'matching';
                const takenBy = (code: string) =>
                    (holders.get(code) ?? [])
                        .filter((id) => id !== title.id)
                        .map((id) => titleIndexById[id] ?? id);
                const sharedWith = selection
                    ? [...new Set(episodeParts(selection).flatMap(takenBy))]
                    : [];
                const choices = episodeChoices({ episodes, season, selection, takenBy });

                return (
                    <div
                        key={title.id}
                        className="sv-simple-row"
                        data-testid="simple-row"
                        data-simple-row={title.id}
                        data-status={status}
                        data-rip-failed={ripFailed || undefined}
                        style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 10,
                            padding: '12px 14px',
                            background: sv.bg1,
                            border: `1px solid ${status === 'done' ? sv.line : `${tone.color}88`}`,
                        }}
                    >
                        {/* The name line opens the track's details. */}
                        <button
                            type="button"
                            className="sv-simple-rowhead"
                            aria-expanded={open}
                            aria-label={`Details for title ${title.title_index}`}
                            title="Candidates, playback, AI match and re-match for this track"
                            onClick={() => onToggleDetails(title.id)}
                        >
                            <SvBadge size="sm" tone={sv.inkDim} dot={false}>
                                #{title.title_index}
                            </SvBadge>
                            <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ ...truncate, fontFamily: sv.mono, fontSize: 13, color: sv.cyanHi }}>
                                    {titleDisplayName(title)}
                                </div>
                                <div
                                    style={{
                                        fontFamily: sv.mono,
                                        fontSize: 11,
                                        color: sv.inkDim,
                                        marginTop: 3,
                                        letterSpacing: '0.04em',
                                    }}
                                >
                                    {formatDuration(title.duration_seconds)} · {formatSize(title.file_size_bytes)}
                                    {title.matched_episode && title.match_confidence > 0 && (
                                        <>
                                            {' · matched '}
                                            <span style={{ color: confidenceColor(title.match_confidence) }}>
                                                {Math.round(title.match_confidence * 100)}%
                                            </span>
                                        </>
                                    )}
                                </div>
                            </div>
                            {title.activity ? (
                                // Whole-file transcription or the AI request: say which, and how far.
                                <SvBadge size="sm" tone={sv.cyan}>
                                    <IcoRetry size={10} className="animate-spin" /> <ActivityLabel activity={title.activity} />
                                </SvBadge>
                            ) : isMatching ? (
                                <SvBadge size="sm" tone={sv.cyan}>
                                    <IcoRetry size={10} className="animate-spin" /> matching…
                                </SvBadge>
                            ) : (
                                <span
                                    data-testid="simple-row-status"
                                    title={tone.label}
                                    style={{
                                        flexShrink: 0,
                                        fontFamily: sv.mono,
                                        fontSize: status === 'done' ? 14 : 10,
                                        fontWeight: 700,
                                        letterSpacing: status === 'done' ? 0 : '0.16em',
                                        textTransform: 'uppercase',
                                        color: tone.color,
                                    }}
                                >
                                    {tone.mark}
                                </span>
                            )}
                            <ChevronDown
                                size={16}
                                aria-hidden
                                style={{
                                    flexShrink: 0,
                                    color: open ? sv.cyan : sv.inkDim,
                                    transform: open ? 'rotate(180deg)' : undefined,
                                    transition: 'transform 120ms',
                                }}
                            />
                        </button>

                        {ripFailed && (
                            <div data-testid="simple-rip-failed">
                                <DamagedTrackNotice jobId={jobId} titleId={title.id} state={rerip} />
                                <div style={{ fontFamily: sv.mono, fontSize: 11, lineHeight: 1.5, color: sv.inkDim }}>
                                    Nothing was saved for this track. Clean the disc and put it back in to rip
                                    it again, or leave it out below.
                                </div>
                            </div>
                        )}

                        <select
                            className="sv-simple-choice"
                            data-empty={status === 'todo'}
                            value={choiceValue(selection)}
                            onChange={(e) => choose(title.id, e.target.value)}
                            disabled={disabled}
                            aria-label={`Choice for title ${title.title_index}`}
                            aria-invalid={status === 'conflict'}
                        >
                            <option value="">Choose…</option>
                            {ripFailed ? (
                                <option value={CHOICE_DISCARD}>Leave this track out (it will be missing)</option>
                            ) : (
                                <>
                                    <optgroup label="Episode">
                                        {choices.map((choice) => (
                                            <option key={choice.value} value={choice.value}>
                                                {choice.label}
                                            </option>
                                        ))}
                                    </optgroup>
                                    <optgroup label="Not an episode">
                                        <option value={CHOICE_EXTRA}>Extra (keep as bonus content)</option>
                                        <option value={CHOICE_DISCARD}>Discard (delete this rip)</option>
                                    </optgroup>
                                </>
                            )}
                        </select>

                        {status === 'conflict' && (
                            <div role="alert" style={{ fontFamily: sv.mono, fontSize: 11, lineHeight: 1.4, color: sv.red }}>
                                Also chosen for #{sharedWith.join(', #')}. Two tracks cannot be the same episode.
                            </div>
                        )}

                        {open && <div ref={detailSlot} data-testid="title-detail-slot" style={{ minWidth: 0 }} />}
                    </div>
                );
            })}

            {failed.length > 0 && (
                <div
                    data-testid="simple-failed"
                    role="status"
                    style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
                >
                    <SvLabel>
                        <span style={{ color: sv.red }}>
                            Failed [{failed.length}] &#8212; not saved
                        </span>
                    </SvLabel>
                    {failed.map((title) => (
                        <FailedRow key={title.id} title={title} />
                    ))}
                </div>
            )}

            {episodes.length > 0 && (
                <SeasonEpisodes season={season} episodes={episodes} titles={titles} selections={selections} />
            )}

            {processed.length > 0 && (
                <OtherTracks
                    testid="simple-processed"
                    label={`${processed.length} ${processed.length === 1 ? 'track' : 'tracks'} already handled`}
                >
                    {processed.map((title) => (
                        <SettledRow
                            key={title.id}
                            title={title}
                            badge={title.state === 'completed' ? title.matched_episode || 'Filed' : 'Discarded'}
                        />
                    ))}
                </OtherTracks>
            )}

            {notRipped.length > 0 && (
                <OtherTracks
                    testid="simple-not-ripped"
                    label={`${notRipped.length} ${notRipped.length === 1 ? 'track was' : 'tracks were'} not ripped`}
                >
                    {notRipped.map((title) => (
                        <SettledRow key={title.id} title={title} badge="Not ripped" struck />
                    ))}
                </OtherTracks>
            )}

            {footer && <div className="sv-simple-footer">{footer}</div>}
        </div>
    );
}
