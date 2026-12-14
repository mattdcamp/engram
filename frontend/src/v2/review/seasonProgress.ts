import type { RosterEpisode } from '../api/queries';
import { seasonName } from './season';

/** How much of a season is in the library, and what the disc on the page adds. */
export interface SeasonProgress {
    /** Episodes the season has. */
    total: number;
    /** Episodes other discs have already filed. */
    inLibrary: number;
    /** Episodes in the library once this disc is filed as chosen. */
    withThisDisc: number;
    /** Episode numbers still missing after this disc. */
    missing: number[];
    /** Episode numbers this disc would file although the library has them. */
    again: number[];
}

const CODE = /^S(\d+)E(\d+)(?:-E?(\d+))?$/i;

/** The episode numbers a code names in `season`: "S01E03" → [3], "S01E01-E02" → [1, 2]. */
function numbersIn(code: string, season: number): number[] {
    const match = CODE.exec(code.trim());
    if (!match || Number(match[1]) !== season) return [];
    const first = Number(match[2]);
    const last = match[3] ? Number(match[3]) : first;
    return Array.from({ length: Math.max(0, last - first) + 1 }, (_, i) => first + i);
}

/**
 * Count a season's episodes against the library and the choices on the page.
 * `chosen` is every track's current code (episode codes; anything else is ignored).
 * Null when the season's episode list is not known.
 */
export function seasonProgress(
    episodes: RosterEpisode[] | null,
    season: number | null,
    chosen: (string | null | undefined)[],
): SeasonProgress | null {
    if (!episodes || episodes.length === 0 || season == null) return null;
    const all = episodes.map((e) => e.episode_number);
    const filed = new Set(episodes.filter((e) => (e.filed_by ?? []).length > 0).map((e) => e.episode_number));
    const here = new Set(chosen.flatMap((code) => (code ? numbersIn(code, season) : [])).filter((n) => all.includes(n)));
    const have = new Set([...filed, ...here]);
    return {
        total: all.length,
        inLibrary: filed.size,
        withThisDisc: have.size,
        missing: all.filter((n) => !have.has(n)),
        again: [...here].filter((n) => filed.has(n)).sort((a, b) => a - b),
    };
}

/** [1, 2, 3, 5, 8, 9] → "1–3, 5, 8–9". */
export function ranges(numbers: number[]): string {
    const sorted = [...new Set(numbers)].sort((a, b) => a - b);
    const parts: string[] = [];
    for (let i = 0; i < sorted.length; i++) {
        let end = i;
        while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1) end++;
        parts.push(end === i ? String(sorted[i]) : end === i + 1 ? `${sorted[i]}, ${sorted[end]}` : `${sorted[i]}–${sorted[end]}`);
        i = end;
    }
    return parts.join(', ');
}

/** The progress as sentences, most useful first. */
export function progressText(progress: SeasonProgress, season: number): string[] {
    const { total, inLibrary, withThisDisc, missing, again } = progress;
    const name = seasonName(season);
    const lines = [
        withThisDisc === inLibrary
            ? `${name}: ${inLibrary} of ${total} episodes are in the library.`
            : `${name}: ${inLibrary} of ${total} episodes are in the library, ${withThisDisc} with this disc.`,
    ];
    const specials = season === 0;
    if (missing.length === 0)
        lines.push(
            withThisDisc === inLibrary
                ? specials
                    ? 'Every special is in the library.'
                    : 'The season is complete.'
                : specials
                  ? 'This disc completes the specials.'
                  : 'This disc completes the season.',
        );
    else lines.push(`Still to come: ${missing.length === 1 ? 'episode' : 'episodes'} ${ranges(missing)}.`);
    if (again.length > 0)
        lines.push(
            `${again.length === 1 ? 'Episode' : 'Episodes'} ${ranges(again)} ${again.length === 1 ? 'is' : 'are'} already in the library and would be added again.`,
        );
    return lines;
}
