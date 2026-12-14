import type { ReviewTrack, RosterEpisode } from '../api/queries';
import { codeFor, type Choices, type InLibrary } from './decisions';
import { episodeParts, formatEpisodeCode, isMultiEpisode, parseEpisodeCode } from './episodeCodes';

/** Episodes offered past the first when the season's list isn't known. */
const FALLBACK_EPISODES = 30;

export interface AlsoCovers {
    /** "" for only the first episode, the last episode's number for a run, "as-matched" for a set this can't build. */
    value: string;
    options: { value: string; label: string }[];
    /** The code for a choice of `value`, or null when it changes nothing. */
    codeFor: (value: string) => string | null;
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * "+ Also covers" for a track set to an episode: the later episodes of its
 * season it can run through, for a track that holds a double (or longer)
 * episode. The picker holds the first episode and this the last, so a hand
 * built run is contiguous in one season. A gapped set from the matcher is
 * shown as matched, not rewritten. Null when the track isn't set to an
 * episode.
 */
export function alsoCovers(code: string | null, roster: RosterEpisode[] | null): AlsoCovers | null {
    const picked = parseEpisodeCode(code);
    if (!picked) return null;
    const first = picked.episodes[0];
    const last = picked.episodes[picked.episodes.length - 1];
    const listed = (roster ?? []).filter((e) => parseEpisodeCode(e.episode_code)?.season === picked.season);
    const later =
        listed.length > 0
            ? listed
                  .filter((e) => e.episode_number > first)
                  .map((e) => ({ value: String(e.episode_number), label: `through E${pad(e.episode_number)} · ${e.name}` }))
            : Array.from({ length: FALLBACK_EPISODES }, (_, i) => i + 1)
                  .filter((n) => n > first)
                  .map((n) => ({ value: String(n), label: `through E${pad(n)}` }));
    const run = picked.episodes.every((n, i) => n === first + i);
    const value =
        picked.episodes.length === 1 ? '' : run && later.some((o) => o.value === String(last)) ? String(last) : 'as-matched';
    const options = [
        { value: '', label: 'only this episode' },
        ...(value === 'as-matched' ? [{ value, label: `${formatEpisodeCode(picked.season, picked.episodes)} (as matched)` }] : []),
        ...later,
    ];
    return {
        value,
        options,
        codeFor: (next) => {
            if (next === 'as-matched' || next === value) return null;
            const through = next ? Number(next) : first;
            return formatEpisodeCode(
                picked.season,
                Array.from({ length: through - first + 1 }, (_, i) => first + i),
            );
        },
    };
}

/**
 * Which tracks' episodes are in the library already, counting every episode
 * a track covers. The destination preview says whether a file is already at
 * the track's own place; a track set to several episodes is named for all of
 * them ("S01E01-E02"), so a copy of one of them, filed alone by another
 * disc, is somewhere else. Such a track is marked as in the library too, from
 * the season's list, so it is skipped unless the reviewer says otherwise.
 * `partly` are those tracks: nothing is at their own place to replace.
 */
export function coveredInLibrary(
    inLibrary: InLibrary,
    tracks: ReviewTrack[],
    choices: Choices,
    roster: RosterEpisode[] | null,
): { inLibrary: InLibrary; partly: ReadonlySet<number> } {
    const filed = new Set(
        (roster ?? []).filter((e) => (e.filed_by ?? []).length > 0).map((e) => e.episode_code.toUpperCase()),
    );
    const next = new Map(inLibrary);
    const partly = new Set<number>();
    for (const track of tracks) {
        const code = codeFor(track, choices);
        if (!isMultiEpisode(code) || next.get(track.title_id) === true) continue;
        // Unknown until the preview answers: leave it unknown.
        if (!next.has(track.title_id)) continue;
        if (episodeParts(code).some((part) => filed.has(part))) {
            next.set(track.title_id, true);
            partly.add(track.title_id);
        }
    }
    return { inLibrary: next, partly };
}
