import '@testing-library/jest-dom';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { card, job, renderHome, requests, stubServer, title, type FakeRoute } from './testing';
import { STOP_CONFIRM_MS } from './StopTrack';

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const config = (on: boolean): FakeRoute => ({ path: '/api/config', body: { stop_track_enabled: on } });
const ripping = job({ id: 2, state: 'ripping', tmdb_name: 'Alien' });
const tracks = { 2: [title({ id: 20, job_id: 2, title_index: 0, state: 'ripping' }), title({ id: 21, job_id: 2, title_index: 1, state: 'pending' })] };

async function openTracks(routes: FakeRoute[], seed = { jobs: [ripping], titles: tracks }) {
    stubServer(routes);
    await renderHome(seed);
    const item = await card('Alien');
    fireEvent.click(within(item).getByRole('button', { name: /^Show \d+ tracks?$/ }));
    return item;
}

const stops = () => requests.filter((r) => r.method === 'POST' && r.path.endsWith('/stop-rip'));

describe('stopping the track being ripped', () => {
    it('takes two presses: the first arms it, the second stops and discards the track', async () => {
        const item = await openTracks([config(true), { method: 'POST', path: '/api/jobs/2/titles/20/stop-rip', body: { status: 'stopped', title_state: 'skipped' } }]);
        const stop = await within(item).findByTestId('stop-track-20');
        expect(within(item).queryByTestId('stop-track-21')).not.toBeInTheDocument();
        expect(stop).toHaveAccessibleName('Stop ripping track 1');

        fireEvent.click(stop);
        expect(stops()).toHaveLength(0);
        expect(stop).toHaveTextContent('Stop and discard?');
        expect(stop).toHaveAccessibleName('Confirm: stop ripping track 1 and discard it');

        fireEvent.click(stop);
        await waitFor(() => expect(stops()).toEqual([{ method: 'POST', path: '/api/jobs/2/titles/20/stop-rip', body: null }]));
        expect(await within(item).findByText('Stopped track 1. What was ripped of it is discarded; the rip moves on.')).toBeInTheDocument();
    });

    it('disarms by itself if the second press does not come', async () => {
        const item = await openTracks([config(true)]);
        const stop = await within(item).findByTestId('stop-track-20');
        vi.useFakeTimers();
        fireEvent.click(stop);
        expect(stop).toHaveAttribute('data-armed', 'true');
        act(() => vi.advanceTimersByTime(STOP_CONFIRM_MS));
        expect(stop).toHaveAttribute('data-armed', 'false');
        expect(stop).toHaveTextContent('Stop this track');
        vi.useRealTimers();
        fireEvent.click(stop);
        expect(stops()).toHaveLength(0);
    });

    it("shows the server's refusal", async () => {
        const item = await openTracks([
            config(true),
            { method: 'POST', path: '/api/jobs/2/titles/20/stop-rip', status: 400, body: { detail: 'That track is not being ripped right now, so there is nothing to stop.' } },
        ]);
        const stop = await within(item).findByTestId('stop-track-20');
        fireEvent.click(stop);
        fireEvent.click(stop);
        expect(await within(item).findByText(/Could not stop track 1: That track is not being ripped right now/)).toBeInTheDocument();
    });

    it('is not there with the setting off', async () => {
        const item = await openTracks([config(false)]);
        await screen.findByText('Queued to rip');
        await waitFor(() => expect(requests.some((r) => r.path === '/api/config')).toBe(true));
        await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
        expect(within(item).queryByTestId('stop-track-20')).not.toBeInTheDocument();
    });

    it('stops a re-rip of a track on a disc in review, which goes back to review', async () => {
        const item = await openTracks(
            [config(true), { method: 'POST', path: '/api/jobs/2/titles/20/stop-rip', body: { status: 'stopped', title_state: 'review' } }],
            { jobs: [job({ id: 2, state: 'review_needed', tmdb_name: 'Alien' })], titles: { 2: [title({ id: 20, job_id: 2, state: 'ripping' })] } },
        );
        const stop = await within(item).findByTestId('stop-track-20');
        fireEvent.click(stop);
        fireEvent.click(stop);
        expect(await within(item).findByText('Stopped the re-rip of track 1. It waits in review.')).toBeInTheDocument();
    });
});
