/**
 * Episode codes, including one track holding several episodes. Mirrors the
 * server's `app/core/episode_codes.py`, so a code built here is the one the
 * library file is named with:
 * - "S01E05": one episode;
 * - "S01E01-E03": a run, E01 through E03 (the Plex/Jellyfin range form);
 * - "S01E01E03": E01 and E03, nothing between.
 */

const CODE = /^\s*S(\d{1,3})((?:-?E\d{1,4})+)\s*$/i;
const PART = /(-?)E(\d{1,4})/gi;

const pad = (n: number) => String(n).padStart(2, '0');

/** `{ season, episodes }` for any accepted spelling, or null for anything else ("extra", "skip"). */
export function parseEpisodeCode(code: string | null | undefined): { season: number; episodes: number[] } | null {
    const match = CODE.exec(code ?? '');
    if (!match) return null;
    const episodes: number[] = [];
    for (const part of match[2].matchAll(PART)) {
        const number = Number(part[2]);
        const previous = episodes[episodes.length - 1];
        // A range that runs backwards is read as a bare addition, never inverted.
        const start = part[1] && previous !== undefined && number > previous ? previous + 1 : number;
        for (let n = start; n <= number; n++) if (!episodes.includes(n)) episodes.push(n);
    }
    return episodes.length ? { season: Number(match[1]), episodes } : null;
}

/** The canonical code: a contiguous run as "S01E01-E03", a gapped set as "S01E01E03". */
export function formatEpisodeCode(season: number, episodes: number[]): string {
    const head = `S${pad(season)}E${pad(episodes[0])}`;
    if (episodes.length === 1) return head;
    const run = episodes.every((n, i) => n === episodes[0] + i);
    return run ? `${head}-E${pad(episodes[episodes.length - 1])}` : head + episodes.slice(1).map((n) => `E${pad(n)}`).join('');
}

/** Every single episode a code claims: "S01E01-E03" → S01E01, S01E02, S01E03. */
export function episodeParts(code: string | null | undefined): string[] {
    const parsed = parseEpisodeCode(code);
    return parsed ? parsed.episodes.map((n) => `S${pad(parsed.season)}E${pad(n)}`) : [];
}

/** True when one track is set to several episodes. */
export const isMultiEpisode = (code: string | null | undefined): boolean =>
    (parseEpisodeCode(code)?.episodes.length ?? 0) > 1;
