import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoxSetDetail, SetSeason } from '../api/sets';
import { card, job, renderHome, requests, stubServer, type FakeRoute } from '../dashboard/testing';
import { createAppRouter } from '../router';

afterEach(() => {
    vi.unstubAllGlobals();
});

const season = (n: number, extra: Partial<SetSeason> = {}): SetSeason => ({
    season_number: n,
    status: 'not_started',
    aired: 10,
    in_library: 0,
    missing: [],
    pending: [],
    discs: [],
    reason: null,
    ...extra,
});

const got = (extra: Partial<BoxSetDetail> = {}): BoxSetDetail => ({
    id: 1,
    kind: 'tv',
    name: 'Game of Thrones',
    tmdb_id: 1399,
    year: 2011,
    poster_path: null,
    season_first: 1,
    season_last: 8,
    movie_count: 0,
    started_at: '2026-12-10T10:00:00Z',
    finished_at: null,
    active: true,
    disc_count: 3,
    in_library: 23,
    total: 73,
    complete: false,
    next: { season: 2, disc_number: 3 },
    seasons: [
        season(1, { status: 'complete', in_library: 10 }),
        season(2, {
            status: 'gaps',
            in_library: 3,
            missing: [
                { episode_number: 4, name: '', discs: [] },
                { episode_number: 5, name: '', discs: [{ job_id: 9, volume_label: 'GOT_S2_D3', disc_number: 3, source: 'history' }] },
            ],
            pending: [3],
            discs: [
                { job_id: 7, label: 'GOT_S2_D1', season: 2, disc_number: 1, outcome: 'added', episodes: 2 },
                { job_id: 8, label: 'GOT_S2_D2', season: 2, disc_number: 2, outcome: 'review', episodes: 2 },
            ],
        }),
        season(3),
    ],
    movies: [],
    library_folder: 'Game of Thrones (2011) {tmdb-1399}',
    reason: null,
    ...extra,
});

const potter = (): BoxSetDetail => ({
    ...got(),
    id: 2,
    kind: 'movie',
    name: 'Harry Potter Collection',
    tmdb_id: 1241,
    year: null,
    season_first: null,
    season_last: null,
    movie_count: 2,
    in_library: 1,
    total: 2,
    next: null,
    seasons: [],
    library_folder: null,
    movies: [
        {
            tmdb_id: 671,
            title: "Philosopher's Stone",
            year: 2001,
            runtime: 152,
            in_library: true,
            library_name: "Philosopher's Stone (2001)",
            added_by_job: 11,
            discs: [],
        },
        {
            tmdb_id: 672,
            title: 'Chamber of Secrets',
            year: 2002,
            runtime: 161,
            in_library: false,
            library_name: null,
            added_by_job: null,
            discs: [{ job_id: 12, label: 'HP2', season: null, disc_number: 1, outcome: 'working', episodes: 0 }],
        },
    ],
});

async function renderAt(path: string, routes: FakeRoute[]) {
    stubServer(routes);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [path] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    return router;
}

describe('Home: the active set', () => {
    it('shows one line for the active set, with a way to open it', async () => {
        stubServer([{ path: '/api/sets/active', body: { box_set: got() } }]);
        await renderHome({ jobs: [] });
        const panel = await screen.findByRole('region', { name: 'Active set' });
        expect(panel).toHaveTextContent('Game of Thrones · S1–S8 · 23 of 73 episodes · next: S2 disc 3');
        expect(within(panel).getByRole('link', { name: 'Open set' })).toHaveAttribute('href', '/sets/1');
        expect(within(panel).queryByText('Set complete')).not.toBeInTheDocument();
    });

    it('shows nothing with no set active', async () => {
        stubServer([{ path: '/api/sets/active', body: { box_set: null } }]);
        await renderHome({ jobs: [job({ id: 1, volume_label: 'DISC_A' })] });
        await card('DISC_A');
        await waitFor(() => expect(requests.some((r) => r.path === '/api/sets/active')).toBe(true));
        expect(screen.queryByRole('region', { name: 'Active set' })).not.toBeInTheDocument();
    });

    it('says when the set is complete and offers to finish it', async () => {
        stubServer([
            { path: '/api/sets/active', body: { box_set: got({ complete: true, in_library: 73, next: null }) } },
            { method: 'POST', path: '/api/sets/1/finish', body: { ...got(), active: false } },
        ]);
        await renderHome({ jobs: [] });
        const panel = await screen.findByRole('region', { name: 'Active set' });
        expect(panel).toHaveTextContent('73 of 73 episodes');
        expect(panel).not.toHaveTextContent('next:');
        expect(within(panel).getByText('Set complete')).toBeInTheDocument();
        await userEvent.click(within(panel).getByRole('button', { name: 'Finish the set' }));
        await waitFor(() => expect(requests.some((r) => r.method === 'POST' && r.path === '/api/sets/1/finish')).toBe(true));
    });
});

