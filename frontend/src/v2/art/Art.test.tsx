import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArtItemDetail, ArtItemSummary, CollectionsResponse } from '../api/art';
import { createAppRouter } from '../router';

const MATRIX = 'The Matrix (1999) {tmdb-603}';

const summary = (extra: Partial<ArtItemSummary> = {}): ArtItemSummary => ({
    kind: 'movie',
    folder: MATRIX,
    title: 'The Matrix',
    year: 1999,
    tmdb_id: 603,
    art: { poster: true, backdrop: false, logo: false, banner: false, thumb: false, clearart: false, disc: false },
    poster_url: '/api/art/items/movie/x/file/poster?v=1',
    seasons: [],
    collection: { id: 2344, name: 'The Matrix Collection' },
    collection_state: 'none',
    ...extra,
});

const LIBRARY = {
    items: [
        summary(),
        summary({
            folder: 'Heat (1995) {tmdb-949}',
            title: 'Heat',
            year: 1995,
            tmdb_id: 949,
            art: { poster: false, backdrop: false, logo: true, banner: false, thumb: false, clearart: false, disc: false },
            poster_url: null,
            collection: null,
        }),
        summary({
            kind: 'show',
            folder: 'Frasier (1993) {tmdb-3452}',
            title: 'Frasier',
            year: 1993,
            art: { poster: true, backdrop: true, logo: false, banner: false, thumb: false, clearart: false },
            seasons: [{ number: 1, folder: 'Season 01', poster: null }],
            collection: null,
        }),
    ],
    sources: ['tmdb', 'fanart'],
    movies_root_set: true,
    tv_root_set: true,
};

const DETAIL: ArtItemDetail = {
    item: summary(),
    slots: [
        { key: 'poster', label: 'Poster', file_name: 'poster.jpg' },
        { key: 'logo', label: 'Logo', file_name: 'logo.png' },
    ],
    current: [{ slot: 'poster', file: 'poster.jpg', url: '/api/art/items/movie/x/file/poster?v=1', size_bytes: 1000 }],
    candidates: [
        { source: 'tmdb', slot: 'poster', url: 'https://image.tmdb.org/t/p/original/p1.jpg', thumb_url: 'https://image.tmdb.org/t/p/w342/p1.jpg', width: 2000, height: 3000, language: 'en', votes: 5.6 },
        { source: 'tmdb', slot: 'logo', url: 'https://image.tmdb.org/t/p/original/l1.png', thumb_url: 'https://image.tmdb.org/t/p/w500/l1.png', width: 800, height: 300, language: 'en' },
        { source: 'fanart', slot: 'logo', url: 'https://assets.fanart.tv/fanart/movies/603/hdmovielogo/m.png', thumb_url: 'https://assets.fanart.tv/preview/movies/603/hdmovielogo/m.png', language: null, likes: 4 },
    ],
    sources: [
        { key: 'tmdb', label: 'TMDB', ok: true, count: 2 },
        { key: 'fanart', label: 'fanart.tv', ok: true, count: 1 },
    ],
    notice: null,
};

const COLLECTIONS: CollectionsResponse = {
    unidentified: 1,
    tmdb: true,
    collections: [
        {
            id: 2344,
            name: 'The Matrix Collection',
            poster_url: null,
            in_library: 1,
            written: 0,
            parts: [
                { tmdb_id: 603, title: 'The Matrix', year: 1999, poster_url: null, folder: MATRIX, state: 'none' },
                { tmdb_id: 604, title: 'The Matrix Reloaded', year: 2003, poster_url: null, folder: null, state: 'missing' },
            ],
        },
    ],
};

const requests: { method: string; path: string; body: unknown }[] = [];

/** What the collections route answers; a test may swap it and must put it back. */
let collectionsAnswer: CollectionsResponse = COLLECTIONS;

function stubServer() {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const path = decodeURIComponent(url.pathname);
        const body = request.method === 'PUT' && request.headers.get('content-type')?.includes('json') ? await request.json() : null;
        requests.push({ method: request.method, path, body });
        const json = (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
        if (path === '/api/art/items') return json(LIBRARY);
        if (path === `/api/art/items/movie/${MATRIX}` && request.method === 'GET') return json(DETAIL);
        if (path === `/api/art/items/movie/${MATRIX}/slots/logo` && request.method === 'PUT')
            return json({ path: `${MATRIX}/logo.png`, width: 800, height: 300 });
        if (path === '/api/art/collections') return json(collectionsAnswer);
        if (path === '/api/art/collections/2344' && request.method === 'PUT')
            return json({ written: [`${MATRIX}/${MATRIX}.nfo`], refused: [] });
        return json([]);
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderAt(path: string) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [path] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    return router;
}

describe('Art grid', () => {
    it('lists the library with which art each title has, and filters', async () => {
        stubServer();
        await renderAt('/library/art');
        const list = await screen.findByRole('list', { name: 'Library titles' });
        const tiles = within(list).getAllByRole('listitem');
        expect(tiles).toHaveLength(3);
        expect(tiles[0]).toHaveTextContent('The Matrix (1999)');
        expect(within(tiles[0]).getByLabelText('Has poster')).toBeInTheDocument();
        expect(within(tiles[0]).getByRole('link')).toHaveAttribute('href', `/library/art/movie/${encodeURIComponent(MATRIX)}`);
        expect(tiles[1]).toHaveTextContent('No poster');

        fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'no-poster' } });
        await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
        expect(within(list).getByRole('listitem')).toHaveTextContent('Heat');

        fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'collection' } });
        await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
        expect(within(list).getByRole('listitem')).toHaveTextContent('The Matrix');

        fireEvent.change(screen.getByLabelText('Show'), { target: { value: '' } });
        fireEvent.change(screen.getByLabelText('Search titles'), { target: { value: 'fras' } });
        await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1));
        expect(within(list).getByRole('listitem')).toHaveTextContent('Frasier');
    });
});

