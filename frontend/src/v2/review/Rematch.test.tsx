import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack, Title } from '../api/queries';
import { applyLiveMessage } from '../live/applyLiveMessage';
import { createAppRouter } from '../router';
import { contestedEpisode, episodeParts, otherSource } from './rematch';

const track = (index: number, extra: Partial<ReviewTrack> = {}): ReviewTrack => ({
    title_id: 100 + index,
    title_index: index,
    duration_seconds: 2640,
    state: 'review',
    group: 'episodes',
    suggested_action: 'keep',
    reason: { code: 'matched', text: 'Matched with confidence', evidence: {} },
    matched_episode: null,
    match_confidence: 0.9,
    video_resolution: '1080p',
    is_extra: false,
    sources: [],
    ...extra,
});

const action: ReviewPlan['primary_action'] = {
    code: 'file_episodes', label: 'Add 2 episodes to the library', enabled: true, title_id: null,
    requires_confirmation: false, keeps_extras: 0, deletes_rips: 0,
};

const tvPlan = (tracks: ReviewTrack[], extra: Partial<ReviewPlan> = {}): ReviewPlan => ({
    job_id: 2,
    content_type: 'tv',
    job_state: 'review_needed',
    review_reason: null,
    extras_policy: 'keep',
    groups: [{ key: 'episodes', label: 'Episodes', title_ids: tracks.map((t) => t.title_id), collapsed: false, summary: '' }],
    tracks,
    blockers: [],
    identity_sources: [],
    primary_action: action,
    ...extra,
});

const roster = {
    available: true,
    season_number: 1,
    episodes: [1, 2, 3].map((n) => ({ episode_code: `S01E0${n}`, episode_number: n, name: `Episode ${n}`, assigned_title_ids: [], status: 'missing' })),
};

const requests: { method: string; path: string; body: unknown }[] = [];
const server: { job: Job; plan: ReviewPlan; titles: Partial<Title>[]; fail?: string } = {} as never;

const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

/** One TV disc in review. A re-match marks its tracks "matching" in the plan, as the server does. */
function stubServer(plan: ReviewPlan, titles: Partial<Title>[] = []) {
    server.job = {
        id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'Firefly', volume_label: 'FIREFLY', detected_season: 1,
        progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 2, error_message: null,
    } as Job;
    server.plan = plan;
    server.titles = titles;
    server.fail = undefined;
    const working = (ids: number[]) => {
        server.plan = {
            ...server.plan,
            tracks: server.plan.tracks.map((t) =>
                ids.includes(t.title_id)
                    ? { ...t, state: 'matching', suggested_action: 'wait', reason: { code: 'in_progress', text: 'Matching', evidence: {} } }
                    : t,
            ),
            blockers: [{ code: 'in_progress', text: `${ids.length} track${ids.length === 1 ? '' : 's'} still working`, count: ids.length }],
        };
    };
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
        requests.push({ method: request.method, path, body });
        if (request.method === 'POST' && path.includes('rematch') && server.fail) return json({ detail: server.fail }, 400);
        const single = /\/titles\/(\d+)\/rematch$/.exec(path);
        if (single) {
            working([Number(single[1])]);
            return json({ status: 'rematching', title_id: Number(single[1]) });
        }
        if (path === '/api/jobs/2/rematch-conflict') {
            const ids = server.plan.tracks.filter((t) => t.matched_episode === (body as { episode_code: string }).episode_code).map((t) => t.title_id);
            working(ids);
            return json({ status: 'rematching', title_ids: ids, skipped: [] });
        }
        if (path === '/api/jobs/2/rematch') {
            server.job = { ...server.job, state: 'matching' };
            working(server.plan.tracks.map((t) => t.title_id));
            return json({ status: 'rematching', job_id: 2 });
        }
        if (path.endsWith('/review/destinations')) {
            const decisions = (body as { decisions: { title_id: number }[] }).decisions;
            return json({ destinations: decisions.map((d) => ({ title_id: d.title_id, path: null, relative_path: null, is_folder: false, exists: false, problem: null })) });
        }
        if (path === '/api/jobs') return json([server.job]);
        if (path.endsWith('/review-plan')) return json({ ...server.plan, job_state: server.job.state });
        if (path.endsWith('/season-roster')) return json(roster);
        if (path.endsWith('/titles')) return json(server.titles);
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
    return { router, queryClient };
}

