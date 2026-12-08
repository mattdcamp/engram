import { useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { IcoRetry } from '../../app/components/icons';
import { SvBadge, SvLabel, sv } from '../../app/components/synapse';
import type { DiscTitle } from '../../types';
import { episodeParts } from './coverage';
import {
    CHOICE_DISCARD,
    CHOICE_EXTRA,
    choiceValue,
    episodeChoices,
    groupReviewTitles,
    rowStatus,
    type RowStatus,
} from './simpleReviewLogic';
import type { RosterEpisode } from './types';
import { confidenceColor, formatDuration, formatSize, titleDisplayName, type TitleAction } from './utils';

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

/**
 * The simple episode review: one list of the tracks that were ripped. Each row
 * has one picker (an episode, Extra or Discard) and the page's one button
 * proceeds once every row has a choice. Tracks that were never ripped are kept
 * out of the list, behind a line that says how many there are.
 *
 * The full inspector for a track (candidates, AI match, re-match, playback) is
 * still there: the track's name line opens it under the row, in the element
 * handed to `detailSlot`.
 */
export function SimpleReview({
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
    const { decide, notRipped, processed } = groupReviewTitles(titles);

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
                const tone = STATUS[status];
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
                            {isMatching ? (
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

            {processed.length > 0 && (
                <OtherTracks
                    testid="simple-processed"
                    label={`${processed.length} ${processed.length === 1 ? 'track' : 'tracks'} already handled`}
                >
                    {processed.map((title) => (
                        <SettledRow
                            key={title.id}
                            title={title}
                            badge={title.state === 'completed' ? title.matched_episode || 'Filed' : 'Failed'}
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
