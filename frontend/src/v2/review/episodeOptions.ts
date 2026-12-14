import type { RosterEpisode } from '../api/queries';
import { isEpisode, type Code } from './decisions';
import { episodeParts, isMultiEpisode } from './episodeCodes';

/** One thing a TV track can become: an episode, an extra, or nothing (discard the rip). */
export interface EpisodeOption {
    code: Code;
    /** "S01E03 · The Train Job", "Extra", "Discard". */
    label: string;
    kind: 'episode' | 'extra' | 'discard';
}

export const EXTRA: EpisodeOption = { code: 'extra', label: 'Extra', kind: 'extra' };
export const DISCARD: EpisodeOption = { code: 'skip', label: 'Discard (delete this rip)', kind: 'discard' };

const pad = (n: number) => String(n).padStart(2, '0');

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
 * the matcher's guess).
 */
export function episodeOptions(
    roster: RosterEpisode[] | null,
    season: number | null,
    keep: (Code | null | undefined)[] = [],
): EpisodeOption[] {
    const episodes: EpisodeOption[] = roster?.length
        ? roster.map((e) => ({ code: e.episode_code, label: `${e.episode_code} · ${e.name}`, kind: 'episode' }))
        : Array.from({ length: 30 }, (_, i) => {
              const code = `S${pad(season ?? 1)}E${pad(i + 1)}`;
              return { code, label: `${code} · Episode ${i + 1}`, kind: 'episode' as const };
          });
    const known = new Set(episodes.map((e) => e.code.toUpperCase()));
    const kept: EpisodeOption[] = [];
    for (const code of keep) {
        if (!isEpisode(code) || known.has(code.toUpperCase())) continue;
        known.add(code.toUpperCase());
        kept.push({ code: code.toUpperCase(), label: episodeLabel(code, roster), kind: 'episode' });
    }
    return [...kept, ...episodes, EXTRA, DISCARD];
}

/**
 * Does what was typed narrow to this option? Part of the name ("train"), a
 * code in any common form ("s1e3", "S01E03", "1x3", "e3", "ep 3"), a season
 * ("s2"), or just an episode number ("3" also keeps 30 to 39).
 */
export function matchesOption(option: EpisodeOption, typed: string): boolean {
    const query = typed.trim().toLowerCase();
    if (!query) return true;
    if (option.kind !== 'episode') return option.label.toLowerCase().includes(query);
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
