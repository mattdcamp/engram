import { describe, expect, it } from 'vitest';
import type { RosterEpisode } from '../api/queries';
import { DISCARD, EXTRA, episodeLabel, episodeOptions, matchesOption } from './episodeOptions';

const roster = [
    { episode_code: 'S01E01', episode_number: 1, name: 'Serenity' },
    { episode_code: 'S01E02', episode_number: 2, name: 'The Train Job' },
    { episode_code: 'S01E03', episode_number: 3, name: 'Bushwhacked' },
    { episode_code: 'S01E13', episode_number: 13, name: 'Heart of Gold' },
] as RosterEpisode[];

const narrowed = (typed: string) =>
    episodeOptions(roster, 1)
        .filter((o) => matchesOption(o, typed))
        .map((o) => o.code);

describe('episode options', () => {
    it('lists the season by code and name, then Extra and Discard', () => {
        const options = episodeOptions(roster, 1);
        expect(options[1].label).toBe('S01E02 · The Train Job');
        expect(options.slice(-2)).toEqual([EXTRA, DISCARD]);
    });

    it('offers numbered slots when the episode list is unavailable', () => {
        const options = episodeOptions(null, 2);
        expect(options[0]).toMatchObject({ code: 'S02E01', label: 'S02E01 · Episode 1' });
        expect(options).toHaveLength(32);
    });

    it('keeps the current choice choosable when the list does not have it', () => {
        expect(episodeOptions(roster, 1, ['s02e05', 'extra', null])[0]).toMatchObject({ code: 'S02E05' });
    });

    it('narrows by part of the name', () => {
        expect(narrowed('train')).toEqual(['S01E02']);
    });

    it.each(['s1e3', 'S01E03', '1x3', 'e3', 'ep 3', 'season 1 episode 3'])('narrows by the code typed as %s', (typed) => {
        expect(narrowed(typed)).toEqual(['S01E03']);
    });

    it('a bare number keeps the episodes that start with it', () => {
        expect(narrowed('1')).toEqual(['S01E01', 'S01E13']);
    });

    it('finds Extra and Discard by typing', () => {
        expect(narrowed('ext')).toEqual(['extra']);
        expect(narrowed('disc')).toEqual(['skip']);
    });

    it('labels a code with its name', () => {
        expect(episodeLabel('s01e02', roster)).toBe('S01E02 · The Train Job');
        expect(episodeLabel('S03E01', roster)).toBe('S03E01');
    });
});
