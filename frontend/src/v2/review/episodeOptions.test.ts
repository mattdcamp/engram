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

    it('marks an episode another disc added, by its disc', () => {
        const filed = roster.map((e, i) =>
            i === 0 ? { ...e, filed_by: [{ job_id: 7, disc_number: 1, volume_label: 'FIREFLY_D1' }] } : i === 1 ? { ...e, filed_by: [{ job_id: 8, volume_label: 'FIREFLY_D2' }] } : e,
        );
        const options = episodeOptions(filed, 1);
        expect(options[0]).toMatchObject({ code: 'S01E01', label: 'S01E01 · Serenity', note: 'in library, Disc 1' });
        expect(options[1].note).toBe('in library, FIREFLY_D2');
        expect(options[2].note).toBeUndefined();
        // The note is not searched: typing "library" finds nothing.
        expect(options.filter((o) => o.kind === 'episode' && matchesOption(o, 'library'))).toEqual([]);
    });

    it('says which other track holds an episode, before the library', () => {
        const filed = roster.map((e, i) => (i === 0 ? { ...e, filed_by: [{ job_id: 7, disc_number: 1 }] } : e));
        const options = episodeOptions(filed, 1, [], (code) => (code === 'S01E01' ? [3, 5] : []));
        expect(options[0].note).toBe('also #3, #5');
        // Without the episode list, the numbered slots are marked too.
        expect(episodeOptions(null, 1, [], (code) => (code === 'S01E02' ? [4] : []))[1].note).toBe('also #4');
    });

    it('says what the discs call an episode they number differently', () => {
        // The box opens the season with a special, so its episodes sit one higher.
        const box = new Map([
            ['S01E02', 'S01E03'],
            ['S01E03', 'S01E04'],
            ['S02E05', 'S02E06'],
        ]);
        const options = episodeOptions(roster, 1, ['S02E05'], () => [], box);
        expect(options.map((o) => o.disc)).toEqual(['disc ep 6', undefined, 'disc ep 3', 'disc ep 4', undefined, undefined, undefined]);
        // The label is unchanged, so the code and name are searched as before.
        expect(options[2].label).toBe('S01E02 · The Train Job');
        const find = (typed: string) => options.filter((o) => matchesOption(o, typed)).map((o) => o.code);
        // "d3" and "disc 3" ask for the number printed on the disc; a bare number is the library's.
        expect(find('d3')).toEqual(['S01E02']);
        expect(find('disc 4')).toEqual(['S01E03']);
        expect(find('disc ep 4')).toEqual(['S01E03']);
        expect(find('3')).toEqual(['S01E03']);
        expect(find('d1')).toEqual([]);
        // Without disc numbers nothing is added.
        expect(episodeOptions(roster, 1).every((o) => o.disc === undefined)).toBe(true);
    });

    it('labels a code with its name', () => {
        expect(episodeLabel('s01e02', roster)).toBe('S01E02 · The Train Job');
        expect(episodeLabel('S03E01', roster)).toBe('S03E01');
    });
});
