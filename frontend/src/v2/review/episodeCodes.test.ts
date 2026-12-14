import { describe, expect, it } from 'vitest';
import { episodeParts, formatEpisodeCode, isMultiEpisode, parseEpisodeCode } from './episodeCodes';

describe('episode codes', () => {
    it('reads one episode, a run and a gapped set, as the server does', () => {
        expect(parseEpisodeCode('S01E05')).toEqual({ season: 1, episodes: [5] });
        expect(parseEpisodeCode('s1e1-e3')).toEqual({ season: 1, episodes: [1, 2, 3] });
        expect(parseEpisodeCode('S01E01E03')).toEqual({ season: 1, episodes: [1, 3] });
        expect(parseEpisodeCode('S00E02-E03')).toEqual({ season: 0, episodes: [2, 3] });
        // Backwards is an addition, never inverted.
        expect(parseEpisodeCode('S01E05-E02')).toEqual({ season: 1, episodes: [5, 2] });
        expect(parseEpisodeCode('extra')).toBeNull();
        expect(parseEpisodeCode(null)).toBeNull();
    });

    it('writes a run as a range and a gapped set run-on', () => {
        expect(formatEpisodeCode(1, [1])).toBe('S01E01');
        expect(formatEpisodeCode(1, [1, 2, 3])).toBe('S01E01-E03');
        expect(formatEpisodeCode(2, [1, 3])).toBe('S02E01E03');
    });

    it('lists every episode a code claims', () => {
        expect(episodeParts('S01E01-E03')).toEqual(['S01E01', 'S01E02', 'S01E03']);
        expect(episodeParts('skip')).toEqual([]);
        expect(isMultiEpisode('S01E01-E02')).toBe(true);
        expect(isMultiEpisode('S01E01')).toBe(false);
    });
});
