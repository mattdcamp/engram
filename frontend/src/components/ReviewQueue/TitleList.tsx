import { useEffect, useRef, type CSSProperties } from 'react';
import { IcoRetry } from '../../app/components/icons';
import { SvBadge, sv } from '../../app/components/synapse';
import type { DiscTitle } from '../../types';
import { displayEpisodeCode, episodeParts, selectionCollides } from './coverage';
import {
    confidenceColor,
    formatDuration,
    formatSize,
    parseMatchDetails,
    titleDisplayName,
} from './utils';
import { ActivityLabel } from './ActivityLabel';

const truncate: CSSProperties = {
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
};

/** What the user has currently chosen for a title (selection beats raw match). */
function assignmentLabel(
    selection: string | undefined,
    episodeName: (code: string) => string,
    unripped: boolean,
): { text: string; color: string } {
    // A skipped track was never ripped. Nothing waits on it (the server leaves
    // it out when it counts what is unresolved), so it must not ask for review.
    if (!selection && unripped) return { text: 'skipped, not ripped', color: sv.inkFaint };
    if (!selection) return { text: 'needs review', color: sv.yellow };
    if (selection === 'extra') return { text: 'extra', color: sv.cyan };
    if (selection === 'skip') return { text: 'discarded', color: sv.inkFaint };
    // A combined track names its first episode and counts the rest — three full
    // episode titles would push the real information off the end of the row.
    const parts = episodeParts(selection);
    if (parts.length > 1) {
        const shown = displayEpisodeCode(selection);
        const first = episodeName(parts[0]);
        const rest = `+${parts.length - 1}`;
        return { text: first ? `${shown} · ${first} ${rest}` : shown, color: sv.cyan };
    }
    const name = episodeName(selection);
    return { text: name ? `${selection} · ${name}` : selection, color: sv.cyan };
}

/**
 * Compact, scannable list of the disc's titles. Selecting a row opens it in the
 * inspector. Each row shows the current assignment, confidence, and any
 * needs-review / conflict flags so the whole disc reads at a glance.
 */
