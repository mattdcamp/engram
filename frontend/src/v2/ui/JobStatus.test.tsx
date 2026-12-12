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

    it('shows no progress bar once filed', () => {
        const { container } = render(<JobStatus job={job({ state: 'completed', progress_percent: 100 })} />);
        expect(container).toHaveTextContent('Filed');
        expect(container.querySelector('[aria-hidden]')).toBeNull();
    });
});
