import { describe, expect, it } from 'vitest';
import type { ReviewPlan, ReviewTrack } from '../api/queries';
import { alreadyThere, decidedCode, movieFeature, movieLabel, sureApproval, suggestedCode, tvAction } from './decisions';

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
    sources: [],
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
    identity_sources: [],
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
        expect(action.label).toBe('Add 3 episodes and 1 extra to the library, discard 1 track');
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

    it('confirms the matches of a disc that was only held for a look', () => {
        const action = tvAction(plan([keep(1, 'S01E01', 'matched'), keep(2, 'S01E02', 'matched')]), new Map());
        expect(action).toMatchObject({ label: 'Add 2 episodes to the library', enabled: true });
        expect(action.decisions).toHaveLength(2);
    });

    it('lets a matched extra be changed', () => {
        const extra = track(3, { group: 'extras', suggested_action: 'extra', state: 'matched' });
        const action = tvAction(plan([keep(1, 'S01E01'), extra]), new Map([[3, 'S01E02']]));
        expect(action.label).toBe('Add 2 episodes to the library');
        expect(action.decisions).toContainEqual({ title_id: 3, episode_code: 'S01E02' });
    });

    it('leaves a failed rip out, so the rest can be filed', () => {
        const failed = track(4, { suggested_action: 'rerip', state: 'review', group: 'failed' });
        const action = tvAction(plan([keep(1, 'S01E01'), failed]), new Map());
        expect(action).toMatchObject({ label: 'Add 1 episode to the library', enabled: true });
        expect(action.decisions).toEqual([{ title_id: 1, episode_code: 'S01E01' }]);
    });

    it('skips an episode already in the library unless told to replace or keep both', () => {
        const inLibrary = track(2, { matched_episode: 'S01E02', suggested_action: 'resolve', group: 'episodes' });
        const tracks = [keep(1, 'S01E01'), inLibrary];
        const byDefault = tvAction(plan(tracks), new Map());
        expect(byDefault).toMatchObject({ label: 'Add 1 episode to the library, skip 1 already there', enabled: true });
        expect(byDefault.decisions).toContainEqual({ title_id: 2, episode_code: 'S01E02', conflict_resolution: 'skip' });
        const action = tvAction(plan(tracks), new Map(), new Map([[2, 'overwrite' as const]]));
        expect(action.enabled).toBe(true);
        expect(action.decisions).toContainEqual({ title_id: 2, episode_code: 'S01E02', conflict_resolution: 'overwrite' });
    });

    it('knows an episode is in the library before anything was sent, from the destination preview', () => {
        // A disc held for a look: all three matched, two of them already in the library.
        const tracks = [keep(1, 'S01E09', 'matched'), keep(2, 'S01E08', 'matched'), keep(4, 'S01E07', 'matched')];
        const there = new Map([
            [1, true],
            [2, true],
            [4, false],
        ]);
        // The duplicates are skipped by default; pressing the button is still what commits it.
        const action = tvAction(plan(tracks), new Map(), new Map(), there);
        expect(action).toMatchObject({ label: 'Add 1 episode to the library, skip 2 already there', enabled: true });
        // The untouched match is added by the server with the rest; the skips are what is sent.
        expect(action.decisions).toEqual([
            { title_id: 1, episode_code: 'S01E09', conflict_resolution: 'skip' },
            { title_id: 2, episode_code: 'S01E08', conflict_resolution: 'skip' },
        ]);
    });

    it('says when a press replaces a copy in the library or only skips', () => {
        const tracks = [keep(1, 'S01E09', 'matched'), keep(2, 'S01E08', 'matched')];
        const there = new Map([
            [1, true],
            [2, true],
        ]);
        const mixed = new Map([
            [1, 'overwrite' as const],
            [2, 'skip' as const],
        ]);
        expect(tvAction(plan(tracks), new Map(), mixed, there).label).toBe(
            'Add 1 episode to the library, replace 1 already there, skip 1 already there',
        );
        const both = new Map([
            [1, 'skip' as const],
            [2, 'skip' as const],
        ]);
        expect(tvAction(plan(tracks), new Map(), both, there)).toMatchObject({ label: 'Skip 2 already there', enabled: true });
    });

    it('a skipped track gives up its episode, so another track can have it', () => {
        const tracks = [keep(1, 'S01E08', 'matched'), keep(2, 'S01E08', 'matched')];
        const there = new Map([
            [1, true],
            [2, true],
        ]);
        const keepBoth = new Map([[1, 'rename' as const], [2, 'rename' as const]]);
        expect(tvAction(plan(tracks), new Map(), keepBoth, there).conflicts.size).toBe(2);
        const action = tvAction(plan(tracks), new Map(), new Map([[2, 'rename' as const]]), there);
        expect(action.conflicts.size).toBe(0);
        expect(action.enabled).toBe(true);
        expect(decidedCode(tracks[0], new Map(), new Map(), there)).toBe('skip');
    });

    it('an answer only applies while the episode is still in the library', () => {
        const bounced = track(2, { matched_episode: 'S01E02', suggested_action: 'resolve' });
        expect(alreadyThere(bounced, 'S01E02')).toBe(true);
        // Moved to a free episode: nothing to answer, and an old "skip" no longer discards it.
        expect(alreadyThere(bounced, 'S01E05', new Map([[2, false]]))).toBe(false);
        const action = tvAction(plan([bounced]), new Map([[2, 'S01E05']]), new Map([[2, 'skip' as const]]), new Map([[2, false]]));
        expect(action).toMatchObject({ label: 'Add 1 episode to the library', enabled: true });
        expect(action.decisions).toEqual([{ title_id: 2, episode_code: 'S01E05' }]);
        expect(alreadyThere(track(3, { suggested_action: 'extra' }), 'extra', new Map([[3, true]]))).toBe(false);
    });

    it('a double episode claims both of its episodes', () => {
        const action = tvAction(plan([keep(1, 'S01E01E02'), keep(2, 'S01E02')]), new Map());
        expect(action).toMatchObject({ label: 'Two tracks have the same episode', enabled: false });
    });

    it('a run of episodes claims every one, the middle ones too', () => {
        const action = tvAction(plan([keep(1, 'S01E01'), guess(2, 'S01E04')]), new Map([[1, 'S01E01-E03'], [2, 'S01E02']]));
        expect(action).toMatchObject({ label: 'Two tracks have the same episode', enabled: false });
        expect([...action.conflicts]).toEqual([1, 2]);
    });

    it('counts every episode a track covers in the label, and sends its code as is', () => {
        const action = tvAction(plan([keep(1, 'S01E01'), guess(2, 'S01E03')]), new Map([[1, 'S01E01-E02'], [2, 'S01E03']]));
        expect(action).toMatchObject({ label: 'Add 3 episodes to the library', enabled: true });
        expect(action.decisions).toEqual([
            { title_id: 1, episode_code: 'S01E01-E02' },
            { title_id: 2, episode_code: 'S01E03' },
        ]);
    });

    it('skips a double episode whose episode is in the library, unless told otherwise', () => {
        const tracks = [keep(1, 'S01E01')];
        const choices = new Map([[1, 'S01E01-E02']]);
        const there = new Map([[1, true]]);
        expect(tvAction(plan(tracks), choices, new Map(), there)).toMatchObject({
            label: 'Skip 1 already there',
            decisions: [{ title_id: 1, episode_code: 'S01E01-E02', conflict_resolution: 'skip' }],
        });
        expect(tvAction(plan(tracks), choices, new Map([[1, 'rename']]), there).decisions).toEqual([
            { title_id: 1, episode_code: 'S01E01-E02', conflict_resolution: 'rename' },
        ]);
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

describe('sureApproval', () => {
    it('approves a TV disc whose every track was matched with confidence', () => {
        const matched = (id: number, code: string) =>
            track(id, { matched_episode: code, reason: { code: 'matched', text: '', evidence: {} } });
        expect(sureApproval(plan([matched(1, 'S01E01'), matched(2, 'S01E02')]))).toEqual({
            kind: 'tv',
            body: { decisions: [{ title_id: 1, episode_code: 'S01E01' }, { title_id: 2, episode_code: 'S01E02' }] },
        });
    });

    it('skips what the library already has when it is told', () => {
        const tracks = [keep(1, 'S01E01', 'matched'), keep(2, 'S01E02', 'matched')];
        const approval = sureApproval(plan(tracks), new Map([[1, true], [2, false]]));
        expect(approval).toEqual({
            kind: 'tv',
            body: { decisions: [{ title_id: 1, episode_code: 'S01E01', conflict_resolution: 'skip' }] },
        });
    });

    it('leaves a disc with a blocker, a doubtful match or two cuts to a person', () => {
        const blockers = [{ code: 'runtime_mismatch' as const, text: '', count: 0 }];
        const sure = track(1, { matched_episode: 'S01E01', reason: { code: 'matched', text: '', evidence: {} } });
        const doubtful = track(2, { matched_episode: 'S01E02', reason: { code: 'low_confidence', text: '', evidence: {} } });
        expect(sureApproval(plan([sure], { blockers }))).toBeNull();
        expect(sureApproval(plan([sure, doubtful]))).toBeNull();
        const cut = (id: number) => track(id, { group: 'features', suggested_action: 'feature' });
        const movie = { content_type: 'movie', primary_action: { code: 'file_movie' as const, label: '', enabled: true, title_id: 1, requires_confirmation: true, keeps_extras: 0, deletes_rips: 0 } };
        expect(sureApproval(plan([cut(1), cut(2)], movie))).toBeNull();
        expect(sureApproval(plan([cut(1)], movie))).toEqual({ kind: 'movie', body: { title_id: 1 } });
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
            primary_action: { code: 'file_movie', label: 'Add #0 to the library as the movie, delete 2 other rips', enabled: true, title_id: 10, requires_confirmation: false, keeps_extras: 0, deletes_rips: 0, },
        },
    );

    it("files the server's pick unless the reviewer picks another cut", () => {
        expect(movieLabel(movie, movieFeature(movie, null)!)).toBe('Add #0 to the library as the movie, delete 2 other rips');
        expect(movieLabel(movie, movieFeature(movie, 11)!)).toBe('Add #3 to the library as the movie, delete 2 other rips');
    });
});
