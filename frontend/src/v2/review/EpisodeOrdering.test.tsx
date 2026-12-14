import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';
import { effectiveOrdering, orderingHeading, orderingMove, tvdbSuggestion } from './ordering';

const track = (index: number, episode: string): ReviewTrack => ({
    title_id: 100 + index,
    title_index: index,
    duration_seconds: 2640,
    state: 'review',
    group: 'episodes',
    suggested_action: 'keep',
    reason: { code: 'matched', text: 'Matched with confidence', evidence: {} },
    matched_episode: episode,
    match_confidence: 0.9,
    video_resolution: '1080p',
    is_extra: false,
    sources: [],
});

const plan: ReviewPlan = {
    job_id: 2,
    content_type: 'tv',
    job_state: 'review_needed',
    review_reason: null,
    extras_policy: 'keep',
    groups: [{ key: 'episodes', label: 'Episodes', title_ids: [101], collapsed: false, summary: '' }],
    tracks: [track(1, 'S01E01')],
    blockers: [],
    identity_sources: [],
    primary_action: {
        code: 'file_episodes', label: 'Add 1 episode to the library', enabled: true, title_id: null,
        requires_confirmation: false, keeps_extras: 0, deletes_rips: 0,
    },
};

const option = (ordering: string, label: string, diverges = false) => ({ ordering, label, diverges, tmdb_type: 0, projection: {} });

const baseRoster = {
    available: true,
    season_number: 1,
    show_id: 55,
    episode_source: 'tmdb',
    current_ordering: 'aired',
    ordering_available: true,
    ordering_diverges: true,
    ordering_options: [option('aired', 'Aired order'), option('dvd', 'DVD order', true), option('tvdb', 'TheTVDB', true)],
    tvdb_suggestion: null as unknown,
    namespace_note: null as string | null,
    episodes: [{ episode_code: 'S01E01', episode_number: 1, name: 'Pilot', assigned_title_ids: [], status: 'missing' }],
};

const requests: { method: string; path: string; body: unknown }[] = [];
const server = { job: {} as Job, roster: baseRoster, fail: null as { path: string; status: number; detail: string } | null };

const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function stubServer(roster: Partial<typeof baseRoster> = {}) {
    server.job = {
        id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'Justice League', volume_label: 'JL', detected_season: 1,
        progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 1, error_message: null,
    } as Job;
    server.roster = { ...baseRoster, ...roster };
    server.fail = null;
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method !== 'GET' ? await request.json().catch(() => null) : null;
        requests.push({ method: request.method, path, body });
        if (server.fail && request.method !== 'GET' && path === server.fail.path) return json({ detail: server.fail.detail }, server.fail.status);
        if (path === '/api/jobs/2/episode-namespace') {
            server.job = { ...server.job, state: 'matching' };
            return json({ job_id: 2, episode_namespace: (body as { namespace: string }).namespace });
        }
        if (path === '/api/shows/55/ordering') {
            server.roster = { ...server.roster, current_ordering: (body as { ordering: string }).ordering };
            return json({ tmdb_id: 55, ordering: (body as { ordering: string }).ordering });
        }
        if (path === '/api/shows/55/tvdb-suggestion/dismiss') {
            server.roster = { ...server.roster, tvdb_suggestion: null };
            return json({ tmdb_id: 55, tvdb_suggestion_dismissed: true });
        }
        if (path.endsWith('/review/destinations')) return json({ destinations: [] });
        if (path === '/api/jobs') return json([server.job]);
        if (path.endsWith('/review-plan')) return json({ ...plan, job_state: server.job.state });
        if (path.endsWith('/season-roster')) return json(server.roster);
        if (path.endsWith('/titles')) return json([]);
        if (path.endsWith('/poster')) return json({ poster_url: null });
        if (path === '/api/config') return json({});
        return json(server.job);
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderReview() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/review/2'] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { level: 1 });
}

