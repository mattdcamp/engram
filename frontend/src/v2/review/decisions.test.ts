import { describe, expect, it } from 'vitest';
import type { ReviewPlan, ReviewTrack } from '../api/queries';
import { movieFeature, movieLabel, suggestedCode, tvAction } from './decisions';

const track = (id: number, extra: Partial<ReviewTrack>): ReviewTrack => ({
    title_id: id,
    title_index: id,
    duration_seconds: 1320,
    state: 'review',
    group: 'episodes',
    suggested_action: 'keep',
    reason: { code: 'matched', text: '', evidence: {} },
    matched_episode: null,
    match_confidence: 0.9,
    video_resolution: null,
    is_extra: false,
    ...extra,
});

const plan = (tracks: ReviewTrack[], extra: Partial<ReviewPlan> = {}): ReviewPlan => ({
    job_id: 1,
    content_type: 'tv',
    job_state: 'review_needed',
    review_reason: null,
    extras_policy: 'keep',
    groups: [],
    tracks,
    blockers: [],
    primary_action: { code: 'file_episodes', label: '', enabled: true, title_id: null, requires_confirmation: false, keeps_extras: 0, deletes_rips: 0, },
    ...extra,
});

const keep = (id: number, episode: string, state = 'review') => track(id, { matched_episode: episode, state });
const guess = (id: number, episode: string) =>
    track(id, { matched_episode: episode, suggested_action: 'assign', match_confidence: 0.4 });

describe('suggestedCode', () => {
    it("takes the server's suggestion, or none where it needs you", () => {
        expect(suggestedCode(keep(1, 'S01E01'))).toBe('S01E01');
        expect(suggestedCode(track(2, { suggested_action: 'extra', group: 'extras' }))).toBe('extra');
        expect(suggestedCode(track(3, { suggested_action: 'discard' }))).toBe('skip');
        expect(suggestedCode(guess(4, 'S01E04'))).toBeNull();
    });
});

describe('tvAction', () => {
    it('asks for the tracks still needing an episode', () => {
        const action = tvAction(plan([keep(1, 'S01E01'), guess(2, 'S01E02'), guess(3, 'S01E03')]), new Map());
        expect(action).toMatchObject({ label: 'Choose 2 more', enabled: false });
    });

    it('files every track awaiting review once each has a decision', () => {
        const tracks = [
            keep(1, 'S01E01'),
            guess(2, 'S01E02'),
            track(3, { group: 'extras', suggested_action: 'extra' }),
            track(4, { group: 'extras', suggested_action: 'discard' }),
            keep(5, 'S01E03', 'matched'),
        ];
        const action = tvAction(plan(tracks), new Map([[2, 'S01E02']]));
        expect(action.label).toBe('File 3 episodes and 1 extra');
        expect(action.enabled).toBe(true);
        // Matched #5 is already settled, so it isn't resent.
        expect(action.decisions).toEqual([
            { title_id: 1, episode_code: 'S01E01' },
            { title_id: 2, episode_code: 'S01E02' },
            { title_id: 3, episode_code: 'extra' },
            { title_id: 4, episode_code: 'skip' },
        ]);
    });

    it('resends a matched track only when the reviewer changed it', () => {
        const action = tvAction(plan([keep(1, 'S01E01'), keep(5, 'S01E03', 'matched')]), new Map([[5, 'S01E04']]));
        expect(action.decisions).toContainEqual({ title_id: 5, episode_code: 'S01E04' });
    });

    it('stops two tracks being filed as the same episode', () => {
        const action = tvAction(plan([keep(1, 'S01E01'), guess(2, 'S01E02')]), new Map([[2, 's01e01']]));
        expect(action).toMatchObject({ label: 'Two tracks have the same episode', enabled: false });
        expect([...action.conflicts]).toEqual([1, 2]);
    });

    it('waits while tracks are still ripping or matching', () => {
        const blockers = [{ code: 'in_progress' as const, text: '1 track still matching', count: 1 }];
        expect(tvAction(plan([keep(1, 'S01E01')], { blockers }), new Map()).enabled).toBe(false);
    });
});

describe('movie', () => {
    const movie = plan(
        [
            track(10, { title_index: 0, group: 'features', suggested_action: 'feature' }),
            track(11, { title_index: 3, group: 'features', suggested_action: 'discard' }),
            track(12, { title_index: 5, group: 'extras', suggested_action: 'discard' }),
        ],
        {
            content_type: 'movie',
            primary_action: { code: 'file_movie', label: '', enabled: true, title_id: 10, requires_confirmation: false, keeps_extras: 0, deletes_rips: 0, },
        },
    );

    it("files the server's pick unless the reviewer picks another cut", () => {
        expect(movieLabel(movie, movieFeature(movie, null)!)).toBe('File #0 as the movie, skip 2 others');
        expect(movieLabel(movie, movieFeature(movie, 11)!)).toBe('File #3 as the movie, skip 2 others');
    });
});
