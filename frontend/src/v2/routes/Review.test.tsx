import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    jobKey,
    jobsKey,
    reviewPlanKey,
    rosterQuery,
    type Job,
    type ReviewPlan,
    type ReviewTrack,
} from '../api/queries';
import { createAppRouter } from '../router';

const track = (index: number, extra: Partial<ReviewTrack>): ReviewTrack => ({
    title_id: 100 + index,
    title_index: index,
    duration_seconds: 600,
    state: 'review',
    group: 'extras',
    suggested_action: 'none',
    reason: { code: 'too_short', text: '10 min: too short to be the feature', evidence: {} },
    matched_episode: null,
    match_confidence: 0,
    video_resolution: '4K',
    is_extra: false,
    ...extra,
});

const moviePlan: ReviewPlan = {
    job_id: 1,
    content_type: 'movie',
    job_state: 'review_needed',
    review_reason: 'Multiple feature-length titles found. Please select the correct version.',
    extras_policy: 'skip',
    groups: [
        { key: 'features', label: 'Feature', title_ids: [100, 103], collapsed: false, summary: '2 tracks · 1:53:12 to 1:57:36' },
        { key: 'alternates', label: 'Alternate versions', title_ids: [], collapsed: true, summary: 'None' },
        { key: 'extras', label: 'Extras', title_ids: [105, 106], collapsed: true, summary: '2 tracks · 0:30 to 14:10' },
    ],
    tracks: [
        track(0, {
            group: 'features', duration_seconds: 7056, suggested_action: 'feature',
            reason: { code: 'likely_original', text: 'Likely the original version', evidence: { minutes: 118 } },
        }),
        track(3, {
            group: 'features', duration_seconds: 6792, suggested_action: 'discard',
            reason: { code: 'feature_candidate', text: 'Another feature-length cut, −5 min from #0', evidence: {} },
        }),
        track(5, { duration_seconds: 30 }),
        track(6, { duration_seconds: 850 }),
    ],
    blockers: [{ code: 'runtime_mismatch', text: 'Feature is 118 min; Blade Runner 2049 runs 164 min on TMDB.', count: 0 }],
    primary_action: {
        code: 'file_movie', label: 'File #0 as the movie, skip 3 others', enabled: true, title_id: 100,
        requires_confirmation: true, keeps_extras: 0, deletes_rips: 0,
    },
};

const tvPlan: ReviewPlan = {
    ...moviePlan,
    content_type: 'tv',
    review_reason: null,
    extras_policy: 'keep',
    groups: [
        { key: 'episodes', label: 'Episodes', title_ids: [101, 102], collapsed: false, summary: '2 tracks' },
        { key: 'extras', label: 'Extras', title_ids: [103], collapsed: false, summary: '1 track' },
    ],
    tracks: [
        track(1, {
            group: 'episodes', suggested_action: 'keep', matched_episode: 'S01E01', match_confidence: 0.92,
            reason: { code: 'matched', text: 'Matched S01E01 (92%)', evidence: {} },
        }),
        track(2, {
            group: 'episodes', suggested_action: 'assign', matched_episode: 'S01E02', match_confidence: 0.41,
            reason: { code: 'low_confidence', text: 'Best guess S01E02 at 41%', evidence: {} },
        }),
        track(3, { group: 'extras', suggested_action: 'extra', reason: { code: 'extra', text: 'Short: an extra', evidence: {} } }),
    ],
    blockers: [{ code: 'needs_choice', text: '1 track needs an episode', count: 1 }],
    primary_action: { code: 'choose', label: 'Choose 1 more', enabled: false, title_id: null, requires_confirmation: false, keeps_extras: 0, deletes_rips: 0, },
};

const roster = {
    available: true,
    season_number: 1,
    episodes: [1, 2, 3].map((n) => ({
        episode_code: `S01E0${n}`, episode_number: n, name: ['Serenity', 'The Train Job', 'Bushwhacked'][n - 1],
        assigned_title_ids: [], status: 'missing' as const,
    })),
};

const requests: { method: string; path: string; body: unknown }[] = [];

/** A server where the action works and the disc then leaves review. */
function stubServer() {
    let filed = false;
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method === 'POST' ? await request.json() : null;
        requests.push({ method: request.method, path, body });
        const json = (data: unknown) =>
            new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (request.method === 'POST') {
            filed = true;
            return json({ status: 'reviewed' });
        }
        if (path === '/api/jobs') return json([]);
        if (path === '/api/jobs/1') return json({ id: 1, state: filed ? 'completed' : 'review_needed' });
        return json(path.endsWith('review-plan') ? moviePlan : {});
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderReview(plan: ReviewPlan) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    queryClient.setQueryData(jobKey(1), {
        id: 1, state: 'review_needed', content_type: plan.content_type, tmdb_name: 'Blade Runner', tmdb_year: 1982,
        volume_label: 'BLADE_RUNNER',
    } as Job);
    queryClient.setQueryData(reviewPlanKey(1), plan);
    queryClient.setQueryData(rosterQuery(1).queryKey, roster);
    queryClient.setQueryData(jobsKey(), []);
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/v2/review/1'] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { level: 1 });
    return router;
}

