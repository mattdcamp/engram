import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LibraryGaps, SeasonGaps, ShowGaps } from '../api/library';
import { createAppRouter } from '../router';
import { episodeList } from '../format';

const season = (n: number, extra: Partial<SeasonGaps>): SeasonGaps => ({
    season_number: n,
    status: 'complete',
    present: [],
    missing: [],
    episode_count: 10,
    not_in_roster: [],
    reason: null,
    ...extra,
});

const missing = (...numbers: number[]) => numbers.map((n) => ({ episode_number: n, name: '', discs: [] }));

const got: ShowGaps = {
    folder: 'Game of Thrones (2011) {tmdb-1399}',
    name: 'Game of Thrones',
    year: 2011,
    tmdb_id: 1399,
    status: 'checked',
    reason: null,
    present_count: 15,
    episode_count: 30,
    missing_count: 15,
    numbering: 'aired',
    seasons: [
        season(1, {
            status: 'gaps',
            present: [1, 2, 3, 4, 5, 6, 7, 8, 9],
            missing: [
                {
                    episode_number: 10,
                    name: 'Fire and Blood',
                    discs: [{ job_id: 7, volume_label: 'GOTUHD_S1_D4_B5', disc_number: 4, source: 'history' }],
                },
            ],
        }),
        season(2, { status: 'gaps', present: [1, 3, 7, 8, 9, 10], missing: missing(2, 4, 5, 6) }),
        season(3, { status: 'not_started', missing: missing(1, 2, 3, 4, 5, 6, 7, 8, 9, 10) }),
    ],
};

const complete: ShowGaps = {
    ...got,
    folder: 'Firefly (2002) {tmdb-1437}',
    name: 'Firefly',
    year: 2002,
    tmdb_id: 1437,
    present_count: 14,
    episode_count: 14,
    missing_count: 0,
    seasons: [season(1, { present: Array.from({ length: 14 }, (_, i) => i + 1), episode_count: 14 })],
};

const noId: ShowGaps = {
    ...complete,
    folder: 'Home Movies',
    name: 'Home Movies',
    year: null,
    tmdb_id: null,
    status: 'not_checked',
    reason: 'No {tmdb-N} id in the folder name',
    episode_count: null,
    present_count: 2,
    seasons: [season(1, { status: 'unchecked', present: [1, 2], episode_count: null })],
};

const answer = (shows: ShowGaps[], extra: Partial<LibraryGaps> = {}): LibraryGaps => ({
    configured: true,
    reason: null,
    scanned_at: '2026-12-12T20:00:00Z',
    shows,
    ...extra,
});

const requests: URL[] = [];

function stubServer(respond: (url: URL) => Response) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        requests.push(url);
        if (url.pathname === '/api/library/gaps') return respond(url);
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
}

const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderLibrary() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/library'] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Library' });
}

describe('episodeList', () => {
    it('writes runs as ranges', () => {
        expect(episodeList([10])).toBe('E10');
        expect(episodeList([6, 2, 4, 5])).toBe('E2, E4-E6');
    });
});

