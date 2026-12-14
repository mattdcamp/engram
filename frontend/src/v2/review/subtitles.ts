import type { SeasonRosterResponse } from '../api/generated/types.gen';
import type { SubtitleOutcome } from '../api/subtitles';

/** The season's episodes Engram has no reference subtitles for, so it can't match them by dialogue. */
export function missingReferences(roster: Pick<SeasonRosterResponse, 'available' | 'episodes'> | undefined): string[] {
    if (!roster?.available) return [];
    return (roster.episodes ?? []).filter((e) => e.has_reference === false).map((e) => e.episode_code);
}

/** "S01E02" for season 1, episode 2. */
export const episodeCode = (season: number, episode: number) =>
    `S${String(season).padStart(2, '0')}E${String(episode).padStart(2, '0')}`;

/** What a save did, in words: the episodes saved, and the files not saved with why. */
export function outcomeText(outcomes: SubtitleOutcome[]): { added: string[]; notAdded: string[] } {
    const reason = (o: SubtitleOutcome) =>
        o.reason === 'already_covered' ? 'already has a reference' : o.reason || 'not saved';
    return {
        added: outcomes.filter((o) => o.status === 'imported').map((o) => episodeCode(o.season, o.episode)),
        notAdded: outcomes.filter((o) => o.status !== 'imported').map((o) => `${o.filename} (${reason(o)})`),
    };
}
