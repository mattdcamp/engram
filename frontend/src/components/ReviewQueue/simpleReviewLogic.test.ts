import { describe, expect, it } from 'vitest';
import type { DiscTitle } from '../../types';
import {
    CHOICE_DISCARD,
    choiceValue,
    episodeChoices,
    failureReason,
    groupReviewTitles,
    proceedLabel,
    proceedState,
    rowStatus,
} from './simpleReviewLogic';
import type { RosterEpisode } from './types';

const title = (id: number, state: DiscTitle['state']): DiscTitle =>
    ({
        id,
        job_id: 1,
        title_index: id,
        duration_seconds: 1320,
        file_size_bytes: 1_000_000,
        chapter_count: 5,
        is_selected: true,
        output_filename: null,
        matched_episode: null,
        match_confidence: 0,
        state,
    }) as DiscTitle;

const roster: RosterEpisode[] = [
    { episode_code: 'S01E01', episode_number: 1, name: 'Pilot' },
    { episode_code: 'S01E02', episode_number: 2, name: 'Top Banana' },
    { episode_code: 'S01E03', episode_number: 3, name: '' },
];

describe('groupReviewTitles', () => {
    it('asks for a choice on ripped tracks only', () => {
        const groups = groupReviewTitles([
            title(1, 'matched'),
            title(2, 'skipped'),
            title(3, 'review'),
            title(4, 'completed'),
            title(5, 'failed'),
            title(6, 'matching'),
        ]);
        expect(groups.decide.map((t) => t.id)).toEqual([1, 3, 6]);
        expect(groups.notRipped.map((t) => t.id)).toEqual([2]);
        expect(groups.processed.map((t) => t.id)).toEqual([4]);
        expect(groups.failed.map((t) => t.id)).toEqual([5]);
    });

    it('files a discarded track with the handled ones, not the failures', () => {
        const discarded = { ...title(7, 'failed'), matched_episode: 'skip' } as DiscTitle;
        const groups = groupReviewTitles([title(5, 'failed'), discarded]);
        expect(groups.failed.map((t) => t.id)).toEqual([5]);
        expect(groups.processed.map((t) => t.id)).toEqual([7]);
    });
});

describe('failureReason', () => {
    it('reads the server’s reason from a string or an object', () => {
        expect(failureReason(JSON.stringify({ reason: 'Ripping ended with no output file' }))).toBe(
            'Ripping ended with no output file',
        );
        expect(failureReason(JSON.stringify({ error: 'rip_stalled', message: 'Ripping stalled' }))).toBe(
            'Ripping stalled',
        );
        expect(failureReason({ reason: 'No file' } as DiscTitle['match_details'])).toBe('No file');
    });

    it('is null when there is nothing to read', () => {
        expect(failureReason(null)).toBeNull();
        expect(failureReason(undefined)).toBeNull();
        expect(failureReason('not json')).toBeNull();
        expect(failureReason(JSON.stringify({ score: 0.4 }))).toBeNull();
    });
});

describe('rowStatus and proceedState', () => {
    const decide = [title(1, 'matched'), title(2, 'review'), title(3, 'review')];

    it('is not ready while a ripped track has no choice', () => {
        const state = proceedState(decide, { 1: 'S01E01', 2: 'extra' }, new Set());
        expect(state).toEqual({ remaining: 1, conflicts: 0, ready: false });
        expect(proceedLabel(state, decide.length)).toBe('Choose 1 more');
    });

    it('is not ready while two tracks claim one episode', () => {
        const collisions = new Set(['S01E01']);
        expect(rowStatus('S01E01', collisions)).toBe('conflict');
        const state = proceedState(decide, { 1: 'S01E01', 2: 'S01E01', 3: 'skip' }, collisions);
        expect(state).toEqual({ remaining: 0, conflicts: 2, ready: false });
        expect(proceedLabel(state, decide.length)).toBe('Fix the conflict');
    });

    it('is ready once every ripped track has a choice, an extra or a discard included', () => {
        const state = proceedState(decide, { 1: 'S01E01', 2: 'extra', 3: 'skip' }, new Set());
        expect(state.ready).toBe(true);
        expect(proceedLabel(state, decide.length)).toBe('Proceed');
    });

    it('has nothing to proceed with when no ripped track is listed', () => {
        const state = proceedState([], {}, new Set());
        expect(state.ready).toBe(false);
        expect(proceedLabel(state, 0)).toBe('Nothing to file');
    });
});

describe('choiceValue', () => {
    it('shows a staged discard as Discard, and an empty selection as no choice', () => {
        expect(choiceValue('skip')).toBe(CHOICE_DISCARD);
        expect(choiceValue(undefined)).toBe('');
        expect(choiceValue('extra')).toBe('extra');
        expect(choiceValue('S01E02')).toBe('S01E02');
    });
});

describe('episodeChoices', () => {
    const none = () => [];

    it('lists the roster by code and name', () => {
        const choices = episodeChoices({ episodes: roster, season: 1, selection: undefined, takenBy: none });
        expect(choices).toEqual([
            { value: 'S01E01', label: 'S01E01 · Pilot' },
            { value: 'S01E02', label: 'S01E02 · Top Banana' },
            { value: 'S01E03', label: 'S01E03' },
        ]);
    });

    it('says which other track already holds an episode', () => {
        const choices = episodeChoices({
            episodes: roster,
            season: 1,
            selection: undefined,
            takenBy: (code) => (code === 'S01E02' ? [4, 7] : []),
        });
        expect(choices[1].label).toBe('S01E02 · Top Banana (also #4, #7)');
        expect(choices[0].label).toBe('S01E01 · Pilot');
    });

    it('falls back to numbered slots when there is no roster', () => {
        const choices = episodeChoices({ episodes: [], season: 2, selection: undefined, takenBy: none });
        expect(choices[0]).toEqual({ value: 'S02E01', label: 'S02E01' });
        expect(choices.length).toBeGreaterThan(1);
    });

    it('lists a selection the roster does not hold, so the picker can show it', () => {
        const combined = episodeChoices({ episodes: roster, season: 1, selection: 'S01E01-E02', takenBy: none });
        expect(combined[0]).toEqual({ value: 'S01E01-E02', label: 'S01E01-E02 · several episodes' });
        expect(combined).toHaveLength(roster.length + 1);

        const plain = episodeChoices({ episodes: roster, season: 1, selection: 'S01E02', takenBy: none });
        expect(plain).toHaveLength(roster.length);
        const pseudo = episodeChoices({ episodes: roster, season: 1, selection: 'extra', takenBy: none });
        expect(pseudo).toHaveLength(roster.length);
    });
});