describe('Review v2', () => {
    it('shows the disc, its groups and a reason on every track', async () => {
        await renderReview(moviePlan);
        expect(screen.getByRole('heading', { name: 'Blade Runner (1982)' })).toBeInTheDocument();
        expect(screen.getByText('Movie · 4 tracks')).toBeInTheDocument();

        const features = document.querySelector<HTMLDetailsElement>('[data-group="features"]')!;
        expect(features.open).toBe(true);
        const original = within(features).getByText('#0').closest('li')!;
        expect(original).toHaveTextContent('1:57:36');
        expect(original).toHaveTextContent('Likely the original version');
        expect(original).toHaveTextContent('File as the movie');

        const extras = document.querySelector<HTMLDetailsElement>('[data-group="extras"]')!;
        expect(extras.open).toBe(false);
        expect(extras).toHaveTextContent('2 tracks · 0:30 to 14:10');
        expect(document.querySelector('[data-group="alternates"]')).toBeNull();
        expect(document.querySelector('[data-blocker="runtime_mismatch"]')).toHaveTextContent('runs 164 min');
    });

    it('files another cut as the movie, after confirming, then goes home', async () => {
        stubServer();
        const router = await renderReview(moviePlan);
        const cut = document.querySelector('[data-track="3"]')!;
        fireEvent.click(within(cut as HTMLElement).getByRole('button', { name: 'Use this cut' }));
        fireEvent.click(screen.getByRole('button', { name: 'File #3 as the movie, skip 3 others' }));

        const dialog = screen.getByRole('dialog', { name: 'File #3 as the movie, skip 3 others?' });
        expect(dialog).toHaveTextContent('The other rips of this disc are deleted.');
        expect(dialog).toHaveTextContent('runs 164 min');
        fireEvent.change(within(dialog).getByLabelText(/Edition/), { target: { value: 'Final Cut' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'File it' }));

        await waitFor(() => expect(router.state.location.pathname).toBe('/'));
        expect(requests.find((r) => r.method === 'POST')).toEqual({
            method: 'POST', path: '/api/jobs/1/review', body: { title_id: 103, edition: 'Final Cut' },
        });
    });

    it('nothing is filed when the confirmation is cancelled', async () => {
        stubServer();
        await renderReview(moviePlan);
        fireEvent.click(screen.getByRole('button', { name: 'File #0 as the movie, skip 3 others' }));
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(requests.filter((r) => r.method === 'POST')).toEqual([]);
    });

    it('files a TV disc once every track has an episode, extra or skip', async () => {
        stubServer();
        const router = await renderReview(tvPlan);
        const file = () => screen.getByRole('button', { name: /^(File|Choose|Two)/ });
        expect(file()).toHaveTextContent('Choose 1 more');
        expect(file()).toBeDisabled();

        const picker = screen.getByRole('combobox', { name: 'Track #2' });
        expect(within(picker).getByRole('option', { name: 'S01E02 · The Train Job · best guess' })).toBeInTheDocument();

        fireEvent.change(picker, { target: { value: 'S01E01' } });
        expect(file()).toHaveTextContent('Two tracks have the same episode');
        expect(file()).toBeDisabled();

        fireEvent.change(picker, { target: { value: 'S01E02' } });
        expect(file()).toHaveTextContent('File 2 episodes and 1 extra');
        fireEvent.click(file());

        await waitFor(() => expect(router.state.location.pathname).toBe('/'));
        expect(requests.find((r) => r.method === 'POST')).toEqual({
            method: 'POST',
            path: '/api/jobs/1/review/batch',
            body: {
                decisions: [
                    { title_id: 101, episode_code: 'S01E01' },
                    { title_id: 102, episode_code: 'S01E02' },
                    { title_id: 103, episode_code: 'extra' },
                ],
            },
        });
    });

    it("shows the server's reason when filing fails, and stays", async () => {
        vi.stubGlobal('fetch', async () =>
            new Response(JSON.stringify({ detail: 'Job is not awaiting review' }), {
                status: 400, headers: { 'Content-Type': 'application/json' },
            }),
        );
        const router = await renderReview(tvPlan);
        fireEvent.change(screen.getByRole('combobox', { name: 'Track #2' }), { target: { value: 'skip' } });
        fireEvent.click(screen.getByRole('button', { name: 'File 1 episode and 1 extra' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Job is not awaiting review');
        expect(router.state.location.pathname).toBe('/review/1');
    });
});
