import { describe, expect, it } from 'vitest';
import { keepLiveFields } from '../api/dashboard';
import { driveStates } from './driveState';
import { autoSkipSummary, canStop, canUnskip, episodeLabel, inLibrary, needsYou, phaseOf, promptKind, skipNote, trackError, trackName, trackProgress } from './discPhase';
import { job, title } from './testing';

const HOLD = 'Holding before the rip. Skip the tracks you don\'t want, then start the rip.';

describe('phaseOf', () => {
    it('tells a held rip from a review once the tracks show nothing was ripped', () => {
        const held = job({ state: 'review_needed', review_reason: HOLD });
        expect(phaseOf(held, [title({ state: 'pending' }), title({ state: 'skipped' })])).toBe('held');
        expect(phaseOf(held, [title({ state: 'completed', output_filename: 'a.mkv' })])).toBe('review');
        expect(phaseOf(held, undefined)).toBe('held');
    });

    it('a question about the title wins over the job state while ripping or in review', () => {
        expect(phaseOf(job({ state: 'ripping', identity_prompt_json: '{"kind":"season"}' }), [])).toBe('needs-name');
        expect(phaseOf(job({ state: 'matching', identity_prompt_json: '{"kind":"season"}' }), [])).toBe('matching');
        expect(phaseOf(job({ state: 'ripping', identity_prompt_json: '{bad json' }), [])).toBe('ripping');
    });
});

describe('promptKind and needsYou', () => {
    it('reads the legacy review reasons', () => {
        expect(promptKind(job({ state: 'review_needed', review_reason: 'Disc label unreadable' }))).toBe('name');
        expect(promptKind(job({ state: 'review_needed', review_reason: 'Please select a season' }))).toBe('season');
        expect(promptKind(job({ state: 'review_needed', review_reason: 'Low confidence' }))).toBeNull();
    });

    it('counts reviews and open questions, not working discs', () => {
        expect(needsYou(job({ state: 'review_needed' }))).toBe(true);
        expect(needsYou(job({ state: 'ripping', identity_prompt_json: '{"kind":"name"}' }))).toBe(true);
        expect(needsYou(job({ state: 'ripping' }))).toBe(false);
    });
});

describe('tracks', () => {
    it('explains skips, and only while skipped', () => {
        const details = JSON.stringify({ auto_skipped: true, duplicate_of: 3 });
        expect(skipNote(title({ state: 'skipped', match_details: details }))).toEqual({ kind: 'auto', reason: 'Same video as track 3' });
        expect(skipNote(title({ state: 'pending', match_details: details }))).toBeNull();
        expect(skipNote(title({ state: 'skipped', match_details: JSON.stringify({ stopped: true }) }))?.kind).toBe('stopped');
        expect(skipNote(title({ state: 'skipped' }))?.kind).toBe('user');
    });

    it('sums up auto-skips', () => {
        const short = title({ state: 'skipped', match_details: JSON.stringify({ auto_skipped: true }) });
        expect(autoSkipSummary([short, short])).toBe(
            'Engram skipped 2 tracks before the rip: Too short to be an episode (2). Un-skip any you want ripped.',
        );
        expect(autoSkipSummary([title({})])).toBeNull();
        // No invitation once the skips can no longer be taken back.
        expect(autoSkipSummary([short], false)).toBe('Engram skipped 1 track before the rip: Too short to be an episode.');
    });

    it('offers un-skip only while the rip can still reach the track', () => {
        const auto = title({ state: 'skipped', match_details: JSON.stringify({ auto_skipped: true, reason: 'Too short' }) });
        const beforeTheRip = title({ state: 'skipped', match_details: JSON.stringify({ reason: 'Skipped by user', skipped: true }) });
        const duringTheRip = title({ state: 'skipped', match_details: JSON.stringify({ reason: 'Skipped by user', skipped: true, during_rip: true }) });
        const stopped = title({ state: 'skipped', match_details: JSON.stringify({ skipped: true, stopped: true }) });
        // Before the rip: every skip can be taken back.
        for (const t of [auto, beforeTheRip]) {
            expect(canUnskip(job({ state: 'identifying' }), t)).toBe(true);
            expect(canUnskip(job({ state: 'review_needed', review_reason: HOLD }), t, true)).toBe(true);
        }
        // During the rip: only a skip made during it. The rip was never given the others.
        expect(canUnskip(job({ state: 'ripping' }), duringTheRip, false)).toBe(true);
        expect(canUnskip(job({ state: 'ripping' }), auto, false)).toBe(false);
        expect(canUnskip(job({ state: 'ripping' }), beforeTheRip, false)).toBe(false);
        expect(canUnskip(job({ state: 'ripping' }), stopped, false)).toBe(false);
        // Ripping, but its commands are not running yet (nothing ripped): still open.
        expect(canUnskip(job({ state: 'ripping' }), auto, true)).toBe(true);
        // After the rip, in review or later: never.
        for (const state of ['review_needed', 'matching', 'organizing', 'completed', 'failed'] as const) {
            expect(canUnskip(job({ state }), duringTheRip, false)).toBe(false);
            expect(canUnskip(job({ state }), auto, false)).toBe(false);
        }
    });

    it('says why a track failed: live text first, then the stored reason', () => {
        expect(trackError(title({ state: 'failed', error_message: 'Read error' }))).toBe('Read error');
        expect(trackError(title({ state: 'failed', match_details: JSON.stringify({ reason: 'No file produced' }) }))).toBe('No file produced');
        expect(trackError(title({ state: 'review', match_details: JSON.stringify({ error: 'rip_ejected' }) }))).toBe(
            'The rip of this track did not finish.',
        );
        expect(trackError(title({ state: 'matched' }))).toBeNull();
    });

    it('has a figure only when there is one', () => {
        expect(trackProgress(title({ state: 'ripping', actual_size_bytes: 1, expected_size_bytes: 4 }))).toBe(25);
        expect(trackProgress(title({ state: 'ripping' }))).toBeNull();
        expect(trackProgress(title({ state: 'matching', match_progress: 0 }))).toBeNull();
        expect(trackProgress(title({ state: 'matching', match_progress: 60 }))).toBe(60);
    });

    it('names a track by its episode code and name', () => {
        const names = new Map([
            ['S01E03', 'Bushwhacked'],
            ['S01E04', 'Shindig'],
        ]);
        expect(episodeLabel('S01E03', names)).toBe('S01E03 · Bushwhacked');
        expect(episodeLabel('S01E03-E04', names)).toBe('S01E03-E04 · Bushwhacked / Shindig');
        expect(episodeLabel('S02E01', names)).toBe('S02E01');
        expect(trackName(title({ title_index: 4 }), names)).toBe('Track 5');
        expect(trackName(title({ organized_to: '/lib/Heat (1995)/Heat (1995).mkv' }), names)).toBe('Heat (1995)');
    });
});

