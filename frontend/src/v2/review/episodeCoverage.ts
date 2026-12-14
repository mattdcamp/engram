import type { RosterClaim } from '../api/generated/types.gen';
import type { ReviewTrack, RosterEpisode } from '../api/queries';
import { codeFor, isDecidable, isEpisode, type Choices, type Code } from './decisions';
import { discName } from './episodeOptions';
import { episodeParts } from './rematch';

/**
 * Which tracks of this disc are set to each single episode, by code
 * ("S01E02"), with the choices as they stand. A track holding two episodes
 * counts for both.
 */
export function episodeHolders(tracks: ReviewTrack[], choices: Choices): Map<string, ReviewTrack[]> {
    const holders = new Map<string, ReviewTrack[]>();
    for (const track of tracks) {
        const code = codeFor(track, choices);
        if (!isEpisode(code)) continue;
        for (const part of episodeParts(code)) holders.set(part, [...(holders.get(part) ?? []), track]);
    }
    return holders;
}

/** For one track's picker: the numbers of the other tracks set to an episode. */
export const heldByOthers =
    (holders: ReadonlyMap<string, ReviewTrack[]>, track: ReviewTrack) =>
    (code: Code): number[] =>
        (holders.get(code.toUpperCase()) ?? []).filter((t) => t.title_id !== track.title_id).map((t) => t.title_index);

/**
 * Where one episode of the season stands:
 * - `conflict`: two tracks of this disc are set to it;
 * - `again`: a track here is set to it, but it is in the library already;
 * - `here`: one track of this disc is set to it, not in the library yet;
 * - `filed`: in the library, from another disc or a track of this one already added;
 * - `open`: nothing has it.
 */
export type SeasonEpisodeStatus = 'conflict' | 'again' | 'here' | 'filed' | 'open';

export interface SeasonEpisodeRow {
    code: string;
    name: string;
    status: SeasonEpisodeStatus;
    /** Track numbers of this disc set to it. */
    chosenBy: number[];
    /** Track numbers of this disc already added to the library as it. */
    addedHere: number[];
    filedBy: RosterClaim[];
}

/** The whole season, episode by episode, against this disc's choices and the library. */
export function seasonEpisodeRows(episodes: RosterEpisode[], tracks: ReviewTrack[], choices: Choices): SeasonEpisodeRow[] {
    const chosen = episodeHolders(tracks.filter(isDecidable), choices);
    const added = new Map<string, number[]>();
    for (const track of tracks) {
        if (track.state !== 'completed' || !isEpisode(track.matched_episode)) continue;
        for (const part of episodeParts(track.matched_episode)) added.set(part, [...(added.get(part) ?? []), track.title_index]);
    }
    return episodes.map((episode) => {
        const code = episode.episode_code.toUpperCase();
        const chosenBy = (chosen.get(code) ?? []).map((t) => t.title_index);
        const addedHere = added.get(code) ?? [];
        const filedBy = episode.filed_by ?? [];
        const inLibrary = addedHere.length > 0 || filedBy.length > 0;
        const status: SeasonEpisodeStatus =
            chosenBy.length > 1
                ? 'conflict'
                : chosenBy.length === 1
                  ? inLibrary
                      ? 'again'
                      : 'here'
                  : inLibrary
                    ? 'filed'
                    : 'open';
        return { code: episode.episode_code, name: episode.name, status, chosenBy, addedHere, filedBy };
    });
}

const tracks = (numbers: number[]) => `#${numbers.join(', #')}`;

/** What a row says about its episode: which track has it, or where the library's copy came from. */
export function seasonEpisodeNote(row: SeasonEpisodeRow): string {
    const from =
        row.addedHere.length > 0
            ? `track ${tracks(row.addedHere)}`
            : [...new Set(row.filedBy.map(discName))].join(', ');
    switch (row.status) {
        case 'conflict':
            return `Tracks ${tracks(row.chosenBy)}`;
        case 'again':
            return `Track ${tracks(row.chosenBy)} · already in library (${from})`;
        case 'here':
            return `Track ${tracks(row.chosenBy)}`;
        case 'filed':
            return `In library · ${from}`;
        default:
            return 'Not in the library';
    }
}

/** "4 in library · 2 on this disc · 4 not yet". */
export function seasonEpisodeSummary(rows: SeasonEpisodeRow[]): string {
    const filed = rows.filter((r) => r.status === 'filed' || r.status === 'again').length;
    const here = rows.filter((r) => r.status === 'here' || r.status === 'conflict').length;
    const open = rows.filter((r) => r.status === 'open').length;
    return `${filed} in library · ${here} on this disc · ${open} not yet`;
}
