import type { RosterClaim } from '../api/generated/types.gen';
import type { RosterEpisode } from '../api/queries';
import { discEpisodeText, NO_DISC_NUMBERS, type DiscNumbers } from '../discNumbers';
import { isEpisode, type Code } from './decisions';
import { episodeParts, isMultiEpisode } from './episodeCodes';

/** One thing a TV track can become: an episode, an extra, or nothing (discard the rip). */
export interface EpisodeOption {
    code: Code;
    /** "S01E03 · The Train Job", "Extra", "Discard". */
    label: string;
    kind: 'episode' | 'extra' | 'discard';
    /**
     * Said beside the label in the list, not in the box once chosen: "also #4"
     * when another track of this disc has the episode, "in library, Disc 1"
     * when another disc already added it.
     */
    note?: string;
    /** "disc ep 18": the episode's number on the show's discs, when they number it differently. */
    disc?: string;
}

export const EXTRA: EpisodeOption = { code: 'extra', label: 'Extra', kind: 'extra' };
export const DISCARD: EpisodeOption = { code: 'skip', label: 'Discard (delete this rip)', kind: 'discard' };

const pad = (n: number) => String(n).padStart(2, '0');

/** Which disc added an episode: "Disc 2", else the disc's label. */
export const discName = (claim: RosterClaim): string =>
    claim.disc_number != null ? `Disc ${claim.disc_number}` : claim.volume_label || 'another disc';

/** "S01E03 · The Train Job" when the season's episode list has it, else the code. */
export function episodeLabel(code: Code, roster: RosterEpisode[] | null): string {
    const nameOf = (part: string) => roster?.find((e) => e.episode_code.toUpperCase() === part.toUpperCase())?.name;
    const name = nameOf(code);
    if (name) return `${code.toUpperCase()} · ${name}`;
    // A track holding several episodes: "S01E01-E02 · Pilot & Second", when the list has them all.
    const names = isMultiEpisode(code) ? episodeParts(code).map(nameOf) : [];
    return names.length > 0 && names.every(Boolean) ? `${code.toUpperCase()} · ${names.join(' & ')}` : code.toUpperCase();
}

/**
 * Everything a track can be set to. With the season's episode list, its
 * episodes by code and name; without it (no TMDB key, TMDB down), numbered
 * slots for the season so the disc can still be filed. `keep` are codes that
 * must stay choosable even if the list doesn't have them (the current choice,
 * the matcher's guess). `heldBy` gives, for an episode code, the numbers of
 * the other tracks of this disc set to it; an episode another track holds
 * says so, and failing that one another disc already added says which disc.
 * `discNumbers` adds what the show's discs call each episode, where that differs.
 */
export function episodeOptions(
    roster: RosterEpisode[] | null,
    season: number | null,
    keep: (Code | null | undefined)[] = [],
    heldBy: (code: Code) => number[] = () => [],
    discNumbers: DiscNumbers = NO_DISC_NUMBERS,
): EpisodeOption[] {
    const noted = (plain: EpisodeOption, filedBy: RosterClaim[] = []): EpisodeOption => {
        const disc = discEpisodeText(plain.code, discNumbers);
        const option = disc ? { ...plain, disc } : plain;
        const others = heldBy(option.code);
        if (others.length > 0) return { ...option, note: `also #${others.join(', #')}` };
        if (filedBy.length > 0) return { ...option, note: `in library, ${[...new Set(filedBy.map(discName))].join(', ')}` };
        return option;
    };
    const episodes: EpisodeOption[] = roster?.length
        ? roster.map((e) =>
              noted({ code: e.episode_code, label: `${e.episode_code} · ${e.name}`, kind: 'episode' }, e.filed_by),
          )
        : Array.from({ length: 30 }, (_, i) => {
              const code = `S${pad(season ?? 1)}E${pad(i + 1)}`;
              return noted({ code, label: `${code} · Episode ${i + 1}`, kind: 'episode' as const });
          });
    const known = new Set(episodes.map((e) => e.code.toUpperCase()));
    const kept: EpisodeOption[] = [];
    for (const code of keep) {
        if (!isEpisode(code) || known.has(code.toUpperCase())) continue;
        known.add(code.toUpperCase());
        const disc = discEpisodeText(code, discNumbers);
        kept.push({ code: code.toUpperCase(), label: episodeLabel(code, roster), kind: 'episode', ...(disc ? { disc } : {}) });
    }
    return [...kept, ...episodes, EXTRA, DISCARD];
}

/**
 * Does what was typed narrow to this option? Part of the name ("train"), a
 * code in any common form ("s1e3", "S01E03", "1x3", "e3", "ep 3"), a season
 * ("s2"), or just an episode number ("3" also keeps 30 to 39). "d18" or
 * "disc 18" asks for the number printed on the disc, where the discs number
 * the season differently; a bare number always means the library's number.
 */
export function matchesOption(option: EpisodeOption, typed: string): boolean {
    const query = typed.trim().toLowerCase();
    if (!query) return true;
    if (option.kind !== 'episode') return option.label.toLowerCase().includes(query);
    const onDisc = /^d(?:isc)?\s*(?:e|ep|episode)?\s*(\d+)$/.exec(query);
    if (onDisc) {
        // "disc S3 ep 1", "disc eps 2-3": the first number after "ep".
        const printed = /eps? (\d+)/.exec(option.disc ?? '');
        return !!printed && printed[1].startsWith(String(Number(onDisc[1])));
    }
    // The name, not the whole label: "1" must not match every "S01…".
    const name = option.label.slice(option.label.indexOf(' · ') + 3).toLowerCase();
    // A numbered stand-in ("Episode 12") has no name worth searching.
    const named = !/^episode \d+$/.test(name);
    if ((named && name.includes(query)) || option.code.toLowerCase().startsWith(query)) return true;
    const code = /^S(\d+)E(\d+)/i.exec(option.code);
    if (!code) return false;
    const season = Number(code[1]);
    const episode = String(Number(code[2]));
    const full = /^(?:s(?:eason)?\s*)?(\d+)\s*(?:x|e|ep|episode)\s*(\d+)$/.exec(query);
    if (full) return Number(full[1]) === season && episode.startsWith(String(Number(full[2])));
    const seasonOnly = /^s(?:eason)?\s*(\d+)$/.exec(query);
    if (seasonOnly) return Number(seasonOnly[1]) === season;
    const number = /^(?:e|ep|episode)?\s*(\d+)$/.exec(query);
    return !!number && episode.startsWith(String(Number(number[1])));
}
