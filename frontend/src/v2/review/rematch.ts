import type { ReviewTrack, Title } from '../api/queries';
import { rematchConflict, rematchDisc, rematchTrack, rematchTracks, type MatchSource } from '../api/rematch';
import { plural } from '../format';
import { codeFor, isEpisode, type Choices, type Code } from './decisions';

/** The single episodes a code claims: "S01E01E02" claims S01E01 and S01E02. */
export function episodeParts(code: Code): string[] {
    const upper = code.toUpperCase();
    const season = upper.match(/^S\d+/)?.[0] ?? '';
    return (upper.match(/E\d+/g) ?? []).map((part) => `${season}${part}`);
}

/**
 * The episode a track shares with another track, when the server has the
 * track on it too (a deep re-match of the episode re-runs the tracks the
 * server has on it, not choices made only on this page). Null otherwise.
 */
export function contestedEpisode(track: ReviewTrack, tracks: ReviewTrack[], choices: Choices): string | null {
    const mine = codeFor(track, choices);
    if (!isEpisode(mine) || !isEpisode(track.matched_episode)) return null;
    const onServer = new Set(episodeParts(track.matched_episode));
    const others = tracks
        .filter((other) => other.title_id !== track.title_id)
        .map((other) => codeFor(other, choices))
        .filter(isEpisode)
        .flatMap(episodeParts);
    return episodeParts(mine).find((part) => onServer.has(part) && others.includes(part)) ?? null;
}

/**
 * Where a track's match can be switched to: TheDiscDB's stored answer when
 * the track has one and isn't using it, Engram's own match when it is. Null
 * when the track has only one of the two.
 */
export function otherSource(title: Pick<Title, 'discdb_match_details' | 'match_details' | 'match_source'> | undefined): MatchSource | null {
    if (!title?.discdb_match_details || !title.match_details) return null;
    return title.match_source === 'discdb' ? 'engram' : 'discdb';
}

/** One re-match asked for on the review card. */
export type Rematch =
    | { kind: 'track'; track: ReviewTrack; source: MatchSource; deep: boolean }
    | { kind: 'tracks'; tracks: ReviewTrack[] }
    | { kind: 'conflict'; episode: string; tracks: ReviewTrack[] }
    | { kind: 'disc' };

/** What started, in words, and the tracks whose choices on the page no longer apply. */
export interface Started {
    note: string;
    titleIds: number[] | 'all';
}

/** Start a re-match on the server and say what it is doing. */
export async function startRematch(jobId: number, rematch: Rematch): Promise<Started> {
    switch (rematch.kind) {
        case 'track': {
            const { track, source, deep } = rematch;
            await rematchTrack(jobId, track.title_id, source, deep);
            const note =
                source === 'discdb'
                    ? `Track #${track.title_index} now uses TheDiscDB's match.`
                    : `Matching track #${track.title_index} again. Its answer appears here when it is done.`;
            return { note, titleIds: [track.title_id] };
        }
        case 'tracks':
            await rematchTracks(
                jobId,
                rematch.tracks.map((t) => t.title_id),
            );
            return {
                note: `Matching ${plural(rematch.tracks.length, 'track')} again. Their answers appear here when they are done.`,
                titleIds: rematch.tracks.map((t) => t.title_id),
            };
        case 'conflict': {
            const answer = await rematchConflict(jobId, rematch.episode);
            const byId = new Map(rematch.tracks.map((t) => [t.title_id, t]));
            const label = (id: number) => `#${byId.get(id)?.title_index ?? id}`;
            const skipped = answer.skipped.length
                ? ` Left out ${answer.skipped.map((s) => label(s.title_id)).join(', ')}: already added or no ripped file.`
                : '';
            return {
                note: `Matching ${answer.title_ids.map(label).join(', ') || 'the tracks'} on ${rematch.episode} again, more closely.${skipped}`,
                titleIds: answer.title_ids,
            };
        }
        case 'disc':
            await rematchDisc(jobId);
            return { note: 'Matching every track again.', titleIds: 'all' };
    }
}
