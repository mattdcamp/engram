import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HISTORY_PAGE_SIZE, type HistoryJob } from '../api/history';
import { createAppRouter } from '../router';

const job = (id: number, extra: Partial<HistoryJob> = {}): HistoryJob => ({
    id,
    volume_label: `DISC_${id}`,
    content_type: 'movie',
    state: 'completed',
    outcome: 'filed',
    detected_title: `Movie ${id}`,
    tmdb_name: `Movie ${id}`,
    tmdb_year: 2000 + (id % 20),
    completed_at: '2026-12-01T10:00:00+00:00',
    ...extra,
});

const requests: { method: string; url: URL; body: unknown }[] = [];
let observers: { callback: IntersectionObserverCallback; element: Element | null }[] = [];

/** A History server: `total` discs, newest (highest id) first, paged by `page`/`per_page`. */
/** What the fake server says is missing from the library; a test may fill it. */
let drift: { checked: number; truncated: boolean; missing: unknown[] } = { checked: 0, truncated: false, missing: [] };

/** What the fake server says was filed on a weak match; a test may fill it. */
let spotChecks: { below: number; tracks: unknown[] } = { below: 0.75, tracks: [] };

function stubServer(total: number) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const body = request.method === 'POST' ? await request.json() : null;
        requests.push({ method: request.method, url, body });
        const json = (data: unknown) =>
            new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (url.pathname === '/api/jobs/history') {
            const page = Number(url.searchParams.get('page') ?? 1);
            const per = Number(url.searchParams.get('per_page') ?? 20);
            const ids = Array.from({ length: total }, (_, i) => total - i);
            return json(ids.slice((page - 1) * per, page * per).map((id) => job(id)));
        }
        if (url.pathname === '/api/history/remove') {
            return json({ removed: (body as { job_ids: number[] }).job_ids, refused: [] });
        }
        if (url.pathname === '/api/history/drift') return json(drift);
        if (url.pathname === '/api/history/spot-checks') return json(spotChecks);
        if (url.pathname.endsWith('/poster')) return json({ poster_url: null });
        return json([]);
    });
}

beforeEach(() => {
    observers = [];
    vi.stubGlobal(
        'IntersectionObserver',
        class {
            entry: { callback: IntersectionObserverCallback; element: Element | null };
            constructor(callback: IntersectionObserverCallback) {
                this.entry = { callback, element: null };
                observers.push(this.entry);
            }
            observe(element: Element) {
                this.entry.element = element;
            }
            disconnect() {
                observers = observers.filter((o) => o !== this.entry);
            }
            unobserve() {}
            takeRecords() {
                return [];
            }
        },
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
    drift = { checked: 0, truncated: false, missing: [] };
    spotChecks = { below: 0.75, tracks: [] };
    requests.length = 0;
});

async function renderHistory(path = '/v2/history') {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [path] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'History' });
    return router;
}

const historyRequests = () => requests.filter((r) => r.url.pathname === '/api/jobs/history');
const lastHistoryRequest = () => historyRequests()[historyRequests().length - 1];