export function TitleList({
    titles,
    selectedTitleId,
    selections,
    collisions,
    episodeName,
    onSelect,
    selectedIds,
    onToggleSelect,
    detailSlot,
}: {
    titles: DiscTitle[];
    selectedTitleId: number | null;
    selections: Record<number, string>;
    collisions: Set<string>;
    episodeName: (code: string) => string;
    onSelect: (titleId: number) => void;
    /** Ids checked for bulk actions (independent of which row is inspected). */
    selectedIds: Set<number>;
    /** Toggle a row's bulk-selection. `shiftKey` extends a contiguous range. */
    onToggleSelect: (titleId: number, shiftKey: boolean) => void;
    /**
     * Phone layout only. When given, an empty element is rendered under the
     * selected row and handed to this callback, so the page can show that
     * title's inspector there instead of in a column beside the list.
     */
    detailSlot?: (element: HTMLDivElement | null) => void;
}) {
    // Phone layout. Opening another title closes the inspector under the
    // previous one, which can slide the row just tapped off the screen, so bring
    // it to the top with its inspector under it. Only for a row the user picked:
    // the page choosing a title itself (on load, after a save) must not move the
    // screen. Waits a frame because the inspector arrives in the slot one render
    // after the row is selected, and the page is too short to scroll until then.
    const tappedRow = useRef<number | null>(null);
    useEffect(() => {
        if (!detailSlot || selectedTitleId === null || tappedRow.current !== selectedTitleId) return;
        tappedRow.current = null;
        const frame = requestAnimationFrame(() => {
            document
                .querySelector<HTMLElement>(`[data-title-row="${selectedTitleId}"]`)
                ?.scrollIntoView?.({ block: 'start' });
        });
        return () => cancelAnimationFrame(frame);
    }, [detailSlot, selectedTitleId]);

    return (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {titles.map((title) => {
                const selection = selections[title.id];
                const unripped = title.state === 'skipped';
                const assignment = assignmentLabel(selection, episodeName, unripped);
                const inConflict = selectionCollides(selection, collisions);
                const isActive = title.id === selectedTitleId;
                const needsReview = !selection && !unripped;
                // Live, per-title in-flight signal driven by the WebSocket title
                // state (persists for the real match duration — unlike the parent's
                // ephemeral isRematching, which clears the instant the POST returns).
                const isMatching = title.state === 'matching';
                const detailsError = parseMatchDetails(title).error;
                const fileExists = detailsError === 'file_exists';
                // Flag a failed file move in the compact list too, so the user
                // does not have to click into every track to find it (#563).
                const organizeFailed = detailsError === 'organize_failed';
                const accent = inConflict ? sv.red : needsReview ? sv.yellow : sv.line;
                const checked = selectedIds.has(title.id);

                return (
                    <div
                        key={title.id}
                        style={{
                            display: 'flex',
                            alignItems: 'stretch',
                            gap: 8,
                            // Lets the inspector slot (phone layout) take a row of its own.
                            flexWrap: detailSlot && isActive ? 'wrap' : undefined,
                            background: checked ? 'rgba(94,234,212,0.05)' : undefined,
                        }}
                    >
                        {/* Bulk-select checkbox — a sibling of the row button so
                            checking never opens the inspector. */}
                        <label
                            className="sv-title-check"
                            style={{
                                display: 'flex',
                                alignItems: 'center',
                                paddingLeft: 4,
                                paddingRight: 2,
                                cursor: 'pointer',
                            }}
                            title="Select for bulk actions"
                        >
                            <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => {}}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    onToggleSelect(title.id, e.shiftKey);
                                }}
                                style={{ width: 15, height: 15, accentColor: sv.cyan, cursor: 'pointer' }}
                                aria-label={`Select title ${title.title_index} for bulk actions`}
                            />
                        </label>
                    <button
                        type="button"
                        onClick={() => {
                            if (!isActive) tappedRow.current = title.id;
                            onSelect(title.id);
                        }}
                        aria-pressed={isActive}
                        aria-current={isActive ? 'true' : undefined}
                        data-title-row={title.id}
                        className="sv-title-row"
                        style={{
                            position: 'relative',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 12,
                            flex: 1,
                            minWidth: 0,
                            textAlign: 'left',
                            padding: '12px 14px',
                            background: isActive ? 'rgba(94,234,212,0.06)' : sv.bg1,
                            border: `1px solid ${accent}${accent === sv.line ? '' : '66'}`,
                            color: sv.ink,
                            cursor: 'pointer',
                            opacity: unripped && !selection ? 0.55 : undefined,
                            boxShadow: isActive ? `0 0 0 1px ${sv.cyan}, 0 0 18px ${sv.cyan}28` : undefined,
                            transition: 'border-color 120ms, box-shadow 120ms, background 120ms',
                        }}
                    >
                        <SvBadge size="sm" tone={sv.inkDim} dot={false}>
                            #{title.title_index}
                        </SvBadge>
                        <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ ...truncate, fontFamily: sv.mono, fontSize: 12.5, color: sv.cyanHi }}>
                                {titleDisplayName(title)}
                            </div>
                            <div style={{ fontFamily: sv.mono, fontSize: 10, color: sv.inkDim, marginTop: 3, letterSpacing: '0.06em' }}>
                                {formatDuration(title.duration_seconds)} · {formatSize(title.file_size_bytes)}
                            </div>
                        </div>
                        <div className="sv-title-row-assignment" style={{ ...truncate, maxWidth: 200, textAlign: 'right', fontFamily: sv.mono, fontSize: 11, color: assignment.color }}>
                            {assignment.text}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                            {inConflict && (
                                <SvBadge size="sm" state="error" dot>
                                    conflict
                                </SvBadge>
                            )}
                            {fileExists && (
                                <SvBadge size="sm" state="warn" dot>
                                    file exists
                                </SvBadge>
                            )}
                            {organizeFailed && (
                                <SvBadge size="sm" state="warn" dot>
                                    save failed
                                </SvBadge>
                            )}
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
                                    style={{
                                        fontFamily: sv.display,
                                        fontSize: 14,
                                        fontWeight: 600,
                                        minWidth: 44,
                                        textAlign: 'right',
                                        color: title.match_confidence > 0 ? confidenceColor(title.match_confidence) : sv.inkFaint,
                                    }}
                                >
                                    {title.match_confidence > 0 ? `${Math.round(title.match_confidence * 100)}%` : '—'}
                                </span>
                            )}
                        </div>
                    </button>
                    {detailSlot && isActive && (
                        <div
                            ref={detailSlot}
                            data-testid="title-detail-slot"
                            style={{ flexBasis: '100%', minWidth: 0, marginTop: 4 }}
                        />
                    )}
                    </div>
                );
            })}
        </div>
    );
}
