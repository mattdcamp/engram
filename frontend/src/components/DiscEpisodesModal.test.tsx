import '@testing-library/jest-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DiscEpisodesModal from './DiscEpisodesModal';
import type { Job } from '../types';

function makeJob(overrides: Partial<Job> = {}): Job {
    return {
        id: 33,
        drive_id: 'E:',
        volume_label: 'BSG_S1_D2',
        content_type: 'tv',
        state: 'ripping',
        current_speed: '',
        eta_seconds: 0,
        progress_percent: 0,
        current_title: 0,
        total_titles: 0,
        error_message: null,
        detected_title: 'Battlestar Galactica',
        detected_season: 1,
        tmdb_id: 1972,
        ...overrides,
    };
}

function mockFetch(response: Partial<Response> = { ok: true, status: 200 }) {
    const fetchMock = vi.fn().mockResolvedValue(response as Response);
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

const calls = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([url, init]) => [String(url), JSON.parse(init.body)]);

afterEach(() => vi.unstubAllGlobals());

describe('DiscEpisodesModal', () => {
    it('saves the range for the current season without re-identifying', async () => {
        const user = userEvent.setup();
        const fetchMock = mockFetch();
        const onClose = vi.fn();
        render(<DiscEpisodesModal job={makeJob()} onClose={onClose} />);

        await user.type(screen.getByLabelText('First episode'), '5');
        await user.type(screen.getByLabelText('Last episode'), '8');
        await user.click(screen.getByTestId('disc-episodes-save'));

        await waitFor(() => expect(onClose).toHaveBeenCalled());
        expect(calls(fetchMock)).toEqual([['/api/jobs/33/disc-episodes', { first: 5, last: 8 }]]);
    });

    it('changes the season first when it was edited, specials included', async () => {
        const user = userEvent.setup();
        const fetchMock = mockFetch();
        render(<DiscEpisodesModal job={makeJob()} onClose={vi.fn()} />);

        await user.clear(screen.getByLabelText('Season'));
        await user.type(screen.getByLabelText('Season'), '0');
        await user.type(screen.getByLabelText('First episode'), '1');
        await user.click(screen.getByTestId('disc-episodes-save'));

        await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        const [reidentify, range] = calls(fetchMock);
        expect(reidentify[0]).toBe('/api/jobs/33/re-identify');
        expect(reidentify[1]).toMatchObject({ season: 0, content_type: 'tv', tmdb_id: 1972 });
        // A blank last episode means just the one.
        expect(range).toEqual(['/api/jobs/33/disc-episodes', { first: 1, last: 1 }]);
    });

    it('refuses a backwards range without calling the server', async () => {
        const user = userEvent.setup();
        const fetchMock = mockFetch();
        render(<DiscEpisodesModal job={makeJob()} onClose={vi.fn()} />);

        await user.type(screen.getByLabelText('First episode'), '8');
        await user.type(screen.getByLabelText('Last episode'), '5');
        await user.click(screen.getByTestId('disc-episodes-save'));

        expect(screen.getByTestId('disc-episodes-error')).toHaveTextContent(/before the first/i);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('shows the server reason when it refuses', async () => {
        const user = userEvent.setup();
        mockFetch({
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: () => Promise.resolve(JSON.stringify({ detail: 'The job has finished' })),
        });
        render(<DiscEpisodesModal job={makeJob()} onClose={vi.fn()} />);

        await user.type(screen.getByLabelText('First episode'), '1');
        await user.click(screen.getByTestId('disc-episodes-save'));

        expect(await screen.findByTestId('disc-episodes-error')).toHaveTextContent('The job has finished');
    });

    it('prefills a saved range and clears it', async () => {
        const user = userEvent.setup();
        const fetchMock = mockFetch();
        render(<DiscEpisodesModal job={makeJob({ disc_episodes_json: '[5, 6, 7, 8]' })} onClose={vi.fn()} />);

        expect(screen.getByLabelText('First episode')).toHaveValue(5);
        expect(screen.getByLabelText('Last episode')).toHaveValue(8);
        await user.click(screen.getByTestId('disc-episodes-clear'));

        await waitFor(() =>
            expect(calls(fetchMock)).toEqual([['/api/jobs/33/disc-episodes', { first: null, last: null }]]),
        );
    });

    it('locks the season where re-identify is not accepted', () => {
        mockFetch();
        render(<DiscEpisodesModal job={makeJob({ state: 'matching' })} onClose={vi.fn()} />);
        expect(screen.getByLabelText('Season')).toBeDisabled();
    });
});
