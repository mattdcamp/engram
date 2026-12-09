import { describe, expect, it } from 'vitest';
import { discEpisodesLabel, parseDiscEpisodes } from './discEpisodes';

describe('disc episodes', () => {
    it('reads the stored list and ignores junk', () => {
        expect(parseDiscEpisodes('[7, 5, 6]')).toEqual([5, 6, 7]);
        expect(parseDiscEpisodes('nope')).toBeNull();
        expect(parseDiscEpisodes('[]')).toBeNull();
        expect(parseDiscEpisodes(null)).toBeNull();
    });

    it('labels a range with its season', () => {
        expect(discEpisodesLabel('[5, 6, 7, 8]', 1)).toBe('S01 · E05–E08');
        expect(discEpisodesLabel('[0]', 0)).toBe('S00 · E00');
        expect(discEpisodesLabel('[1, 3]')).toBe('E01, E03');
        expect(discEpisodesLabel(null, 1)).toBeNull();
    });
});