describe('History list', () => {
    it('lists discs newest first and loads the next page when the end scrolls into view', async () => {
        stubServer(HISTORY_PAGE_SIZE + 5);
        await renderHistory();
        const list = await screen.findByRole('list', { name: 'Ripped discs' });
        expect(within(list).getAllByRole('listitem')).toHaveLength(HISTORY_PAGE_SIZE);
        expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent(`Movie ${HISTORY_PAGE_SIZE + 5}`);
        expect(within(list).getAllByRole('listitem')[0]).toHaveTextContent('Filed');
        expect(historyRequests().map((r) => r.url.searchParams.get('page'))).toEqual(['1']);

        const sentinel = observers[observers.length - 1];
        act(() => sentinel.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver));

        await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(HISTORY_PAGE_SIZE + 5));
        expect(historyRequests().map((r) => r.url.searchParams.get('page'))).toEqual(['1', '2']);
        expect(await screen.findByText("That's everything.")).toBeInTheDocument();
        // No more pages: nothing is watching for the end any more.
        expect(observers).toHaveLength(0);
    });

    it('says which filed files are no longer where Engram put them', async () => {
        drift = {
            checked: 40,
            truncated: false,
            missing: [
                { job_id: 3, title_id: 31, title_index: 0, disc_title: 'Firefly', matched_episode: 'S01E02', is_extra: false, organized_to: '/library/tv/Firefly/S01E02.mkv' },
                { job_id: 2, title_id: 21, title_index: 4, disc_title: 'Blade Runner', matched_episode: null, is_extra: true, organized_to: '/library/movies/Blade Runner/Extras/x.mkv' },
            ],
        };
        stubServer(3);
        await renderHistory();
        const note = await screen.findByText('2 filed files are no longer where Engram put them');
        const list = note.closest('[data-drift]') as HTMLElement;
        expect(within(list).getByRole('link', { name: 'Firefly · S01E02' })).toHaveAttribute('href', '/v2/history/3');
        expect(within(list).getByRole('link', { name: 'Blade Runner · extra' })).toHaveAttribute('href', '/v2/history/2');
        expect(list).toHaveTextContent('/library/tv/Firefly/S01E02.mkv');
    });

    it('lists the episodes filed on a weak match, each opening its disc', async () => {
        spotChecks = {
            below: 0.75,
            tracks: [{ job_id: 3, title_id: 31, title_index: 2, disc_title: 'Firefly', matched_episode: 'S01E04', match_confidence: 0.52 }],
        };
        stubServer(3);
        await renderHistory();
        const note = await screen.findByText('1 episode was filed on a weak match');
        const list = note.closest('[data-spot-checks]') as HTMLElement;
        expect(within(list).getByRole('link', { name: 'Firefly · S01E04' })).toHaveAttribute('href', '/v2/history/3');
        expect(list).toHaveTextContent('track 3, 52% sure');
        expect(list).toHaveTextContent('under 75% sure');
    });

    it('searches and filters on the server', async () => {
        stubServer(3);
        const router = await renderHistory();
        await screen.findByRole('list', { name: 'Ripped discs' });

        fireEvent.change(screen.getByRole('searchbox', { name: 'Search History' }), { target: { value: 'fire' } });
        await waitFor(() => expect(lastHistoryRequest().url.searchParams.get('q')).toBe('fire'), { timeout: 2000 });
        expect(router.state.location.search).toMatchObject({ q: 'fire' });

        fireEvent.change(screen.getByLabelText('Outcome'), { target: { value: 'cancelled' } });
        await waitFor(() => expect(lastHistoryRequest().url.searchParams.get('outcome')).toBe('cancelled'));
        fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'tv' } });
        await waitFor(() => expect(lastHistoryRequest().url.searchParams.get('content_type')).toBe('tv'));
        fireEvent.change(screen.getByLabelText('From'), { target: { value: '2026-11-01' } });
        await waitFor(() => expect(lastHistoryRequest().url.searchParams.get('date_from')).toBe('2026-11-01'));
        // With filters on, the export says it is these discs, not all of them.
        expect(screen.getByRole('button', { name: 'Export these to CSV' })).toBeEnabled();
        const last = lastHistoryRequest().url.searchParams;
        expect(last.get('q')).toBe('fire');
        expect(last.get('page')).toBe('1');
    });

    it('removes the selected discs after a confirmation that says files stay', async () => {
        stubServer(4);
        await renderHistory();
        await screen.findByRole('list', { name: 'Ripped discs' });
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select Movie 4' }));
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select Movie 2' }));
        fireEvent.click(screen.getByRole('button', { name: 'Remove 2 selected' }));

        const dialog = await screen.findByRole('dialog', { name: 'Remove 2 discs from History?' });
        expect(dialog).toHaveTextContent('Files already in your library are not touched');
        expect(requests.some((r) => r.method === 'POST')).toBe(false);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));

        await waitFor(() => expect(requests.find((r) => r.method === 'POST')?.body).toEqual({ job_ids: [4, 2] }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(screen.queryByRole('button', { name: /selected/ })).toBeNull();
    });

    it('cancelling the confirmation removes nothing', async () => {
        stubServer(2);
        await renderHistory();
        await screen.findByRole('list', { name: 'Ripped discs' });
        fireEvent.click(screen.getByRole('checkbox', { name: 'Select Movie 1' }));
        fireEvent.click(screen.getByRole('button', { name: 'Remove 1 selected' }));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(requests.some((r) => r.method === 'POST')).toBe(false);
    });
});
