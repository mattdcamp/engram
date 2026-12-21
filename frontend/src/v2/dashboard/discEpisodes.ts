/**
 * The episodes printed on a TV disc ("Episodes 5-8"), stored on the job as a
 * JSON list of episode numbers in its season. Matching considers only these.
 * Same rules as v1's `utils/discEpisodes.ts`.
 */
import type { RosterEpisode } from '../api/queries';
import { NO_DISC_NUMBERS, withDiscEpisode, type DiscNumbers } from '../discNumbers';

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
        last - first + 1 === episodes.length ? (first === last ? ep(first) : `${ep(first)}–${ep(last)}`) : episodes.map(ep).join(', ');
    return season != null ? `S${String(season).padStart(2, '0')} · ${range}` : range;
}

/** "E05 · The Train Job". */
export const episodeName = (e: Pick<RosterEpisode, 'episode_number' | 'name'>) => (e.name ? `${ep(e.episode_number)} · ${e.name}` : ep(e.episode_number));

/** Another disc of the show already added this episode to the library. */
export const isHad = (e: RosterEpisode) => (e.filed_by?.length ?? 0) > 0;

/**
 * "E05 · Name  ✓ have (Disc 2)": what the pickers list. Where the show's discs
 * number the episode differently, its printed number follows the name:
 * "E17 · Stirred · disc ep 18".
 */
export function episodeOption(e: RosterEpisode, discNumbers: DiscNumbers = NO_DISC_NUMBERS): string {
    const name = withDiscEpisode(episodeName(e), e.episode_code, discNumbers);
    const notes: string[] = [];
    if (isHad(e)) {
        const discs = (e.filed_by ?? []).map((c) => (c.disc_number != null ? `Disc ${c.disc_number}` : c.volume_label || `job ${c.job_id}`));
        notes.push(`have (${discs.join(', ')})`);
    }
    if (e.status === 'assigned' || e.status === 'duplicate') notes.push('on this disc');
    return notes.length ? `${name}  ✓ ${notes.join(', ')}` : name;
}