const card = () => document.querySelector<HTMLElement>('[data-card="2"]')!;
const writes = () => requests.filter((r) => r.method !== 'GET' && !r.path.endsWith('/review/destinations'));
const ordering = () => within(card()).findByRole('group', { name: 'This show is numbered differently across releases' });

describe('episode ordering in review', () => {
    it('shows the orderings with the one in use pressed', async () => {
        stubServer();
        await renderReview();
        const group = await ordering();
        expect(within(group).getByRole('button', { name: 'Aired order' })).toHaveAttribute('aria-pressed', 'true');
        expect(within(group).getByRole('button', { name: 'DVD order •' })).toHaveAttribute('aria-pressed', 'false');
        expect(within(group).getByRole('link', { name: 'TheTVDB' })).toHaveAttribute('href', 'https://thetvdb.com');
    });

    it('sets the show to DVD order straight away, without matching again', async () => {
        stubServer();
        await renderReview();
        fireEvent.click(within(await ordering()).getByRole('button', { name: 'DVD order •' }));
        await waitFor(() => expect(writes()).toEqual([{ method: 'PUT', path: '/api/shows/55/ordering', body: { ordering: 'dvd' } }]));
        expect(screen.queryByRole('dialog')).toBeNull();
        await waitFor(() => expect(within(card()).getByRole('button', { name: 'DVD order' })).toHaveAttribute('aria-pressed', 'true'));
    });

    it('switches the disc to TheTVDB numbering after asking, and holds it while it matches again', async () => {
        stubServer();
        await renderReview();
        fireEvent.click(within(await ordering()).getByRole('button', { name: 'TheTVDB •' }));
        const dialog = await screen.findByRole('dialog', { name: 'Switch to TheTVDB numbering?' });
        expect(writes()).toEqual([]);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Switch' }));
        await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: '/api/jobs/2/episode-namespace', body: { namespace: 'tvdb' } }]));
        expect(await within(card()).findByText(/matching this disc's tracks again/)).toBeInTheDocument();
        expect(await within(card()).findByRole('button', { name: 'Matching again…' })).toBeDisabled();
    });

    it('retries matching when the ordering in use is picked again', async () => {
        stubServer();
        await renderReview();
        fireEvent.click(within(await ordering()).getByRole('button', { name: 'Aired order' }));
        fireEvent.click(within(await screen.findByRole('dialog', { name: 'Match this disc again?' })).getByRole('button', { name: 'Match again' }));
        await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: '/api/jobs/2/episode-namespace', body: { namespace: 'tmdb' } }]));
    });

    it('leaves TheTVDB for DVD order: back to TMDB numbering, then the show order', async () => {
        stubServer({ episode_source: 'tvdb', current_ordering: 'tvdb' });
        await renderReview();
        const group = await ordering();
        expect(within(group).getByRole('button', { name: 'TheTVDB' })).toHaveAttribute('aria-pressed', 'true');
        fireEvent.click(within(group).getByRole('button', { name: 'DVD order •' }));
        fireEvent.click(within(await screen.findByRole('dialog', { name: 'Switch back to TMDB numbering?' })).getByRole('button', { name: 'Switch' }));
        await waitFor(() =>
            expect(writes()).toEqual([
                { method: 'POST', path: '/api/jobs/2/episode-namespace', body: { namespace: 'tmdb' } },
                { method: 'PUT', path: '/api/shows/55/ordering', body: { ordering: 'dvd' } },
            ]),
        );
    });

    it('offers TheTVDB when it numbers the season differently, and can dismiss that', async () => {
        stubServer({ tvdb_suggestion: { season: 1, tmdb: 24, tvdb: 26 } });
        await renderReview();
        const notice = await within(card()).findByText(/TheTVDB numbers season 1 differently \(26 episodes; TMDB has 24\)/);
        expect(within(notice.parentElement!).getByRole('button', { name: 'Switch to TheTVDB numbering' })).toBeEnabled();
        fireEvent.click(within(notice.parentElement!).getByRole('button', { name: 'Dismiss' }));
        await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: '/api/shows/55/tvdb-suggestion/dismiss', body: null }]));
        await waitFor(() => expect(card().querySelector('[data-tvdb-suggestion]')).toBeNull());
    });

    it('switches from the suggestion too', async () => {
        stubServer({ tvdb_suggestion: { season: 1, tmdb: 24, tvdb: 26 } });
        await renderReview();
        fireEvent.click(await within(card()).findByRole('button', { name: 'Switch to TheTVDB numbering' }));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Switch' }));
        await waitFor(() => expect(writes()).toEqual([{ method: 'POST', path: '/api/jobs/2/episode-namespace', body: { namespace: 'tvdb' } }]));
    });

    it('shows the server’s reason when a switch is refused', async () => {
        stubServer();
        server.fail = { path: '/api/jobs/2/episode-namespace', status: 503, detail: 'TheTVDB is unavailable right now; numbering was not changed.' };
        await renderReview();
        fireEvent.click(within(await ordering()).getByRole('button', { name: 'TheTVDB •' }));
        fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Switch' }));
        expect(await within(card()).findByRole('alert')).toHaveTextContent('TheTVDB is unavailable right now; numbering was not changed.');
        expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('shows nothing when the show has one numbering', async () => {
        stubServer({ ordering_available: false, ordering_diverges: false, ordering_options: [option('aired', 'Aired order')] });
        await renderReview();
        await within(card()).findByRole('button', { name: 'Add 1 episode to the library' });
        expect(card().querySelector('[data-ordering]')).toBeNull();
    });
});

