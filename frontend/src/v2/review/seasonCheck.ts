import { useQueries } from '@tanstack/react-query';
import { showSeasonsQuery } from '../api/identity';
import { seasonWords, type Choice, type Season } from './identity';

/**
 * "TMDB lists no season 3" when TMDB lists the show without the season asked for, else
 * null (also when the seasons aren't known).
 */
export function missingSeasonNote(listed: number[] | null | undefined, season: Season): string | null {
    if (listed == null || season === 'all' || listed.includes(season)) return null;
    return `TMDB lists no ${seasonWords(season)}`;
}

/**
 * For each TV choice offered (search results, same-name twins), whether TMDB
 * lists the season the disc is for, so a same-name show (a one-season
 * miniseries offered for a "Season 3" disc) isn't picked by mistake. As v1,
 * asked only when a season is set (not "All seasons"), once per show (the
 * answers are cached for good and shared with the season picker). Gives a
 * note by TMDB id, only for shows that lack the season.
 */
export function useMissingSeasons(choices: Choice[], season: Season): ReadonlyMap<number, string> {
    const ids =
        season === 'all'
            ? []
            : [...new Set(choices.filter((c) => c.kind === 'tv' && c.tmdbId != null).map((c) => c.tmdbId as number))];
    const answers = useQueries({ queries: ids.map((id) => showSeasonsQuery(id)) });
    const notes = new Map<number, string>();
    ids.forEach((id, i) => {
        const note = missingSeasonNote(answers[i]?.data?.season_numbers, season);
        if (note) notes.set(id, note);
    });
    return notes;
}