const card = () => document.querySelector<HTMLElement>('[data-card="2"]')!;
const row = (index: number) => card().querySelector<HTMLElement>(`[data-track="${index}"]`)!;
const posts = () => requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/review/destinations'));

describe('re-matching from review', () => {
    it('re-matches one track closely, and holds the disc until its answer is back', async () => {
        stubServer(tvPlan([track(1, { matched_episode: 'S01E01' }), track(2, { matched_episode: 'S01E02' })]));
        await renderReview();
        expect(await within(card()).findByRole('button', { name: 'Add 2 episodes to the library' })).toBeEnabled();

        fireEvent.click(within(row(2)).getByRole('button', { name: 'Re-match' }));
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(posts()[0]).toEqual({
            method: 'POST',
            path: '/api/jobs/2/titles/102/rematch',
            body: { source_preference: 'engram', deep: true },
        });
        // The plan now has the track working: nothing can be approved on the old answers.
        expect(await within(card()).findByRole('button', { name: 'Wait: 1 track still working' })).toBeDisabled();
        expect(within(card()).getByText('Matching track #2 again. Its answer appears here when it is done.')).toBeInTheDocument();
        expect(within(row(2)).queryByRole('combobox')).toBeNull();
    });

    it('switches a track between TheDiscDB and Engram, when it has both', async () => {
        stubServer(tvPlan([track(1, { matched_episode: 'S01E01' }), track(2, { matched_episode: 'S01E02' })]), [
            { id: 101, match_details: '{}', discdb_match_details: '{"matched_episode":"S01E01"}', match_source: 'engram' },
            { id: 102, match_details: '{}', discdb_match_details: null, match_source: 'engram' },
        ]);
        await renderReview();
        fireEvent.click(await within(row(1)).findByRole('button', { name: "Use TheDiscDB's match" }));
        expect(within(row(2)).queryByRole('button', { name: /TheDiscDB's match/ })).toBeNull();
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(posts()[0]).toEqual({
            method: 'POST',
            path: '/api/jobs/2/titles/101/rematch',
            body: { source_preference: 'discdb', deep: false },
        });
    });

    it('offers Engram again for a track using TheDiscDB', async () => {
        stubServer(tvPlan([track(1, { matched_episode: 'S01E01' })]), [
            { id: 101, match_details: '{}', discdb_match_details: '{}', match_source: 'discdb' },
        ]);
        await renderReview();
        expect(await within(row(1)).findByRole('button', { name: "Use Engram's match" })).toBeEnabled();
    });

    it('re-matches every track on a contested episode', async () => {
        const conflict = { code: 'episode_conflict' as const, text: 'Another track matched S01E01 too', evidence: {} };
        stubServer(
            tvPlan(
                [
                    track(1, { matched_episode: 'S01E01', suggested_action: 'assign', reason: conflict }),
                    track(2, { matched_episode: 'S01E01', suggested_action: 'assign', reason: conflict }),
                ],
                { primary_action: { ...action, code: 'choose', label: 'Two tracks have the same episode', enabled: false } },
            ),
        );
        await renderReview();
        expect(await within(card()).findByRole('button', { name: 'Two tracks have the same episode' })).toBeDisabled();
        fireEvent.click(within(row(1)).getByRole('button', { name: 'Re-match the tracks on S01E01' }));
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(posts()[0]).toEqual({ method: 'POST', path: '/api/jobs/2/rematch-conflict', body: { episode_code: 'S01E01' } });
        expect(await within(card()).findByText('Matching #1, #2 on S01E01 again, more closely.')).toBeInTheDocument();
        expect(within(card()).getByRole('button', { name: 'Wait: 2 tracks still working' })).toBeDisabled();
    });

    it('re-matches the ticked tracks', async () => {
        stubServer(tvPlan([track(1, { matched_episode: 'S01E01' }), track(2, { matched_episode: 'S01E02' }), track(3)]));
        await renderReview();
        fireEvent.click(await within(row(1)).findByRole('checkbox', { name: 'Select track #1' }));
        fireEvent.click(within(row(3)).getByRole('checkbox', { name: 'Select track #3' }));
        fireEvent.click(within(card()).getByRole('toolbar', { name: 'Select tracks' }).querySelector<HTMLElement>('[data-command="review.rematch-selected"]')!);
        await waitFor(() => expect(posts()).toHaveLength(2));
        expect(posts().map((r) => [r.path, r.body])).toEqual([
            ['/api/jobs/2/titles/101/rematch', { source_preference: 'engram', deep: false }],
            ['/api/jobs/2/titles/103/rematch', { source_preference: 'engram', deep: false }],
        ]);
        expect(await within(card()).findByText('Matching 2 tracks again. Their answers appear here when they are done.')).toBeInTheDocument();
    });

    it('re-matches the whole disc after asking, and keeps it open while it runs', async () => {
        stubServer(tvPlan([track(1, { matched_episode: 'S01E01' }), track(2, { matched_episode: 'S01E02' })]));
        const { router, queryClient } = await renderReview();
        fireEvent.click(await within(card()).findByRole('button', { name: 'Re-match all tracks' }));
        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent('The choices on this page are dropped.');
        expect(posts()).toEqual([]);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Re-match all' }));

        await waitFor(() => expect(posts()).toEqual([{ method: 'POST', path: '/api/jobs/2/rematch', body: { source_preference: 'engram' } }]));
        expect(await within(card()).findByText(/matching this disc's tracks again/)).toBeInTheDocument();
        expect(router.state.location.pathname).toBe('/review/2');
        expect(document.querySelector('[data-progress]')).toHaveTextContent('0 of 1 done');
        // Out of review: nothing on the card can approve it.
        expect(await within(card()).findByRole('button', { name: 'Matching again…' })).toBeDisabled();
        expect(within(card()).queryByRole('button', { name: /Add .* to the library/ })).toBeNull();
        expect(within(card()).queryByRole('button', { name: 'Re-match all tracks' })).toBeNull();

        // Matching ends with new answers: the live update brings the disc back, answers and all.
        server.job = { ...server.job, state: 'review_needed' };
        server.plan = tvPlan([track(1, { matched_episode: 'S01E03' }), track(2, { matched_episode: 'S01E02' })]);
        applyLiveMessage(queryClient, { type: 'job_update', job_id: 2, state: 'review_needed' } as never);
        await waitFor(() => expect(within(row(1)).getByRole('combobox', { name: 'Track #1' })).toHaveValue('S01E03 · Episode 3'));
        expect(await within(card()).findByRole('button', { name: 'Add 2 episodes to the library' })).toBeEnabled();
    });

    it('shows the server’s reason when a re-match is refused', async () => {
        stubServer(tvPlan([track(1, { matched_episode: 'S01E01' })]));
        server.fail = 'Staging file not found for title 101';
        await renderReview();
        fireEvent.click(await within(row(1)).findByRole('button', { name: 'Re-match' }));
        expect(await within(card()).findByRole('alert')).toHaveTextContent('Staging file not found for title 101');
    });

    it('offers no re-match on a movie disc', async () => {
        stubServer(
            tvPlan([track(0, { group: 'features', suggested_action: 'feature' })], {
                content_type: 'movie',
                primary_action: { ...action, code: 'file_movie', label: 'Add #0 to the library as the movie', title_id: 100 },
            }),
        );
        await renderReview();
        await within(card()).findByRole('button', { name: 'Add #0 to the library as the movie' });
        expect(within(card()).queryByRole('button', { name: /Re-match/ })).toBeNull();
    });
});

describe('re-match helpers', () => {
    it('splits a code into the episodes it claims', () => {
        expect(episodeParts('s01e01e02')).toEqual(['S01E01', 'S01E02']);
    });

    it('finds the episode a track shares with another, only when the server has it there', () => {
        const a = track(1, { matched_episode: 'S01E01E02' });
        const b = track(2, { matched_episode: 'S01E02' });
        expect(contestedEpisode(a, [a, b], new Map())).toBe('S01E02');
        // A clash made only on the page is not one the server can re-match.
        expect(contestedEpisode(b, [a, b], new Map([[102, 'S01E03'], [101, 'S01E03']]))).toBeNull();
    });

    it('offers the other source only when a track has both', () => {
        expect(otherSource({ discdb_match_details: '{}', match_details: '{}', match_source: 'engram' })).toBe('discdb');
        expect(otherSource({ discdb_match_details: '{}', match_details: '{}', match_source: 'discdb' })).toBe('engram');
        expect(otherSource({ discdb_match_details: null, match_details: '{}', match_source: 'engram' })).toBeNull();
        expect(otherSource(undefined)).toBeNull();
    });
});