describe('A disc under the set', () => {
    it('shows the pre-filled season and changes it in one tap', async () => {
        stubServer([
            { path: '/api/sets/active', body: { box_set: got() } },
            { method: 'POST', path: '/api/jobs/5/re-identify', body: { status: 're-identifying', job_id: 5 } },
        ]);
        await renderHome({
            jobs: [
                job({
                    id: 5,
                    state: 'ripping',
                    content_type: 'tv',
                    volume_label: 'BLURAY',
                    detected_title: 'Game of Thrones',
                    tmdb_name: 'Game of Thrones',
                    tmdb_id: 1399,
                    detected_season: 2,
                    box_set_id: 1,
                    box_set_json: JSON.stringify({ set_id: 1, set_name: 'Game of Thrones', outcome: 'applied', season: 2, season_source: 'next' }),
                }),
            ],
        });
        const disc = await card(/Game of Thrones/);
        expect(disc).toHaveTextContent('Season 2 pre-filled by Game of Thrones, from the next missing season.');
        const picker = await within(disc).findByRole('combobox', { name: 'Season' });
        await waitFor(() => expect(within(picker).getAllByRole('option')).toHaveLength(3));
        await userEvent.selectOptions(picker, '3');
        await waitFor(() => {
            const sent = requests.find((r) => r.path === '/api/jobs/5/re-identify');
            expect(sent?.body).toEqual({ title: 'Game of Thrones', content_type: 'tv', season: 3, tmdb_id: 1399 });
        });
    });

    it('asks "Not part of the set?" and applies the set in one tap', async () => {
        stubServer([
            { path: '/api/sets/active', body: { box_set: got() } },
            { method: 'POST', path: '/api/sets/1/apply/6', body: { job_id: 6, season: 1 } },
        ]);
        await renderHome({
            jobs: [
                job({
                    id: 6,
                    state: 'ripping',
                    content_type: 'tv',
                    volume_label: 'BREAKING_BAD_S1D1',
                    detected_title: 'Breaking Bad',
                    box_set_json: JSON.stringify({
                        set_id: 1,
                        set_name: 'Game of Thrones',
                        outcome: 'not_part',
                        season: 1,
                        reason: 'The disc label reads as "Breaking Bad"',
                    }),
                }),
            ],
        });
        const disc = await card(/Breaking Bad/);
        await within(disc).findByText(/Not part of Game of Thrones\?/);
        expect(disc).toHaveTextContent('The disc label reads as "Breaking Bad".');
        await userEvent.click(within(disc).getByRole('button', { name: "It's part of Game of Thrones" }));
        await waitFor(() => expect(requests.some((r) => r.method === 'POST' && r.path === '/api/sets/1/apply/6')).toBe(true));
    });

    it('says a film named from its length waits for a check', async () => {
        stubServer([{ path: '/api/sets/active', body: { box_set: potter() } }]);
        await renderHome({
            jobs: [
                job({
                    id: 8,
                    state: 'ripping',
                    content_type: 'movie',
                    volume_label: 'BDROM',
                    detected_title: 'Prisoner of Azkaban',
                    tmdb_id: 673,
                    box_set_id: 2,
                    box_set_json: JSON.stringify({ set_id: 2, set_name: 'Harry Potter Collection', outcome: 'applied', picked_by: 'runtime' }),
                }),
            ],
        });
        const disc = await card(/Prisoner of Azkaban/);
        await waitFor(() => expect(disc).toHaveTextContent('Named by Harry Potter Collection from its length. Check it before adding.'));
    });

    it('says nothing on a finished disc', async () => {
        stubServer([{ path: '/api/sets/active', body: { box_set: got() } }]);
        await renderHome({
            jobs: [
                job({
                    id: 7,
                    state: 'completed',
                    volume_label: 'DONE_DISC',
                    box_set_json: JSON.stringify({ set_id: 1, set_name: 'Game of Thrones', outcome: 'applied', season: 2 }),
                }),
            ],
        });
        const disc = await card('DONE_DISC');
        expect(disc).not.toHaveTextContent('pre-filled');
    });
});