describe('Art item', () => {
    it('shows each slot with candidates by source, and choosing one saves it', async () => {
        stubServer();
        await renderAt(`/library/art/movie/${encodeURIComponent(MATRIX)}`);
        const logo = await screen.findByRole('region', { name: 'Logo' });
        expect(within(logo).getByText('None yet')).toBeInTheDocument();
        expect(within(logo).getByRole('list', { name: 'Logo from TMDB' })).toBeInTheDocument();
        const fanart = within(logo).getByRole('list', { name: 'Logo from fanart.tv' });
        const poster = screen.getByRole('region', { name: 'Poster' });
        expect(within(poster).getByAltText('Current poster')).toBeInTheDocument();
        expect(within(poster).getByText(/2000×3000 · EN · ★ 5.6/)).toBeInTheDocument();

        fireEvent.click(within(fanart).getByRole('button', { name: /Use this logo/ }));
        expect(await within(logo).findByRole('status')).toHaveTextContent(`Saved ${MATRIX}/logo.png`);
        const put = requests.find((r) => r.method === 'PUT');
        expect(put?.path).toBe(`/api/art/items/movie/${MATRIX}/slots/logo`);
        expect(put?.body).toEqual({
            url: 'https://assets.fanart.tv/fanart/movies/603/hdmovielogo/m.png',
            source: 'fanart',
            season: null,
        });
        // The item and the grid are read again after a change.
        await waitFor(() =>
            expect(requests.filter((r) => r.method === 'GET' && r.path === `/api/art/items/movie/${MATRIX}`).length).toBeGreaterThan(1),
        );
    });

    it('offers the collection for writing', async () => {
        stubServer();
        await renderAt(`/library/art/movie/${encodeURIComponent(MATRIX)}`);
        const line = await screen.findByRole('region', { name: 'Collection' });
        expect(line).toHaveTextContent('The Matrix Collection');
        expect(within(line).getByRole('button', { name: 'Write to library' })).toBeEnabled();
    });
});

describe('Collections', () => {
    it('says when TMDB is not set up, not that nothing belongs to a collection', async () => {
        collectionsAnswer = { collections: [], unidentified: 0, tmdb: false };
        try {
            stubServer();
            await renderAt('/library/collections');
            expect(await screen.findByText('No TMDB token in Settings, so collections can’t be looked up.')).toBeInTheDocument();
            expect(screen.queryByText('No movie in the library belongs to a TMDB collection.')).toBeNull();
        } finally {
            collectionsAnswer = COLLECTIONS;
        }
    });

    it('lists parts in and missing, and writes a collection to the library', async () => {
        stubServer();
        await renderAt('/library/collections');
        const list = await screen.findByRole('list', { name: 'The Matrix Collection parts' });
        const parts = within(list).getAllByRole('listitem');
        expect(parts[0]).toHaveTextContent('The Matrix (1999)');
        expect(parts[0]).toHaveTextContent('In library');
        expect(within(parts[0]).getByRole('link')).toHaveAttribute('href', `/library/art/movie/${encodeURIComponent(MATRIX)}`);
        expect(parts[1]).toHaveTextContent('Not in library');
        expect(within(parts[1]).queryByRole('link')).toBeNull();
        expect(screen.getByText('1 movie without a TMDB id couldn’t be looked up.')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Write to library' }));
        await waitFor(() => expect(requests.some((r) => r.method === 'PUT' && r.path === '/api/art/collections/2344')).toBe(true));
    });
});

describe('Art under Library', () => {
    it('keeps the old /art addresses working as redirects', async () => {
        stubServer();
        const router = await renderAt('/art?filter=no-poster');
        await screen.findByRole('list', { name: 'Library titles' });
        expect(router.state.location.pathname).toBe('/library/art');
        expect(router.state.location.search).toEqual({ filter: 'no-poster' });
        expect(screen.getByRole('link', { name: 'Gaps' })).toHaveAttribute('href', '/library');
        await router.navigate({ to: `/art/movie/${encodeURIComponent(MATRIX)}` as '/' });
        await screen.findByRole('region', { name: 'Logo' });
        expect(decodeURIComponent(router.state.location.pathname)).toBe(`/library/art/movie/${MATRIX}`);
    });
});
