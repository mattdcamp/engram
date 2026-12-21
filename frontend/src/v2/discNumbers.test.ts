import { describe, expect, it } from 'vitest';
import { discEpisodeText, discPlace, discRuns, NO_DISC_NUMBERS, withDiscEpisode, type DiscNumbers } from './discNumbers';

// Season 3 opens with a special, so its episodes sit one higher on the discs;
// season 4 counts its two-part opener once, so the rest sit one lower.
const BOX: DiscNumbers = new Map([
    ['S00E01', 'S03E01'],
    ['S03E01', 'S03E02'],
    ['S03E02', 'S03E03'],
    ['S03E06', 'S03E07'],
    ['S03E17', 'S03E18'],
    ['S04E03', 'S04E02'],
    ['S04E04', 'S04E03'],
]);

describe('discEpisodeText', () => {
    it('says the disc number of a renumbered episode', () => {
        expect(discEpisodeText('S03E17', BOX)).toBe('disc ep 18');
        expect(discEpisodeText('s03e17', BOX)).toBe('disc ep 18');
        expect(discEpisodeText('S04E03', BOX)).toBe('disc ep 2');
    });

    it('names the season when the discs count the episode in another one', () => {
        expect(discEpisodeText('S00E01', BOX)).toBe('disc S3 ep 1');
    });

    it('covers a track holding several episodes', () => {
        expect(discEpisodeText('S03E01-E02', BOX)).toBe('disc eps 2-3');
        // The opener is one episode on the disc and keeps its number.
        expect(discEpisodeText('S04E01-E02', BOX)).toBeNull();
    });

    it('says nothing when the discs agree, or for what is not an episode', () => {
        expect(discEpisodeText('S02E05', BOX)).toBeNull();
        expect(discEpisodeText('extra', BOX)).toBeNull();
        expect(discEpisodeText('skip', BOX)).toBeNull();
        expect(discEpisodeText(null, BOX)).toBeNull();
        expect(discEpisodeText('S03E17', NO_DISC_NUMBERS)).toBeNull();
    });
});

describe('withDiscEpisode', () => {
    it('adds the disc number after the label', () => {
        expect(withDiscEpisode('S03E17 · Stirred', 'S03E17', BOX)).toBe('S03E17 · Stirred · disc ep 18');
        expect(withDiscEpisode('S02E05 · Name', 'S02E05', BOX)).toBe('S02E05 · Name');
    });
});

describe('discRuns', () => {
    it('joins neighbours moved by the same amount', () => {
        expect(discRuns(3, [1, 2, 6, 17], BOX)).toEqual(['E1-E2 are eps 2-3', 'E6 is ep 7', 'E17 is ep 18']);
    });

    it('leaves out episodes the discs number the same, and names another season', () => {
        expect(discRuns(3, [5, 6], BOX)).toEqual(['E6 is ep 7']);
        expect(discRuns(0, [1], BOX)).toEqual(['E1 is S3 ep 1']);
        expect(discRuns(2, [1, 2], BOX)).toEqual([]);
    });
});

describe('discPlace', () => {
    it('says where a set of episodes sits when they move together', () => {
        expect(discPlace(3, [6], BOX)).toBe('ep 7');
        expect(discPlace(3, [1, 2], BOX)).toBe('eps 2-3');
        expect(discPlace(0, [1], BOX)).toBe('S3 ep 1');
    });

    it('says nothing when they do not, or when none is renumbered', () => {
        expect(discPlace(3, [2, 6], BOX)).toBeNull();
        expect(discPlace(3, [5, 6], BOX)).toBeNull();
        expect(discPlace(2, [1], BOX)).toBeNull();
    });
});
