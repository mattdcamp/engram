import { useState, type ReactNode } from 'react';
import type { Comparison, Destination, ReviewTrack } from '../api/queries';
import { CommandButton } from '../commands/CommandButton';
import type { Command } from '../commands/types';
import { clock } from '../format';
import { ReviewTrackFacts } from '../ui/TrackFacts';
import { TrackPreview } from '../ui/TrackPreview';
import type { Code } from './decisions';
import type { AlsoCovers } from './alsoCovers';
import { AlsoCoversSelect } from './AlsoCoversSelect';
import { EpisodePicker } from './EpisodePicker';
import { LibraryCompare } from './LibraryCompare';
import { SourceBadges } from './SourceBadges';
import type { EpisodeOption } from './episodeOptions';

const ACTION_LABELS: Record<ReviewTrack['suggested_action'], string> = {
    feature: 'Add as the movie',
    keep: 'Keep',
    assign: 'Needs an episode',
    extra: 'Extra',
    discard: 'Discard',
    wait: 'Working',
    resolve: 'Already in the library',
    rerip: 'Rip failed',
    none: '',
};

const ACTION_TONES: Partial<Record<ReviewTrack['suggested_action'], string>> = {
    feature: 'border-accent/50 text-accent',
    keep: 'border-good/40 text-good',
    assign: 'border-warn/40 text-warn',
    resolve: 'border-warn/40 text-warn',
    rerip: 'border-bad/40 text-bad',
    wait: 'border-line text-muted',
};

/** How a track can be decided on this page. */
export type TrackControl =
    | { kind: 'none' }
    | { kind: 'movie'; chosen: boolean; onChoose: () => void }
    | {
          kind: 'episode';
          code: Code | null;
          options: EpisodeOption[];
          conflict: boolean;
          onChange: (code: Code) => void;
          /** "+ Also covers", for a track set to an episode: the last episode it runs through. */
          alsoCovers?: AlsoCovers | null;
      };

function Pill({ action }: { action: ReviewTrack['suggested_action'] }) {
    const label = ACTION_LABELS[action];
    if (!label) return null;
    return (
        <span className={`rounded-sm border px-1.5 py-0.5 text-xs font-medium ${ACTION_TONES[action] ?? 'border-transparent text-faint'}`}>
            {label}
        </span>
    );
}

/**
 * One track of a disc: what it is, why Engram put it where it did, and the
 * control to decide it. The picker sits beside the facts on a wide screen and
 * below them on a narrow one, at full width either way.
 */
export function TrackRow({
    track,
    episode,
    control,
    selection,
    actions = [],
    previewJobId,
    destination,
    comparison,
    ai,
}: {
    track: ReviewTrack;
    /** "S01E03 · The Train Job" for a track already matched, when it isn't being decided here. */
    episode?: string | null;
    control: TrackControl;
    /** Present when the track can be ticked for a bulk action. */
    selection?: { selected: boolean; onToggle: () => void };
    /** Things to do with just this track (re-rip, replace, keep both). */
    actions?: Command[];
    /** The disc's job, when this track has a ripped file that can be looked at and played. */
    previewJobId?: number;
    /** Where the choice as it stands would file this track. */
    destination?: Destination;
    /** The library copy this track would replace, beside it: given only for a track already there. */
    comparison?: Comparison | null;
    /** What the AI is doing with this track and what it suggested (see `TrackAi`). */
    ai?: ReactNode;
}) {
    const [previewing, setPreviewing] = useState(false);
    return (
        <li
            className={`flex flex-wrap items-start gap-x-3 gap-y-2 px-3 py-2 ${selection?.selected ? 'bg-accent/5' : ''}`}
            data-track={track.title_index}
        >
            {selection && (
                <input
                    type="checkbox"
                    checked={selection.selected}
                    onChange={selection.onToggle}
                    aria-label={`Select track #${track.title_index}`}
                    className="mt-1 size-4 shrink-0 accent-(--color-accent)"
                />
            )}
            <span className="w-8 shrink-0 pt-0.5 text-sm text-faint tabular-nums">#{track.title_index}</span>
            <div className="min-w-0 flex-1 basis-48">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                    <span className="font-medium tabular-nums">{clock(track.duration_seconds)}</span>
                    {track.video_resolution && (
                        <span className="rounded-sm border border-line px-1 text-xs font-medium text-muted">
                            {track.video_resolution}
                        </span>
                    )}
                    {episode && <span className="font-medium break-words text-accent">{episode}</span>}
                    {/* A plan kept in the browser from before sources existed has none. */}
                    <SourceBadges sources={track.sources ?? []} label={`Where track #${track.title_index}'s match came from`} />
                </div>
                {previewJobId != null && <ReviewTrackFacts jobId={previewJobId} titleId={track.title_id} />}
                <p className="mt-0.5 text-sm break-words text-muted" data-reason={track.reason.code}>
                    {track.reason.text}
                </p>
                {control.kind === 'episode' && control.conflict && (
                    <p className="mt-0.5 text-sm text-bad">Another track has this episode too.</p>
                )}
                {destination?.relative_path && (
                    <p className="mt-1 text-xs text-faint" data-destination>
                        Goes to{' '}
                        <span className="font-mono break-all text-muted">
                            {destination.relative_path}
                            {destination.is_folder ? '/' : ''}
                        </span>
                        {destination.exists && <span className="font-medium text-warn"> · a file is already there</span>}
                    </p>
                )}
                {destination && !destination.relative_path && destination.problem && (
                    <p className="mt-1 text-xs break-words text-warn" data-destination>
                        {destination.problem}
                    </p>
                )}
                {ai}
            </div>
            <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-80 sm:shrink-0">
                {control.kind === 'episode' && (
                    <EpisodePicker
                        label={`Track #${track.title_index}`}
                        options={control.options}
                        code={control.code}
                        conflict={control.conflict}
                        onChange={control.onChange}
                    />
                )}
                {control.kind === 'episode' && control.alsoCovers && (
                    <AlsoCoversSelect
                        trackLabel={`Track #${track.title_index}`}
                        covers={control.alsoCovers}
                        onChange={control.onChange}
                    />
                )}
                {control.kind === 'movie' &&
                    (control.chosen ? (
                        <Pill action="feature" />
                    ) : (
                        <button
                            type="button"
                            onClick={control.onChoose}
                            className="rounded-md border border-line bg-surface px-3 py-1 text-xs font-medium text-ink hover:bg-raised focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                        >
                            Use this cut
                        </button>
                    ))}
                {control.kind === 'none' && <Pill action={track.suggested_action} />}
                {actions.map((command) => (
                    <CommandButton key={command.id} command={command} look="quiet" className="!py-1 !text-xs" />
                ))}
                {previewJobId != null && (
                    <button
                        type="button"
                        aria-expanded={previewing}
                        onClick={() => setPreviewing(!previewing)}
                        className="rounded-md border border-line px-3 py-1 text-xs font-medium text-muted hover:bg-raised hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
                    >
                        {previewing ? 'Close' : 'Look at it'}
                        <span className="sr-only"> track #{track.title_index}</span>
                    </button>
                )}
                {comparison && <LibraryCompare comparison={comparison} label={`Track #${track.title_index}`} />}
            </div>
            {previewing && previewJobId != null && (
                <div className="w-full pt-1">
                    <TrackPreview jobId={previewJobId} titleId={track.title_id} durationSeconds={track.duration_seconds} />
                </div>
            )}
        </li>
    );
}