describe('Library', () => {
    it('shows what each show is missing and the disc that holds it', async () => {
        stubServer(() => json(answer([got, complete, noId])));
        await renderLibrary();

        const show = await screen.findByRole('region', { name: 'Game of Thrones' });
        expect(show).toHaveTextContent('15 of 30 episodes');
        expect(show).toHaveTextContent('15 missing');
        const seasons = within(show).getByRole('list', { name: 'Game of Thrones seasons' });
        const [s1, s2] = within(seasons).getAllByRole('listitem').filter((li) => li.parentElement === seasons);
        expect(s1).toHaveTextContent('9 of 10');
        expect(s1).toHaveTextContent('Missing: E10');
        expect(s1).toHaveTextContent('GOTUHD_S1_D4_B5 holds E10');
        expect(s2).toHaveTextContent('Missing: E2, E4-E6');
        // A season with nothing in the library is folded away.
        expect(within(show).getByText(/Not started: S3/)).toBeInTheDocument();

        // Only shows with gaps, by default.
        expect(screen.queryByRole('region', { name: 'Firefly' })).not.toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Home Movies' })).not.toBeInTheDocument();
        expect(screen.getByText('Hidden: 1 complete show, 1 show not checked.')).toBeInTheDocument();

        await userEvent.click(screen.getByRole('checkbox', { name: 'Only shows with gaps' }));
        expect(screen.getByRole('region', { name: 'Firefly' })).toHaveTextContent('Complete');
        const unchecked = screen.getByRole('region', { name: 'Home Movies' });
        expect(unchecked).toHaveTextContent('Not checked');
        expect(unchecked).toHaveTextContent('No {tmdb-N} id in the folder name');

        await userEvent.type(screen.getByRole('searchbox', { name: 'Search shows' }), 'fire');
        expect(screen.getByRole('region', { name: 'Firefly' })).toBeInTheDocument();
        expect(screen.queryByRole('region', { name: 'Game of Thrones' })).not.toBeInTheDocument();
    });

    it('says what the discs call a missing episode they number differently', async () => {
        // The season 3 box opens with a special, so its discs count every episode one higher.
        const wing: ShowGaps = {
            ...got,
            folder: 'The West Wing (1999) {tmdb-688}',
            name: 'The West Wing',
            year: 1999,
            tmdb_id: 688,
            missing_count: 4,
            disc_order: 'Blu-Ray Order',
            seasons: [
                season(2, { status: 'gaps', present: [1, 2], missing: missing(3) }),
                season(3, {
                    status: 'gaps',
                    present: [1, 2, 3, 4, 5],
                    episode_count: 8,
                    missing: [
                        {
                            episode_number: 6,
                            name: 'Gone Quiet',
                            disc_code: 'S03E07',
                            discs: [{ job_id: 133, volume_label: 'THE WEST WING SEASON 3 DISC 2', disc_number: 2, source: 'history' }],
                        },
                        { episode_number: 7, name: '', disc_code: 'S03E08', discs: [] },
                        { episode_number: 8, name: '', disc_code: 'S03E09', discs: [] },
                    ],
                }),
            ],
        };
        stubServer(() => json(answer([wing])));
        await renderLibrary();

        const show = await screen.findByRole('region', { name: 'The West Wing' });
        expect(show).toHaveTextContent('The discs number some episodes differently (TMDB\'s Blu-Ray Order).');
        const seasons = within(show).getByRole('list', { name: 'The West Wing seasons' });
        const [s2, s3] = within(seasons).getAllByRole('listitem').filter((li) => li.parentElement === seasons);
        expect(s3).toHaveTextContent('Missing: E6-E8');
        // The disc's line says where its episode sits; the rest get a line of their own.
        expect(s3).toHaveTextContent('THE WEST WING SEASON 3 DISC 2 holds E6 (ep 7 on the disc)');
        expect(s3).toHaveTextContent('On the discs: E7-E8 are eps 8-9');
        expect(within(s3).getByTitle('E6 missing, ep 7 on the disc')).toBeInTheDocument();
        // A season the discs number as the library does says nothing more.
        expect(s2).toHaveTextContent('Missing: E3');
        expect(s2).not.toHaveTextContent('On the discs');
        expect(within(s2).getByTitle('E3 missing')).toBeInTheDocument();
    });

    it('checks the library again on request', async () => {
        let walks = 0;
        stubServer((url) => {
            if (url.searchParams.get('refresh') === 'true') walks++;
            return json(answer(walks ? [{ ...got, missing_count: 14 }] : [got]));
        });
        await renderLibrary();
        await screen.findByText('15 missing');
        await userEvent.click(screen.getByRole('button', { name: 'Check the library again' }));
        await screen.findByText('14 missing');
        expect(requests.some((u) => u.searchParams.get('refresh') === 'true')).toBe(true);
    });

    it('says when every show is complete', async () => {
        stubServer(() => json(answer([complete])));
        await renderLibrary();
        expect(await screen.findByText('No gaps: every checked show is complete.')).toBeInTheDocument();
    });

    it('says when no TV library is set', async () => {
        stubServer(() => json(answer([], { configured: false, reason: 'No TV library folder is set', scanned_at: null })));
        await renderLibrary();
        expect(await screen.findByText(/No TV library folder is set/)).toBeInTheDocument();
    });

    it('shows an error it could not load', async () => {
        stubServer(() => json({ detail: 'Server exploded' }, 500));
        await renderLibrary();
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Couldn't check the library: Server exploded"));
    });
});
