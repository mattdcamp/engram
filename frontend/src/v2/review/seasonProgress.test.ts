import { describe, expect, it } from 'vitest';
import type { RosterEpisode } from '../api/queries';
import { progressText, ranges, seasonProgress } from './seasonProgress';

const season = (count: number, filed: number[]): RosterEpisode[] =>
    Array.from({ length: count }, (_, i) => ({
        episode_code: `S01E${String(i + 1).padStart(2, '0')}`,
        episode_number: i + 1,
        name: `Episode ${i + 1}`,
        status: 'off',
        assigned_title_ids: [],
        filed_by: filed.includes(i + 1) ? [{ job_id: 1 } as never] : [],
    })) as RosterEpisode[];

describe('seasonProgress', () => {
    it('counts the library, then what this disc adds, and lists what is still missing', () => {
        const progress = seasonProgress(season(10, [1, 2, 3, 4]), 1, ['S01E05', 'S01E06', 'extra', 'skip', null])!;
        expect(progress).toEqual({ total: 10, inLibrary: 4, withThisDisc: 6, missing: [7, 8, 9, 10], again: [] });
        expect(progressText(progress, 1)).toEqual([
            'Season 1: 4 of 10 episodes are in the library, 6 with this disc.',
            'Still to come: episodes 7–10.',
        ]);
    });

    it('a track holding two episodes counts for both', () => {
        expect(seasonProgress(season(4, []), 1, ['S01E01-E02'])!.withThisDisc).toBe(2);
    });

    it('says when a choice would file an episode the library already has', () => {
        const progress = seasonProgress(season(4, [1, 2]), 1, ['S01E02', 'S01E03', 'S01E04'])!;
        expect(progress.again).toEqual([2]);
        expect(progressText(progress, 1)).toEqual([
            'Season 1: 2 of 4 episodes are in the library, 4 with this disc.',
            'This disc completes the season.',
            'Episode 2 is already in the library and would be added again.',
        ]);
    });

    it('ignores choices for another season or beyond the season’s end', () => {
        const progress = seasonProgress(season(3, [1]), 1, ['S02E02', 'S01E09'])!;
        expect(progress.withThisDisc).toBe(1);
        expect(progressText(progress, 1)[0]).toBe('Season 1: 1 of 3 episodes are in the library.');
    });

    it('counts season 0 as the specials', () => {
        const specials = season(2, [1]).map((e) => ({ ...e, episode_code: e.episode_code.replace('S01', 'S00') }));
        const progress = seasonProgress(specials, 0, ['S00E02'])!;
        expect(progress).toEqual({ total: 2, inLibrary: 1, withThisDisc: 2, missing: [], again: [] });
        expect(progressText(progress, 0)).toEqual([
            'Specials: 1 of 2 episodes are in the library, 2 with this disc.',
            'This disc completes the specials.',
        ]);
        expect(progressText(seasonProgress(specials, 0, [])!, 0)[0]).toBe('Specials: 1 of 2 episodes are in the library.');
    });

    it('is nothing when the episode list is not known', () => {
        expect(seasonProgress(null, 1, ['S01E01'])).toBeNull();
        expect(seasonProgress(season(3, []), null, [])).toBeNull();
    });
});

describe('ranges', () => {
    it('joins runs of three or more', () => {
        expect(ranges([9, 1, 2, 3, 5, 8])).toBe('1–3, 5, 8, 9');
        expect(ranges([4])).toBe('4');
    });
});
