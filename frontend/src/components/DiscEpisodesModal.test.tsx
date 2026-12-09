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

const NO_ROSTER = { available: false, season_number: null, show_id: null, episodes: [], reason: 'Not found' };

/**
 * A season roster for the requested ?season=N with episodes E01..E<count>.
 * `extra` adds fields per episode number (filed_by, status).
 */
function rosterOf(count: number, extra: Record<number, object> = {}) {
    return (url: string) => {
        const season = Number(new URL(url, 'http://x').searchParams.get('season'));
        return {
            available: true,
            season_number: season,
            show_id: 1972,
            reason: null,
            episodes: Array.from({ length: count }, (_, i) => ({
                episode_code: `S${String(season).padStart(2, '0')}E${String(i + 1).padStart(2, '0')}`,
                episode_number: i + 1,
                name: `Episode ${i + 1}`,
                ...extra[i + 1],
            })),
        };
    };
}

/** Writes answer with `response`; season-roster lookups answer with `roster`. */
function mockFetch(
    response: Partial<Response> = { ok: true, status: 200 },
    roster: object | ((url: string) => object) = NO_ROSTER,
) {
    const fetchMock = vi.fn((url: string) => {
        if (String(url).includes('/season-roster')) {
            const body = typeof roster === 'function' ? roster(String(url)) : roster;
            return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) } as Response);
        }
        return Promise.resolve(response as Response);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

/** The writes (re-identify, disc-episodes) sent, without the roster lookups. */
const calls = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls
        .filter(([url]) => !String(url).includes('/season-roster'))
        .map(([url, init]) => [String(url), JSON.parse(init.body)]);

const rosterUrls = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.includes('/season-roster'));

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

        await waitFor(() => expect(calls(fetchMock)).toHaveLength(2));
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
        expect(calls(fetchMock)).toEqual([]);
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

    it("says so when the season's episodes can't be looked up", async () => {
        mockFetch();
        render(<DiscEpisodesModal job={makeJob()} onClose={vi.fn()} />);
        expect(await screen.findByText(/couldn't look up season 1/i)).toBeInTheDocument();
        expect(screen.getByLabelText('First episode')).toHaveAttribute('type', 'number');
    });

    describe('with the season looked up', () => {
        it("lists the season's episodes and shows its first and last as the default text", async () => {
            mockFetch(undefined, rosterOf(13));
            render(<DiscEpisodesModal job={makeJob()} onClose={vi.fn()} />);

            const first = await screen.findByTestId('disc-episodes-first');
            expect(first).toHaveDisplayValue('Pick one · season starts at E01 · Episode 1');
            expect(screen.getByTestId('disc-episodes-last')).toHaveDisplayValue(
                'Pick one · season ends at E13 · Episode 13',
            );
            expect(screen.getByTestId('disc-episodes-season-hint')).toHaveTextContent(
                'Season 1 has 13 episodes: E01 · Episode 1 to E13 · Episode 13',
            );
            // Placeholder plus one option per episode.
            expect(first.querySelectorAll('option')).toHaveLength(14);
        });

        it('saves a picked range and offers only later episodes as the last', async () => {
            const user = userEvent.setup();
            const fetchMock = mockFetch(undefined, rosterOf(13));
            const onClose = vi.fn();
            render(<DiscEpisodesModal job={makeJob()} onClose={onClose} />);

            await user.selectOptions(await screen.findByTestId('disc-episodes-first'), '5');
            const last = screen.getByTestId('disc-episodes-last');
            expect(last).toHaveDisplayValue('Same as first · E05 · Episode 5');
            // Placeholder plus E05..E13.
            expect(last.querySelectorAll('option')).toHaveLength(10);
            await user.selectOptions(last, '8');
            await user.click(screen.getByTestId('disc-episodes-save'));

            await waitFor(() => expect(onClose).toHaveBeenCalled());
            expect(calls(fetchMock)).toEqual([['/api/jobs/33/disc-episodes', { first: 5, last: 8 }]]);
        });

        it('marks episodes already filed from other discs and those matched on this disc', async () => {
            mockFetch(
                undefined,
                rosterOf(6, {
                    1: { filed_by: [{ job_id: 32, disc_number: 2, volume_label: 'BSG_S1_D2' }] },
                    2: { filed_by: [{ job_id: 31, disc_number: null, volume_label: 'BSG_S1_D1' }] },
                    3: { status: 'assigned' },
                }),
            );
            render(<DiscEpisodesModal job={makeJob()} onClose={vi.fn()} />);

            const first = await screen.findByTestId('disc-episodes-first');
            const labels = Array.from(first.querySelectorAll('option')).map((o) => o.textContent);
            expect(labels.slice(1, 5)).toEqual([
                'E01 · Episode 1  ✓ have (Disc 2)',
                'E02 · Episode 2  ✓ have (BSG_S1_D1)',
                'E03 · Episode 3  ✓ on this disc',
                'E04 · Episode 4',
            ]);
            expect(screen.getByTestId('disc-episodes-season-hint')).toHaveTextContent(
                'You already have 2 of them (marked ✓ have).',
            );
        });

        it('asks for the first episode when none is picked', async () => {
            const user = userEvent.setup();
            const fetchMock = mockFetch(undefined, rosterOf(13));
            render(<DiscEpisodesModal job={makeJob()} onClose={vi.fn()} />);

            await screen.findByTestId('disc-episodes-first');
            await user.click(screen.getByTestId('disc-episodes-save'));

            expect(screen.getByTestId('disc-episodes-error')).toHaveTextContent('Pick the first episode.');
            expect(calls(fetchMock)).toEqual([]);
        });

        it('prefills a saved range in the pickers', async () => {
            mockFetch(undefined, rosterOf(13));
            render(<DiscEpisodesModal job={makeJob({ disc_episodes_json: '[5, 6, 7, 8]' })} onClose={vi.fn()} />);

            expect(await screen.findByTestId('disc-episodes-first')).toHaveValue('5');
            expect(screen.getByTestId('disc-episodes-last')).toHaveValue('8');
        });

        it('looks up the new season when the season is changed, specials included', async () => {
            const user = userEvent.setup();
            const fetchMock = mockFetch(undefined, rosterOf(2));
            render(<DiscEpisodesModal job={makeJob()} onClose={vi.fn()} />);

            await screen.findByTestId('disc-episodes-first');
            await user.clear(screen.getByLabelText('Season'));
            await user.type(screen.getByLabelText('Season'), '0');

            await waitFor(() =>
                expect(screen.getByTestId('disc-episodes-season-hint')).toHaveTextContent(/^Season 0 has 2 episodes/),
            );
            expect(rosterUrls(fetchMock)).toContain('/api/jobs/33/season-roster?season=0');
        });
    });
});