describe('keepLiveFields', () => {
    it('keeps live progress across a refetch while the track stays in the same state', () => {
        const before = [title({ id: 1, state: 'ripping', actual_size_bytes: 9 }), title({ id: 2, state: 'ripping', actual_size_bytes: 5 })];
        const after = [title({ id: 1, state: 'ripping' }), title({ id: 2, state: 'queued' })];
        const merged = keepLiveFields(before, after) as ReturnType<typeof title>[];
        expect(merged[0].actual_size_bytes).toBe(9);
        expect(merged[1].actual_size_bytes).toBeUndefined();
    });
});

describe('driveStates', () => {
    it('tells reading, waiting, done, failed and empty drives apart, newest disc per drive', () => {
        const states = driveStates(
            [
                job({ id: 1, state: 'completed', drive_id: 'E:' }),
                job({ id: 2, state: 'ripping', drive_id: 'E:' }),
                job({ id: 3, state: 'organizing', drive_id: 'F:' }),
                job({ id: 4, state: 'review_needed', drive_id: 'G:', review_reason: HOLD }),
                job({ id: 5, state: 'failed', drive_id: 'H:' }),
                job({ id: 6, state: 'ripping', drive_id: 'import' }),
            ],
            ['E:', 'I:'],
            {},
        );
        expect(states.map((d) => [d.driveId, d.status])).toEqual([
            ['E:', 'reading'],
            ['F:', 'done'],
            ['G:', 'waiting'],
            ['H:', 'failed'],
            ['I:', 'empty'],
        ]);
    });

    it('a post-rip review has finished with the disc', () => {
        const [drive] = driveStates([job({ id: 1, state: 'review_needed', drive_id: 'E:', review_reason: 'Low confidence' })], [], {});
        expect(drive.status).toBe('done');
    });
});

describe('tracks already in the library', () => {
    const details = JSON.stringify({ auto_skipped: true, reason: 'Already in the library: S01E02 (from job 78)', already_in_library: { episode: 'S01E02', job_id: 78 } });
    const skipped = title({ state: 'skipped', match_details: details });

    it('reads the evidence, only while skipped', () => {
        expect(inLibrary(skipped)).toEqual({ episode: 'S01E02', jobId: 78 });
        expect(inLibrary(title({ state: 'pending', match_details: details }))).toBeNull();
        expect(skipNote(skipped)).toEqual({ kind: 'library', reason: 'Already in the library: S01E02' });
    });

    it('Rip anyway only while nothing has been ripped', () => {
        expect(canUnskip(job({ state: 'review_needed', review_reason: HOLD }), skipped)).toBe(true);
        expect(canUnskip(job({ state: 'review_needed' }), skipped, false)).toBe(false);
        expect(canUnskip(job({ state: 'ripping' }), skipped)).toBe(false);
        expect(canUnskip(job({ state: 'completed' }), skipped)).toBe(false);
        // A skip made during the rip keeps its un-skip while ripping.
        expect(canUnskip(job({ state: 'ripping' }), title({ state: 'skipped', match_details: JSON.stringify({ during_rip: true }) }), false)).toBe(true);
    });
});

describe('canStop', () => {
    it('is only the track being ripped, on a job that has not finished', () => {
        expect(canStop(job({ state: 'ripping' }), title({ state: 'ripping' }))).toBe(true);
        // A re-rip runs while the disc waits in review.
        expect(canStop(job({ state: 'review_needed' }), title({ state: 'ripping' }))).toBe(true);
        expect(canStop(job({ state: 'ripping' }), title({ state: 'pending' }))).toBe(false);
        expect(canStop(job({ state: 'failed' }), title({ state: 'ripping' }))).toBe(false);
    });
});
