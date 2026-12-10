import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityLabel } from './ActivityLabel';
import { activityText, formatClock } from './activityText';
import type { TitleActivity } from '../../types';

function step(overrides: Partial<TitleActivity> = {}): TitleActivity {
    return { phase: 'transcribing', percent: 37, phase_elapsed_seconds: 0, source: 'ai_check', ...overrides };
}

describe('activityText', () => {
    it('names each step with its clock', () => {
        expect(activityText(step({ phase: 'preparing', percent: null }), 12)).toBe('Preparing audio · 0:12');
        expect(activityText(step({ percent: 37 }), 102)).toBe('Transcribing 37% · 1:42');
        expect(activityText(step({ percent: null }), 102)).toBe('Transcribing · 1:42');
        expect(activityText(step({ phase: 'asking_ai', percent: null }), 8)).toBe('Asking AI · 0:08');
    });

    it('formats the clock as minutes and seconds', () => {
        expect(formatClock(0)).toBe('0:00');
        expect(formatClock(59.9)).toBe('0:59');
        expect(formatClock(3665)).toBe('61:05');
        expect(formatClock(-3)).toBe('0:00');
    });
});

describe('ActivityLabel', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
    });

    it('counts on from the time the server reported', () => {
        render(<ActivityLabel activity={step({ phase: 'asking_ai', percent: null, phase_elapsed_seconds: 5 })} />);
        expect(screen.getByTestId('title-activity')).toHaveTextContent('Asking AI · 0:05');
        act(() => {
            vi.advanceTimersByTime(3000);
        });
        expect(screen.getByTestId('title-activity')).toHaveTextContent('Asking AI · 0:08');
    });

    it('keeps the clock through a percentage update and restarts it for a new step', () => {
        const { rerender } = render(<ActivityLabel activity={step({ percent: 10, phase_elapsed_seconds: 0 })} />);
        act(() => {
            vi.advanceTimersByTime(20000);
        });
        rerender(<ActivityLabel activity={step({ percent: 11, phase_elapsed_seconds: 1 })} />);
        expect(screen.getByTestId('title-activity')).toHaveTextContent('Transcribing 11% · 0:20');

        rerender(<ActivityLabel activity={step({ phase: 'asking_ai', percent: null, phase_elapsed_seconds: 0 })} />);
        expect(screen.getByTestId('title-activity')).toHaveTextContent('Asking AI · 0:00');
    });
});