describe('The set page', () => {
    it('breaks a TV set down per season', async () => {
        await renderAt('/sets/1', [{ path: '/api/sets/1', body: got() }]);
        await screen.findByRole('heading', { name: /Game of Thrones/ });
        expect(screen.getByRole('main')).toHaveTextContent('S1–S8 · 23 of 73 episodes · next: S2 disc 3');
        const seasons = screen.getByRole('list', { name: 'Seasons' });
        const s1 = within(seasons).getByRole('listitem', { name: 'Season 1' });
        expect(s1).toHaveTextContent('10 of 10');
        expect(s1).toHaveTextContent('Complete');
        const s2 = within(seasons).getByRole('listitem', { name: 'Season 2' });
        expect(s2).toHaveTextContent('3 of 10');
        expect(s2).toHaveTextContent('Missing: E4-E5');
        expect(s2).toHaveTextContent('Next');
        expect(s2).toHaveTextContent('On discs not added yet: E3');
        expect(s2).toHaveTextContent('GOT_S2_D3 holds E5');
        const discs = within(s2).getByRole('list', { name: 'Discs ripped for season 2' });
        expect(discs).toHaveTextContent('GOT_S2_D1 · disc 1 · In library · 2 episodes');
        expect(discs).toHaveTextContent('GOT_S2_D2 · disc 2 · Needs you');
        expect(within(discs).getByRole('link', { name: 'GOT_S2_D2' })).toHaveAttribute('href', '/review/8');
        expect(within(seasons).getByRole('listitem', { name: 'Season 3' })).toHaveTextContent('Not started');
    });

    it('breaks a movie set down per film', async () => {
        await renderAt('/sets/2', [{ path: '/api/sets/2', body: potter() }]);
        await screen.findByRole('heading', { name: /Harry Potter Collection/ });
        expect(screen.getByRole('main')).toHaveTextContent('2 films · 1 of 2 films');
        const films = screen.getByRole('list', { name: 'Films' });
        const first = within(films).getByRole('listitem', { name: "Philosopher's Stone" });
        expect(first).toHaveTextContent('In library');
        expect(within(first).getByRole('link', { name: 'rip 11' })).toHaveAttribute('href', '/history/11');
        const second = within(films).getByRole('listitem', { name: 'Chamber of Secrets' });
        expect(second).toHaveTextContent('Not yet');
        expect(second).toHaveTextContent('HP2 · disc 1 · Working');
    });

    it('finishes the set', async () => {
        await renderAt('/sets/1', [
            { path: '/api/sets/1', body: got() },
            { method: 'POST', path: '/api/sets/1/finish', body: { ...got(), active: false, finished_at: '2026-12-12T10:00:00Z' } },
        ]);
        await userEvent.click(await screen.findByRole('button', { name: 'Finish the set' }));
        await waitFor(() => expect(requests.some((r) => r.method === 'POST' && r.path === '/api/sets/1/finish')).toBe(true));
    });
});

