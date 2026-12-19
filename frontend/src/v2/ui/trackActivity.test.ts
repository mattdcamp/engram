import { describe, expect, it } from 'vitest';
import { ACTIVITY_PHASES, activityOf, isWorking, phaseLabel } from './trackActivity';

describe('track activity', () => {
    it('names every step the server reports', () => {
        const labels = ACTIVITY_PHASES.map((phase) => phaseLabel({ phase, percent: null }));
        expect(labels).toEqual([
            'Queued',
            'Checking fingerprint',
            'Reading subtitles',
            'Loading speech model',
            'Transcribing samples',
            'Preparing audio',
            'Extracting audio',
            'Transcribing',
            'Asking AI',
        ]);
    });

    it('adds the percent when the step has one', () => {
        expect(phaseLabel({ phase: 'sampling', percent: 40 })).toBe('Transcribing samples 40%');
        expect(phaseLabel({ phase: 'transcribing', percent: 0 })).toBe('Transcribing 0%');
        expect(phaseLabel({ phase: 'asking_ai', percent: null })).toBe('Asking AI');
    });

    it('reads the activity off a track, with what started it', () => {
        expect(activityOf({ activity: { phase: 'sampling', percent: 25, phase_elapsed_seconds: 4.5, source: 'matching' } })).toEqual({
            phase: 'sampling',
            percent: 25,
            phase_elapsed_seconds: 4.5,
            source: 'matching',
        });
        expect(activityOf({ activity: { phase: 'asking_ai' } })).toEqual({
            phase: 'asking_ai',
            percent: null,
            phase_elapsed_seconds: 0,
            source: 'ai_check',
        });
    });

    it('tells a track waiting its turn from one being worked on', () => {
        expect(isWorking({ phase: 'queued' })).toBe(false);
        expect(isWorking({ phase: 'transcribing' })).toBe(true);
        expect(isWorking(null)).toBe(false);
    });

    it('shows nothing rather than guess at a step it does not know, or when idle', () => {
        expect(activityOf({ activity: { phase: 'defragmenting', percent: 3 } })).toBeNull();
        expect(activityOf({ activity: null })).toBeNull();
        expect(activityOf({})).toBeNull();
        expect(activityOf(undefined)).toBeNull();
    });
});
