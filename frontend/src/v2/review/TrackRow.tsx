import type { ReviewTrack, RosterEpisode } from '../api/queries';
import { clock } from '../format';
import type { Code } from './decisions';

const ACTION_LABELS: Record<ReviewTrack['suggested_action'], string> = {
    feature: 'File as the movie',
    keep: 'Keep',
    assign: 'Needs an episode',
    extra: 'Extra',
    discard: 'Skip',
    wait: 'Working',
    resolve: 'Already in the library',
    rerip: 'Rip failed',
    none: '',
};

const ACTION_TONES: Partial<Record<ReviewTrack['suggested_action'], string>> = {
    feature: 'bg-accent text-on-accent',
    keep: 'bg-good/15 text-good',
    assign: 'bg-warn/15 text-warn',
    wait: 'bg-raised text-muted',
};

/** How a track can be decided on this page. */
export type TrackControl =
    | { kind: 'none' }
    | { kind: 'movie'; chosen: boolean; onChoose: () => void }
    | {
          kind: 'episode';
          code: Code | null;
          roster: RosterEpisode[] | null;
          conflict: boolean;
          onChange: (code: Code) => void;
      };

function Pill({ action }: { action: ReviewTrack['suggested_action'] }) {
    const label = ACTION_LABELS[action];
    if (!label) return null;
    return (
        <span
            className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-medium ${ACTION_TONES[action] ?? 'text-faint'}`}
        >
            {label}
        </span>
    );
}

function EpisodePicker({ track, control }: { track: ReviewTrack; control: Extract<TrackControl, { kind: 'episode' }> }) {
    const guess = track.suggested_action === 'assign' ? track.matched_episode?.toUpperCase() : undefined;
    const episodes = control.roster ?? [];
    const value = control.code ?? '';
    // Keep the current code selectable even when the roster can't be loaded.
    const known = new Set(episodes.map((e) => e.episode_code.toUpperCase()));
    const extraCodes = [value, guess].filter(
        (c): c is string => !!c && c !== 'extra' && c !== 'skip' && !known.has(c.toUpperCase()),
    );
    return (
        <select
            aria-label={`Track #${track.title_index}`}
            value={value}
            onChange={(e) => control.onChange(e.target.value)}
            className={`max-w-44 shrink-0 rounded-lg bg-raised px-2.5 py-1.5 text-sm ring-1 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${
                control.conflict ? 'text-bad ring-bad' : value ? 'text-ink ring-line' : 'text-warn ring-warn/50'
            }`}
        >
            {!value && <option value="">Choose…</option>}
            {[...new Set(extraCodes)].map((code) => (
                <option key={code} value={code}>
                    {code}
                    {code.toUpperCase() === guess ? ' · best guess' : ''}
                </option>
            ))}
            {episodes.map((e) => (
                <option key={e.episode_code} value={e.episode_code}>
                    {e.episode_code} · {e.name}
                    {e.episode_code.toUpperCase() === guess ? ' · best guess' : ''}
                </option>
            ))}
            <option value="extra">Extra</option>
            <option value="skip">Skip</option>
        </select>
    );
}

export function TrackRow({ track, control }: { track: ReviewTrack; control: TrackControl }) {
    const episode =
        control.kind !== 'episode' && track.matched_episode && track.matched_episode !== 'extra'
            ? track.matched_episode
            : null;
    return (
        <li className="flex items-center gap-4 px-4 py-3" data-track={track.title_index}>
            <span className="w-8 shrink-0 text-sm text-faint tabular-nums">#{track.title_index}</span>
            <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
                    <span className="font-medium tabular-nums">{clock(track.duration_seconds)}</span>
                    {track.video_resolution && (
                        <span className="rounded bg-raised px-1.5 py-px text-[11px] font-medium text-muted">
                            {track.video_resolution}
                        </span>
                    )}
                    {episode && <span className="font-medium text-accent">{episode}</span>}
                </p>
                <p className="mt-0.5 text-sm text-muted" data-reason={track.reason.code}>
                    {track.reason.text}
                </p>
            </div>
            {control.kind === 'episode' && <EpisodePicker track={track} control={control} />}
            {control.kind === 'movie' &&
                (control.chosen ? (
                    <Pill action="feature" />
                ) : (
                    <button
                        type="button"
                        onClick={control.onChoose}
                        className="shrink-0 rounded-full px-3 py-1 text-xs font-medium text-accent ring-1 ring-accent/40 hover:bg-accent/10"
                    >
                        Use this cut
                    </button>
                ))}
            {control.kind === 'none' && <Pill action={track.suggested_action} />}
        </li>
    );
}
