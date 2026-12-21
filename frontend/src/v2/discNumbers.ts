/**
 * The episode numbers printed on a show's discs, where a box set counts a
 * season differently from the aired numbering the library keeps: a special
 * placed first moves every episode up one, a two-part episode counted once
 * moves the rest down. Said beside the aired code, so "episode 18" on the box
 * can be found. Display only: nothing is renamed.
 */
import { parseEpisodeCode } from './review/episodeCodes';

/** Aired code ("S03E17") to the disc's code ("S03E18"), only for episodes the discs number differently. */
export type DiscNumbers = ReadonlyMap<string, string>;

export const NO_DISC_NUMBERS: DiscNumbers = new Map();

const pad = (n: number) => String(n).padStart(2, '0');
const SINGLE = /^S(\d+)E(\d+)$/i;

/** Where the discs put one aired episode: its own place unless they number it differently. */
function onDisc(season: number, episode: number, numbers: DiscNumbers): { season: number; episode: number; differs: boolean } {
    const found = SINGLE.exec(numbers.get(`S${pad(season)}E${pad(episode)}`) ?? '');
    return found ? { season: Number(found[1]), episode: Number(found[2]), differs: true } : { season, episode, differs: false };
}

/** "ep 18", "eps 2-3", "eps 2, 5". */
function episodesText(episodes: number[]): string {
    const sorted = [...new Set(episodes)].sort((a, b) => a - b);
    if (sorted.length === 1) return `ep ${sorted[0]}`;
    const run = sorted.every((n, i) => n === sorted[0] + i);
    return run ? `eps ${sorted[0]}-${sorted[sorted.length - 1]}` : `eps ${sorted.join(', ')}`;
}

/**
 * What the discs call an episode: "disc ep 18"; "disc eps 2-3" for a track
 * holding several; "disc S3 ep 1" when the discs count it in another season
 * (a special opening season 3). Null when the discs number it as the library
 * does, and for anything that is not an episode ("extra", "skip").
 */
export function discEpisodeText(code: string | null | undefined, numbers: DiscNumbers): string | null {
    if (numbers.size === 0) return null;
    const parsed = parseEpisodeCode(code);
    if (!parsed) return null;
    const places = parsed.episodes.map((n) => onDisc(parsed.season, n, numbers));
    if (!places.some((p) => p.differs)) return null;
    const seasons = new Set(places.map((p) => p.season));
    const season = seasons.size === 1 && !seasons.has(parsed.season) ? `S${places[0].season} ` : '';
    return `disc ${season}${episodesText(places.map((p) => p.episode))}`;
}

/** A label with the disc's number after it: "S03E17 · Stirred · disc ep 18". The label alone when the discs agree. */
export function withDiscEpisode(label: string, code: string | null | undefined, numbers: DiscNumbers): string {
    const disc = discEpisodeText(code, numbers);
    return disc ? `${label} · ${disc}` : label;
}

interface Run {
    from: number;
    to: number;
    discSeason: number;
    discFrom: number;
    discTo: number;
}

/** The renumbered episodes of a season, neighbours moved by the same amount joined. */
function runsOf(season: number, episodes: number[], numbers: DiscNumbers): Run[] {
    const runs: Run[] = [];
    for (const episode of [...new Set(episodes)].sort((a, b) => a - b)) {
        const place = onDisc(season, episode, numbers);
        if (!place.differs) continue;
        const last = runs[runs.length - 1];
        if (last && last.to === episode - 1 && last.discSeason === place.season && last.discTo === place.episode - 1) {
            last.to = episode;
            last.discTo = place.episode;
        } else {
            runs.push({ from: episode, to: episode, discSeason: place.season, discFrom: place.episode, discTo: place.episode });
        }
    }
    return runs;
}

const placeOf = (run: Run, season: number) =>
    `${run.discSeason === season ? '' : `S${run.discSeason} `}${run.from === run.to ? `ep ${run.discFrom}` : `eps ${run.discFrom}-${run.discTo}`}`;

/**
 * A season's episodes against the discs, in runs: [6] → "E6 is ep 7";
 * [1..21] → "E1-E21 are eps 2-22"; a special the discs put in season 3 →
 * "E1 is S3 ep 1". Episodes the discs number as the library does are left out.
 */
export function discRuns(season: number, episodes: number[], numbers: DiscNumbers): string[] {
    return runsOf(season, episodes, numbers).map((run) =>
        run.from === run.to ? `E${run.from} is ${placeOf(run, season)}` : `E${run.from}-E${run.to} are ${placeOf(run, season)}`,
    );
}

/**
 * Where the discs put a set of episodes, when one phrase says it for all of
 * them: [6] → "ep 7", [6, 7, 8] → "eps 7-9". Null when none is renumbered, or
 * when they don't move together.
 */
export function discPlace(season: number, episodes: number[], numbers: DiscNumbers): string | null {
    const runs = runsOf(season, episodes, numbers);
    const all = new Set(episodes).size;
    return runs.length === 1 && runs[0].to - runs[0].from + 1 === all ? placeOf(runs[0], season) : null;
}
