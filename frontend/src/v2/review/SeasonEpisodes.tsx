import type { ReviewTrack, RosterEpisode } from '../api/queries';
import { discEpisodeText, NO_DISC_NUMBERS, type DiscNumbers } from '../discNumbers';
import type { Choices } from './decisions';
import { seasonEpisodeNote, seasonEpisodeRows, seasonEpisodeSummary, type SeasonEpisodeStatus } from './episodeCoverage';

const TONES: Record<SeasonEpisodeStatus, string> = {
    conflict: 'border-bad text-bad',
    again: 'border-warn text-warn',
    here: 'border-good text-good',
    filed: 'border-line text-muted',
    open: 'border-transparent text-faint',
};

/**
 * The whole season, one line per episode: which track of this disc has it,
 * whether it is in the library already (and from which disc), or that
 * nothing has it yet. Follows the choices as they are made. Closed until
 * opened, so the tracks stay near the top.
 */
export function SeasonEpisodes({
    episodes,
    tracks,
    choices,
    discNumbers = NO_DISC_NUMBERS,
}: {
    episodes: RosterEpisode[];
    tracks: ReviewTrack[];
    choices: Choices;
    /** What the show's discs call each episode, where that differs. */
    discNumbers?: DiscNumbers;
}) {
    const rows = seasonEpisodeRows(episodes, tracks, choices);
    if (rows.length === 0) return null;
    return (
        <details className="group border-t border-line" data-season-episodes>
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-2 text-sm select-none hover:bg-raised/50 [&::-webkit-details-marker]:hidden">
                <span className="font-medium">Every episode</span>
                <span className="text-muted">{seasonEpisodeSummary(rows)}</span>
                <svg
                    viewBox="0 0 16 16"
                    className="ml-auto size-4 text-faint transition-transform group-open:rotate-180"
                    aria-hidden
                >
                    <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
            </summary>
            <ul className="border-t border-line pb-1" aria-label="Every episode of the season">
                {rows.map((row) => {
                    const disc = discEpisodeText(row.code, discNumbers);
                    return (
                        <li
                            key={row.code}
                            data-season-episode={row.code}
                            data-status={row.status}
                            className={`flex flex-wrap items-baseline gap-x-2 gap-y-0.5 border-l-2 px-3 py-1 text-sm ${TONES[row.status]}`}
                        >
                            <span className="shrink-0 font-mono text-ink">{row.code}</span>
                            {disc && (
                                <span data-episode-disc className="shrink-0 text-xs text-muted">
                                    {disc}
                                </span>
                            )}
                            <span className={`min-w-0 flex-1 basis-28 break-words ${row.status === 'open' ? 'text-faint' : 'text-muted'}`}>
                                {row.name}
                            </span>
                            <span className="ml-auto text-right text-xs">{seasonEpisodeNote(row)}</span>
                        </li>
                    );
                })}
            </ul>
        </details>
    );
}
