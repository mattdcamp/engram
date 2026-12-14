import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';

const track = (index: number, episode: string): ReviewTrack =>
    ({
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
    }) as ReviewTrack;

const tvPlan = (tracks: ReviewTrack[]): ReviewPlan =>
    ({
        job_id: 2,
        content_type: 'tv',
        job_state: 'review_needed',
        review_reason: null,
        extras_policy: 'keep',
        groups: [{ key: 'episodes', label: 'Episodes', title_ids: tracks.map((t) => t.title_id), collapsed: false, summary: '' }],
        tracks,
        blockers: [],
        identity_sources: [],
        primary_action: {
            code: 'file_episodes', label: 'Add 2 episodes to the library', enabled: true, title_id: null,
            requires_confirmation: false, keeps_extras: 0, deletes_rips: 0,
        },
    }) as ReviewPlan;

const episode = (n: number, filed = false) => ({
    episode_code: `S01E0${n}`,
    episode_number: n,
    name: ['', 'Pilot', 'Second', 'Third', 'Fourth', 'Fifth'][n],
    assigned_title_ids: [],
    status: 'missing',
    filed_by: filed ? [{ job_id: 9, disc_number: 1 }] : [],
});

const requests: { method: string; path: string; body: unknown }[] = [];
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

/** A TV disc in review; the destination preview names files from the code, as the organizer does. */
function stubServer(plan: ReviewPlan, roster: unknown) {
    const job = {
        id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'Firefly', tmdb_id: 1437, volume_label: 'FIREFLY_D2',
        detected_season: 1, progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 2, error_message: null,
    } as Job;
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
        requests.push({ method: request.method, path: url.pathname, body });
        if (url.pathname.endsWith('/review/destinations')) {
            const decisions = (body as { decisions: { title_id: number; episode_code: string }[] }).decisions;
            return json({
                destinations: decisions.map((d) => ({
                    title_id: d.title_id,
                    path: null,
                    relative_path: `Firefly/Season 01/Firefly - ${d.episode_code}.mkv`,
                    is_folder: false,
                    // Only an exact single-episode file is "there": nothing is named S01E01-E02 yet.
                    exists: false,
                    problem: null,
                })),
            });
        }
        if (url.pathname.endsWith('/review/batch')) return json({ status: 'reviewed', job_id: 2, count: 1 });
        if (url.pathname === '/api/jobs') return json([job]);
        if (url.pathname.endsWith('/review-plan')) return json(plan);
        if (url.pathname.endsWith('/season-roster')) return json(roster);
        if (url.pathname.endsWith('/titles')) return json([]);
        if (url.pathname.endsWith('/poster')) return json({ poster_url: null });
        if (url.pathname === '/api/config') return json({});
        return json(job);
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
const row = (index: number) => card().querySelector<HTMLElement>(`[data-track="${index}"]`)!;
const batches = () => requests.filter((r) => r.path.endsWith('/review/batch'));

describe('one track, several episodes', () => {
    it('extends a track through a later episode, names the file for both, and sends the run', async () => {
        stubServer(tvPlan([track(1, 'S01E01'), track(2, 'S01E03')]), {
            available: true,
            season_number: 1,
            episodes: [1, 2, 3, 4].map((n) => episode(n)),
        });
        await renderReview();
        const covers = await within(row(1)).findByRole('combobox', { name: 'Also covers, track #1' });
        expect(within(covers).getAllByRole('option').map((o) => o.textContent)).toEqual([
            'only this episode',
            'through E02 · Second',
            'through E03 · Third',
            'through E04 · Fourth',
        ]);
        fireEvent.change(covers, { target: { value: '2' } });

        await waitFor(() => expect(within(row(1)).getByRole('combobox', { name: 'Track #1' })).toHaveValue('S01E01-E02 · Pilot & Second'));
        expect(await within(row(1)).findByText('Firefly/Season 01/Firefly - S01E01-E02.mkv')).toBeInTheDocument();
        const approve = await within(card()).findByRole('button', { name: 'Add 3 episodes to the library' });
        await waitFor(() => expect(approve).toBeEnabled());
        fireEvent.click(approve);
        await waitFor(() => expect(batches()).toHaveLength(1));
        expect(batches()[0].body).toEqual({
            decisions: [
                { title_id: 101, episode_code: 'S01E01-E02' },
                { title_id: 102, episode_code: 'S01E03' },
            ],
        });
    });

    it('blocks approval when the run reaches an episode another track has', async () => {
        stubServer(tvPlan([track(1, 'S01E01'), track(2, 'S01E03')]), {
            available: true,
            season_number: 1,
            episodes: [1, 2, 3, 4].map((n) => episode(n)),
        });
        await renderReview();
        fireEvent.change(await within(row(1)).findByRole('combobox', { name: 'Also covers, track #1' }), { target: { value: '3' } });
        expect(await within(card()).findByRole('button', { name: 'Two tracks have the same episode' })).toBeDisabled();
        expect(within(row(2)).getByText('Another track has this episode too.')).toBeInTheDocument();
    });

    it('skips a run whose episode is in the library by default, and asks before adding it', async () => {
        stubServer(tvPlan([track(1, 'S01E01')]), {
            available: true,
            season_number: 1,
            episodes: [episode(1), episode(2, true), episode(3)],
        });
        await renderReview();
        fireEvent.change(await within(row(1)).findByRole('combobox', { name: 'Also covers, track #1' }), { target: { value: '2' } });

        const skip = await within(card()).findByRole('button', { name: 'Skip 1 already there' });
        await waitFor(() => expect(skip).toBeEnabled());
        expect(within(row(1)).getByRole('button', { name: 'Skip (chosen)' })).toBeInTheDocument();
        // Nothing is at S01E01-E02 to replace: only skip or keep both.
        expect(within(row(1)).queryByRole('button', { name: 'Replace' })).toBeNull();
        expect(batches()).toHaveLength(0);

        fireEvent.click(within(row(1)).getByRole('button', { name: 'Keep both' }));
        const add = await within(card()).findByRole('button', { name: 'Add 2 episodes to the library' });
        fireEvent.click(add);
        await waitFor(() => expect(batches()).toHaveLength(1));
        expect(batches()[0].body).toEqual({
            decisions: [{ title_id: 101, episode_code: 'S01E01-E02', conflict_resolution: 'rename' }],
        });
    });
});
