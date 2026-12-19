import { describe, expect, it } from 'vitest';
import { aiBatchLine } from './aiBatch';

const step = (phase: string, source = 'ai_check') => ({ activity: { phase, percent: null, phase_elapsed_seconds: 0, source } });

describe('the AI check progress line', () => {
    it('counts done, working and queued for the tracks asked about together', () => {
        const titles = [step('transcribing'), step('asking_ai'), step('queued'), step('queued'), { activity: null }];
        expect(aiBatchLine([1, 2, 3, 4, 5], new Set([1, 2, 3, 4]), titles)).toEqual({
            text: 'AI check: 1 of 5 done · 2 working · 2 queued',
            running: true,
        });
    });

    it('leaves out a part that is zero, and says so when all are done', () => {
        expect(aiBatchLine([1, 2], new Set([1, 2]), [step('preparing'), step('queued')])?.text).toBe('AI check: 0 of 2 done · 1 working · 1 queued');
        expect(aiBatchLine([1, 2], new Set([2]), [{ activity: null }, step('transcribing')])?.text).toBe('AI check: 1 of 2 done · 1 working');
        expect(aiBatchLine([1, 2], new Set([1, 2]), [])?.text).toBe('AI check: 0 of 2 done');
        expect(aiBatchLine([1, 2], new Set(), [])).toEqual({ text: 'AI check done: 2 tracks.', running: false });
    });

    it('after a reload, goes by what the server reports on the tracks', () => {
        expect(aiBatchLine(null, new Set(), [step('transcribing'), step('queued'), step('queued')])).toEqual({
            text: 'AI check: 1 working · 2 queued',
            running: true,
        });
    });

    it('says nothing for one track on its own, or for tracks being matched rather than checked by the AI', () => {
        expect(aiBatchLine(null, new Set(), [step('transcribing')])).toBeNull();
        expect(aiBatchLine(null, new Set(), [step('sampling', 'matching'), step('sampling', 'matching')])).toBeNull();
        expect(aiBatchLine(null, new Set(), [])).toBeNull();
    });
});