describe('Starting a set', () => {
    it('starts a TV set from a show and a season range', async () => {
        const router = await renderAt('/sets', [
            { path: '/api/sets', body: { sets: [] } },
            {
                path: '/api/tmdb/search',
                body: {
                    results: [
                        { tmdb_id: 1399, name: 'Game of Thrones', type: 'tv', year: '2011', poster_path: null, popularity: 90 },
                        { tmdb_id: 5, name: 'Game of Thrones: The Movie', type: 'movie', year: '2020', poster_path: null, popularity: 1 },
                    ],
                },
            },
            { path: '/api/tmdb/tv/1399/seasons', body: { tmdb_id: 1399, season_numbers: [0, 1, 2, 3, 4, 5, 6, 7, 8] } },
            { method: 'POST', path: '/api/sets', status: 201, body: { ...got(), id: 4 } },
            { path: '/api/sets/4', body: { ...got(), id: 4 } },
        ]);
        const form = await screen.findByRole('form', { name: 'Start a set' });
        await userEvent.type(within(form).getByRole('searchbox', { name: 'Show' }), 'game of');
        const results = await within(form).findByRole('list', { name: 'Search results' });
        // A TV set offers shows only.
        expect(results).not.toHaveTextContent('The Movie');
        await userEvent.click(within(results).getByRole('button', { name: /Game of Thrones/ }));
        const from = await within(form).findByRole('combobox', { name: 'From' });
        await waitFor(() => expect(within(from).getAllByRole('option')).toHaveLength(9));
        await userEvent.selectOptions(from, '1');
        await userEvent.selectOptions(within(form).getByRole('combobox', { name: 'To' }), '8');
        await userEvent.click(within(form).getByRole('button', { name: 'Start the set' }));
        await waitFor(() => {
            const sent = requests.find((r) => r.method === 'POST' && r.path === '/api/sets');
            expect(sent?.body).toEqual({ kind: 'tv', tmdb_id: 1399, name: 'Game of Thrones', season_first: 1, season_last: 8 });
        });
        await waitFor(() => expect(router.state.location.pathname).toBe('/sets/4'));
    });

    it('starts a movie set from a TMDB collection', async () => {
        await renderAt('/sets', [
            { path: '/api/sets', body: { sets: [] } },
            {
                path: '/api/sets/collections/search',
                body: { results: [{ collection_id: 1241, name: 'Harry Potter Collection', poster_path: null }] },
            },
            { method: 'POST', path: '/api/sets', status: 201, body: { ...potter(), id: 5 } },
            { path: '/api/sets/5', body: { ...potter(), id: 5 } },
        ]);
        const form = await screen.findByRole('form', { name: 'Start a set' });
        await userEvent.click(within(form).getByRole('radio', { name: 'Films' }));
        await userEvent.type(within(form).getByRole('searchbox', { name: 'Collection' }), 'potter');
        const results = await within(form).findByRole('list', { name: 'Search results' });
        await userEvent.click(within(results).getByRole('button', { name: 'Harry Potter Collection' }));
        await userEvent.click(within(form).getByRole('button', { name: 'Start the set' }));
        await waitFor(() => {
            const sent = requests.find((r) => r.method === 'POST' && r.path === '/api/sets');
            expect(sent?.body).toEqual({ kind: 'movie', tmdb_id: 1241 });
        });
    });

    it('offers no start while a set is active', async () => {
        await renderAt('/sets', [
            {
                path: '/api/sets',
                body: {
                    sets: [
                        { ...got(), disc_count: 3 },
                        { ...potter(), active: false, finished_at: '2026-11-01T10:00:00Z', disc_count: 8 },
                    ],
                },
            },
        ]);
        await screen.findByText(/is active\. Finish it to start another\./);
        expect(screen.queryByRole('form', { name: 'Start a set' })).not.toBeInTheDocument();
        const all = screen.getByRole('region', { name: 'All sets' });
        expect(all).toHaveTextContent('Game of Thrones');
        expect(all).toHaveTextContent('S1–S8 · 3 discs');
        expect(all).toHaveTextContent('Active');
        expect(all).toHaveTextContent('Harry Potter Collection');
        expect(all).toHaveTextContent(/Finished/);
    });
});
