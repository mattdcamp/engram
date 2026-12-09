import { describe, expect, it } from 'vitest';
import { parseSeason, seasonChoices, seasonOptionLabel } from './season';

describe('season helpers', () => {
    it('keeps season 0 and falls back only for blank or junk', () => {
        expect(parseSeason('0')).toBe(0);
        expect(parseSeason('3')).toBe(3);
        expect(parseSeason('')).toBe(1);
        expect(parseSeason('x', 2)).toBe(2);
        expect(parseSeason('-1')).toBe(1);
    });

    it('offers specials before the numbered seasons', () => {
        expect(seasonChoices(3)).toEqual([0, 1, 2, 3]);
        expect(seasonOptionLabel(0)).toBe('Season 00 · Specials');
        expect(seasonOptionLabel(4)).toBe('Season 04');
    });
});