describe('ordering rules', () => {
    it('treats a disc that fell back from TheTVDB as aired', () => {
        expect(effectiveOrdering({ current_ordering: 'tvdb', episode_source: 'tmdb' })).toBe('aired');
        expect(effectiveOrdering({ current_ordering: 'dvd', episode_source: 'tvdb' })).toBe('tvdb');
        // ...so aired there is a real pick (back to the show's TMDB order), not a retry.
        expect(orderingMove({ current_ordering: 'tvdb', episode_source: 'tmdb' }, 'aired')).toEqual({ kind: 'show', ordering: 'aired' });
    });

    it('works out what a pick does', () => {
        const aired = { current_ordering: 'aired', episode_source: 'tmdb' };
        expect(orderingMove(aired, 'dvd')).toEqual({ kind: 'show', ordering: 'dvd' });
        expect(orderingMove(aired, 'tvdb')).toEqual({ kind: 'numbering', namespace: 'tvdb', retry: false });
        expect(orderingMove(aired, 'aired')).toEqual({ kind: 'numbering', namespace: 'tmdb', retry: true });
        const tvdb = { current_ordering: 'tvdb', episode_source: 'tvdb' };
        expect(orderingMove(tvdb, 'tvdb')).toEqual({ kind: 'numbering', namespace: 'tvdb', retry: true });
        expect(orderingMove(tvdb, 'aired')).toEqual({ kind: 'numbering', namespace: 'tmdb', retry: false, then: undefined });
    });

    it('names the choice only when there is one', () => {
        expect(orderingHeading(undefined)).toBeNull();
        expect(orderingHeading({ ordering_available: true, ordering_diverges: false, ordering_options: [option('aired', 'Aired'), option('tvdb', 'TheTVDB')] })).toBe(
            'Switch to TheTVDB if this disc follows its numbering',
        );
        expect(orderingHeading({ ordering_available: true, ordering_diverges: false, ordering_options: [option('aired', 'Aired')] })).toBeNull();
    });

    it('reads the suggestion only when it is whole', () => {
        expect(tvdbSuggestion({ season: 1, tmdb: 24, tvdb: 26 })).toEqual({ season: 1, tmdb: 24, tvdb: 26 });
        expect(tvdbSuggestion({ season: 1 })).toBeNull();
        expect(tvdbSuggestion(null)).toBeNull();
    });
});
