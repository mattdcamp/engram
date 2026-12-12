import { describe, expect, it } from 'vitest';
import type { ReviewTrack, RosterEpisode } from '../api/queries';
import { fillInOrder } from './fillInOrder';

const season = (count: number, filed: number[] = []): RosterEpisode[] =>
    Array.from({ length: count }, (_, i) => ({
        episode_code: `S01E${String(i + 1).padStart(2, '0')}`,
        episode_number: i + 1,
        name: `Episode ${i + 1}`,
        status: 'off',
        assigned_title_ids: [],
        filed_by: filed.includes(i + 1) ? [{ job_id: 1 } as never] : [],
    })) as RosterEpisode[];
const track = (index: number) => ({ title_id: 100 + index, title_index: index }) as ReviewTrack;

describe('fillInOrder', () => {
    it('carries on after the episodes other discs have filed, in disc order', () => {
        const filled = fillInOrder(season(8, [1, 2, 3, 4]), [track(2), track(0), track(1)], []);
        expect([...filled]).toEqual([
            [100, 'S01E05'],
            [101, 'S01E06'],
            [102, 'S01E07'],
        ]);
    });

    it('skips an episode another track on this disc already holds', () => {
        const filled = fillInOrder(season(4), [track(1), track(2)], ['S01E02', 'extra', null]);
        expect([...filled.values()]).toEqual(['S01E01', 'S01E03']);
    });

    it('leaves tracks alone once the season runs out, and when the list is unknown', () => {
        expect([...fillInOrder(season(3, [1, 2]), [track(0), track(1)], [])]).toEqual([[100, 'S01E03']]);
        expect(fillInOrder(null, [track(0)], []).size).toBe(0);
    });
});
