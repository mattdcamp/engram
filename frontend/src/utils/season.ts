/**
 * Season helpers. Season 0 is a real season: TMDB and TheTVDB file specials,
 * and some shows' miniseries, under it, so it must never read as "missing".
 */

/** The season typed into a box. Blank, junk or negative gives ``fallback``; 0 stays 0. */
export function parseSeason(value: string, fallback = 1): number {
    const n = parseInt(value, 10);
    return Number.isNaN(n) || n < 0 ? fallback : n;
}

/** Specials first, then seasons 1 to ``count``. */
export function seasonChoices(count: number): number[] {
    return [0, ...Array.from({ length: count }, (_, i) => i + 1)];
}

export function seasonOptionLabel(season: number): string {
    const padded = `Season ${String(season).padStart(2, '0')}`;
    return season === 0 ? `${padded} · Specials` : padded;
}
