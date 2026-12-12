import '@testing-library/jest-dom';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Job } from '../api/queries';
import { JobStatus } from './JobStatus';

const job = (extra: Partial<Job>) =>
    ({ id: 1, state: 'ripping', progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 1, error_message: null, ...extra }) as Job;

describe('JobStatus', () => {
    it('shows the track, percent, speed and time left while ripping', () => {
        const { container } = render(
            <JobStatus job={job({ progress_percent: 52.4, current_speed: '24.1 MB/s', eta_seconds: 250, current_title: 3, total_titles: 8 })} />,
        );
        expect(container).toHaveTextContent('Ripping · track 3 of 8 · 52% · 24.1 MB/s · 4 min left');
    });

    it('says why a disc failed', () => {
        const { container } = render(<JobStatus job={job({ state: 'failed', error_message: 'MakeMKV could not read the disc' })} />);
        expect(container).toHaveTextContent('Failed');
        expect(container).toHaveTextContent('MakeMKV could not read the disc');
    });

    it('warns when a working disc has stopped making progress', () => {
        const { container } = render(<JobStatus job={job({ state: 'matching', looks_stuck: true, stalled_for_seconds: 600 })} />);
        expect(container).toHaveTextContent('No progress for 10 min. It may be stuck.');
    });

    it('draws the bar at the known figure straight away', () => {
        const { getByRole } = render(<JobStatus job={job({ progress_percent: 52.4 })} />);
        const bar = getByRole('progressbar');
        expect(bar).toHaveAttribute('aria-valuenow', '52');
        expect((bar.firstElementChild as HTMLElement).style.width).toBe('52.4%');
    });

    it('shows a barber pole, not an empty bar, while there is no figure', () => {
        const { getByRole } = render(<JobStatus job={job({ state: 'matching', progress_percent: 0 })} />);
        const bar = getByRole('progressbar');
        expect(bar).not.toHaveAttribute('aria-valuenow');
        expect(bar.querySelector('[data-indeterminate]')).not.toBeNull();
    });

    it('shows no progress bar once filed', () => {
        const { container, queryByRole } = render(<JobStatus job={job({ state: 'completed', progress_percent: 100 })} />);
        expect(container).toHaveTextContent('In library');
        expect(queryByRole('progressbar')).toBeNull();
    });
});
