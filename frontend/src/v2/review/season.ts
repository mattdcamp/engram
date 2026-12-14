/**
 * Season names for review. Season 0 is a real season: TMDB and TheTVDB keep a
 * show's specials there, so it is offered with the others and named for what
 * it holds.
 */

/** "Specials" for season 0, else "Season 3". */
export const seasonName = (season: number): string => (season === 0 ? 'Specials' : `Season ${season}`);

/** Specials first, then seasons 1 to `count`. */
export const seasonChoices = (count: number): number[] => [0, ...Array.from({ length: count }, (_, i) => i + 1)];
