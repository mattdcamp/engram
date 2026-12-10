import { describe, expect, it } from 'vitest';
import { missingSeasonNote, seasonFromText, seasonsSummary } from './showSeasons';

describe('showSeasons', () => {
    it('notes a missing season, specials included', () => {
        expect(missingSeasonNote([0, 1], 3)).toBe('no Season 3');
        expect(missingSeasonNote([1, 2], 0)).toBe('no specials');
        expect(missingSeasonNote([0, 1, 2, 3], 3)).toBeNull();
    });

    it('says nothing when the seasons or the season are unknown', () => {
        expect(missingSeasonNote(null, 3)).toBeNull();
        expect(missingSeasonNote(undefined, 3)).toBeNull();
        expect(missingSeasonNote([1], null)).toBeNull();
    });

    it('summarises the seasons without specials', () => {
        expect(seasonsSummary([0, 1])).toBe('only Season 1');
        expect(seasonsSummary([0, 1, 2, 3, 4])).toBe('seasons 1–4');
        expect(seasonsSummary([0])).toBe('only specials');
    });

    it('reads a season from form text', () => {
        expect(seasonFromText('3')).toBe(3);
        expect(seasonFromText('0')).toBe(0);
        expect(seasonFromText('')).toBeNull();
        expect(seasonFromText('x')).toBeNull();
    });
});
