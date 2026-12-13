import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { QuickApprove } from '../api/push';
import { createAppRouter } from '../router';

const ready: QuickApprove = {
    job_id: 7,
    name: 'Firefly S1 disc 1',
    enabled: true,
    ready: true,
    reason: null,
    kind: 'tv',
    adding: [
        { title_id: 101, title_index: 1, label: 'S01E02', why: '' },
        { title_id: 102, title_index: 2, label: 'S01E03', why: '' },
    ],
    skipping: [{ title_id: 100, title_index: 0, label: 'S01E01', why: 'Already in the library' }],
    deletes_rips: 0,
    digest: 'abc123',
};

const requests: { method: string; path: string; body: unknown }[] = [];

function stubServer(quick: QuickApprove, post?: () => Response) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
        requests.push({ method: request.method, path, body });
        const json = (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
        if (path === '/api/jobs/7/quick-approve' && request.method === 'POST') {
            return post
                ? post()
                : json({ job_id: 7, name: quick.name, added: 2, skipped: 1, message: 'Added 2 tracks to the library, skipped 1.' });
        }
        if (path === '/api/jobs/7/quick-approve') return json(quick);
        if (path === '/api/jobs/7') return json({ id: 7, state: 'review_needed', volume_label: 'FIREFLY_D1', tmdb_name: 'Firefly' });
        if (path === '/api/jobs') return json([]);
        if (path.endsWith('/poster')) return json({ poster_url: null });
        return json({});
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderAt(at = '/review/7/quick') {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [at] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { level: 1, name: 'Firefly S1 disc 1' });
    return router;
}

const posts = () => requests.filter((r) => r.method === 'POST');

describe('the quick-approve screen', () => {
    it('shows what is added and what is skipped, and why', async () => {
        stubServer(ready);
        await renderAt();
        const adding = screen.getByRole('region', { name: 'Adding' });
        expect(within(adding).getByText('S01E02')).toBeInTheDocument();
        expect(within(adding).getByText('S01E03')).toBeInTheDocument();
        const skipping = screen.getByRole('region', { name: 'Skipping' });
        expect(within(skipping).getByText('S01E01')).toBeInTheDocument();
        expect(within(skipping).getByText('Already in the library')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Add to library' })).toBeEnabled();
        expect(screen.getByRole('link', { name: 'Open full review' })).toHaveAttribute('href', '/review/7');
        expect(posts()).toEqual([]);
    });

    it('adds the disc as shown with one tap', async () => {
        stubServer(ready);
        await renderAt();
        fireEvent.click(screen.getByRole('button', { name: 'Add to library' }));
        expect(await screen.findByText('Added 2 tracks to the library, skipped 1.')).toBeInTheDocument();
        expect(posts()).toEqual([{ method: 'POST', path: '/api/jobs/7/quick-approve', body: { expect: 'abc123' } }]);
        expect(screen.getByRole('link', { name: 'Open in History' })).toHaveAttribute('href', '/history/7');
        expect(screen.queryByRole('button', { name: 'Add to library' })).not.toBeInTheDocument();
    });

    it('sends a disc that needs a look to the full review, with the reason', async () => {
        stubServer({ ...ready, ready: false, reason: 'Track #2: Best guess S01E03 at 40%.', adding: [], skipping: [], digest: '' });
        await renderAt();
        expect(screen.getByText('Track #2: Best guess S01E03 at 40%.')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Add to library' })).not.toBeInTheDocument();
        expect(screen.getByRole('link', { name: 'Open full review' })).toBeInTheDocument();
    });

    it('says when quick approve is off', async () => {
        stubServer({ ...ready, enabled: false, ready: false, reason: 'Quick approve is off. Turn it on in Settings, Notifications.' });
        await renderAt();
        expect(screen.getByText(/Quick approve is off/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Add to library' })).not.toBeInTheDocument();
    });

    it('shows the server refusal and does not claim it was added', async () => {
        stubServer(ready, () =>
            new Response(JSON.stringify({ detail: 'The disc changed since you looked. Check it again.' }), {
                status: 409,
                headers: { 'Content-Type': 'application/json' },
            }),
        );
        await renderAt();
        fireEvent.click(screen.getByRole('button', { name: 'Add to library' }));
        expect(await screen.findByText('Not added: The disc changed since you looked. Check it again.')).toBeInTheDocument();
        expect(screen.queryByText(/Added 2 tracks/)).not.toBeInTheDocument();
        // The screen asks again, so it shows the disc as it is now.
        await waitFor(() => expect(requests.filter((r) => r.method === 'GET' && r.path === '/api/jobs/7/quick-approve').length).toBeGreaterThan(1));
    });
});
