/**
 * The episodes printed on a disc ("Episodes 5-8"), stored on the job as a JSON
 * list of episode numbers in its season. Matching considers only these.
 */

export function parseDiscEpisodes(raw: string | null | undefined): number[] | null {
    if (!raw) return null;
    try {
        const data: unknown = JSON.parse(raw);
        if (!Array.isArray(data)) return null;
        const episodes = data.filter((e): e is number => Number.isInteger(e) && e >= 0).sort((a, b) => a - b);
        return episodes.length ? episodes : null;
    } catch {
        return null;
    }
}

const ep = (n: number) => `E${String(n).padStart(2, '0')}`;

/** "S01 · E05–E08" for the card; null when no range is set. */
export function discEpisodesLabel(raw: string | null | undefined, season?: number | null): string | null {
    const episodes = parseDiscEpisodes(raw);
    if (!episodes) return null;
    const first = episodes[0];
    const last = episodes[episodes.length - 1];
    const range =
        last - first + 1 === episodes.length
            ? first === last
                ? ep(first)
                : `${ep(first)}–${ep(last)}`
            : episodes.map(ep).join(', ');
    return season != null ? `S${String(season).padStart(2, '0')} · ${range}` : range;
}
