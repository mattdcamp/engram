import { describe, expect, it } from 'vitest';
import type { ReviewTrack, RosterEpisode } from '../api/queries';
import { episodeHolders, heldByOthers, seasonEpisodeNote, seasonEpisodeRows, seasonEpisodeSummary } from './episodeCoverage';

const track = (index: number, extra: Partial<ReviewTrack> = {}): ReviewTrack =>
    ({
        title_id: 100 + index,
        title_index: index,
        duration_seconds: 2640,
        state: 'review',
        group: 'episodes',
        suggested_action: 'assign',
        reason: { code: 'unmatched', text: '', evidence: {} },
        matched_episode: null,
        ...extra,
    }) as ReviewTrack;

const episodes = [1, 2, 3, 4, 5].map((n) => ({
    episode_code: `S01E0${n}`,
    episode_number: n,
    name: `Episode ${n}`,
    assigned_title_ids: [],
    status: 'missing',
    filed_by: n === 1 || n === 3 ? [{ job_id: 7, disc_number: 1, volume_label: 'D1' }] : [],
})) as RosterEpisode[];

describe('season episode rows', () => {
    it('says which track has each episode, and which the library has from which disc', () => {
        const tracks = [
            track(1, { suggested_action: 'keep', matched_episode: 'S01E02' }),
            track(2),
            track(3),
            track(4, { state: 'completed', group: 'episodes', matched_episode: 'S01E05' }),
        ];
        const choices = new Map([
            [102, 'S01E03'],
            [103, 'S01E04'],
        ]);
        const rows = seasonEpisodeRows(episodes, tracks, choices);
        expect(rows.map((r) => [r.code, r.status, seasonEpisodeNote(r)])).toEqual([
            ['S01E01', 'filed', 'In library · Disc 1'],
            ['S01E02', 'here', 'Track #1'],
            ['S01E03', 'again', 'Track #2 · already in library (Disc 1)'],
            ['S01E04', 'here', 'Track #3'],
            ['S01E05', 'filed', 'In library · track #4'],
        ]);
        expect(seasonEpisodeSummary(rows)).toBe('3 in library · 2 on this disc · 0 not yet');
    });

    it('marks two tracks on one episode, and counts a double episode for both', () => {
        const rows = seasonEpisodeRows(episodes, [track(1), track(2)], new Map([[101, 'S01E02E03'], [102, 'S01E02']]));
        expect(rows.map((r) => [r.code, r.status, seasonEpisodeNote(r)])).toEqual([
            ['S01E01', 'filed', 'In library · Disc 1'],
            ['S01E02', 'conflict', 'Tracks #1, #2'],
            ['S01E03', 'again', 'Track #1 · already in library (Disc 1)'],
            ['S01E04', 'open', 'Not in the library'],
            ['S01E05', 'open', 'Not in the library'],
        ]);
    });

    it('gives each picker the other tracks holding an episode', () => {
        const tracks = [track(1), track(2), track(3)];
        const holders = episodeHolders(tracks, new Map([[101, 'S01E02'], [102, 'S01E02'], [103, 'extra']]));
        expect(heldByOthers(holders, tracks[0])('S01E02')).toEqual([2]);
        expect(heldByOthers(holders, tracks[2])('s01e02')).toEqual([1, 2]);
        expect(heldByOthers(holders, tracks[2])('S01E01')).toEqual([]);
    });
});
