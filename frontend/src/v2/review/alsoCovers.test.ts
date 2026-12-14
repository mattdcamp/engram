import { describe, expect, it } from 'vitest';
import type { ReviewTrack, RosterEpisode } from '../api/queries';
import { alsoCovers, coveredInLibrary } from './alsoCovers';

const roster = [1, 2, 3].map((n) => ({
    episode_code: `S01E0${n}`,
    episode_number: n,
    name: `Part ${n}`,
    assigned_title_ids: [],
    status: 'missing',
    filed_by: n === 2 ? [{ job_id: 7, disc_number: 1 }] : [],
})) as RosterEpisode[];

const track = (id: number, matched: string | null): ReviewTrack =>
    ({ title_id: id, title_index: id, state: 'review', group: 'episodes', suggested_action: 'keep', matched_episode: matched, reason: { code: 'matched', text: '', evidence: {} } }) as ReviewTrack;

describe('also covers', () => {
    it('offers the later episodes of the season, and builds the run', () => {
        const covers = alsoCovers('S01E01', roster)!;
        expect(covers.value).toBe('');
        expect(covers.options.map((o) => o.label)).toEqual(['only this episode', 'through E02 · Part 2', 'through E03 · Part 3']);
        expect(covers.codeFor('3')).toBe('S01E01-E03');
        expect(covers.codeFor('')).toBeNull();
    });

    it('shows a run as its last episode, and goes back to one episode', () => {
        const covers = alsoCovers('S01E01-E02', roster)!;
        expect(covers.value).toBe('2');
        expect(covers.codeFor('')).toBe('S01E01');
    });

    it('shows a gapped set from the matcher as matched, without rewriting it', () => {
        const covers = alsoCovers('S01E01E03', roster)!;
        expect(covers.value).toBe('as-matched');
        expect(covers.options[1]).toEqual({ value: 'as-matched', label: 'S01E01E03 (as matched)' });
        expect(covers.codeFor('as-matched')).toBeNull();
    });

    it('offers numbered episodes without the list, and nothing for a non-episode', () => {
        expect(alsoCovers('S02E29', null)!.options.map((o) => o.label)).toEqual(['only this episode', 'through E30']);
        expect(alsoCovers('extra', roster)).toBeNull();
        expect(alsoCovers(null, roster)).toBeNull();
    });
});

describe('covered in library', () => {
    it('marks a track covering an episode the library has, though nothing is at its own place', () => {
        const tracks = [track(1, 'S01E01'), track(2, 'S01E03')];
        const choices = new Map([[1, 'S01E01-E02']]);
        const { inLibrary, partly } = coveredInLibrary(new Map([[1, false], [2, false]]), tracks, choices, roster);
        expect([...inLibrary]).toEqual([[1, true], [2, false]]);
        expect([...partly]).toEqual([1]);
    });

    it('leaves single episodes to the preview, and waits for its answer', () => {
        const tracks = [track(1, 'S01E02'), track(2, 'S01E02-E03')];
        const { inLibrary, partly } = coveredInLibrary(new Map([[1, false]]), tracks, new Map(), roster);
        expect([...inLibrary]).toEqual([[1, false]]);
        expect(partly.size).toBe(0);
    });
});
