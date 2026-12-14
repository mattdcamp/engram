import type { ReviewTrack, RosterEpisode } from '../api/queries';
import { episodeParts } from './episodeCodes';

/**
 * Carry on from the last disc: give `targets`, in disc order, the season's
 * next episodes. An episode is free when no other disc has filed it and no
 * other track on this disc holds it (`taken`). Tracks left over when the
 * season runs out get nothing.
 */
export function fillInOrder(
    episodes: RosterEpisode[] | null,
    targets: ReviewTrack[],
    taken: (string | null | undefined)[],
): Map<number, string> {
    // A track holding several episodes holds each of them.
    const held = new Set(taken.flatMap((code) => (code ? [code, ...episodeParts(code)] : [])));
    const free = [...(episodes ?? [])]
        .filter((episode) => (episode.filed_by ?? []).length === 0 && !held.has(episode.episode_code))
        .sort((a, b) => a.episode_number - b.episode_number);
    const inOrder = [...targets].sort((a, b) => a.title_index - b.title_index);
    const filled = new Map<number, string>();
    inOrder.slice(0, free.length).forEach((track, i) => filled.set(track.title_id, free[i].episode_code));
    return filled;
}
