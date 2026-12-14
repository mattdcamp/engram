import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';
import { seasonChoices, seasonName } from './season';

const track: ReviewTrack = {
    title_id: 101,
    title_index: 1,
    duration_seconds: 1500,
    state: 'review',
    group: 'episodes',
    suggested_action: 'assign',
    reason: { code: 'unmatched', text: 'No episode matched', evidence: {} },
    matched_episode: null,
    match_confidence: 0,
    video_resolution: '1080p',
    is_extra: false,
    sources: [],
} as ReviewTrack;

const plan: ReviewPlan = {
    job_id: 2,
    content_type: 'tv',
    job_state: 'review_needed',
    review_reason: null,
    extras_policy: 'keep',
    groups: [{ key: 'episodes', label: 'Episodes', title_ids: [101], collapsed: false, summary: '' }],
    tracks: [track],
    blockers: [{ code: 'season_unknown', text: 'Which season is this disc?', count: 1 }],
    identity_sources: [],
    primary_action: {
        code: 'choose', label: 'Choose 1 more', enabled: false, title_id: null,
        requires_confirmation: false, keeps_extras: 0, deletes_rips: 0,
    },
} as ReviewPlan;

const specials = {
    available: true,
    season_number: 0,
    episodes: [
        { episode_code: 'S00E01', episode_number: 1, name: 'The Making Of', assigned_title_ids: [], status: 'missing', filed_by: [{ job_id: 9 }] },
        { episode_code: 'S00E02', episode_number: 2, name: 'Christmas Special', assigned_title_ids: [], status: 'missing', filed_by: [] },
    ],
};

const requests: { method: string; path: string; body: unknown }[] = [];
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

function stubServer() {
    const job = {
        id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'Doctor Who', tmdb_id: 57243, volume_label: 'DW_SPECIALS',
        detected_season: null, progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 1, error_message: null,
    } as Job;
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
        requests.push({ method: request.method, path: url.pathname + url.search, body });
        if (url.pathname.endsWith('/review/destinations')) {
            const decisions = (body as { decisions: { title_id: number; episode_code: string }[] }).decisions;
            return json({
                destinations: decisions.map((d) => ({
                    title_id: d.title_id,
                    path: null,
                    relative_path: `Doctor Who/Season 00/Doctor Who - ${d.episode_code}.mkv`,
                    is_folder: false,
                    exists: false,
                    problem: null,
                })),
            });
        }
        if (url.pathname === '/api/jobs') return json([job]);
        if (url.pathname.endsWith('/review-plan')) return json(plan);
        if (url.pathname.endsWith('/season-roster')) {
            return url.searchParams.get('season') === '0'
                ? json(specials)
                : json({ available: false, season_number: null, season_count: 3, reason: 'Show or season not identified yet' });
        }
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

describe('season names', () => {
    it('lists the specials first, by name', () => {
        expect(seasonChoices(2)).toEqual([0, 1, 2]);
        expect(seasonName(0)).toBe('Specials');
        expect(seasonName(3)).toBe('Season 3');
    });
});

describe('specials in review', () => {
    it('offers Specials in the season picker and follows it in the episode list, progress and destination', async () => {
        stubServer();
        await renderReview();
        const season = await within(card()).findByRole('combobox', { name: /^Season/ });
        const options = within(season).getAllByRole('option').map((o) => o.textContent);
        expect(options.slice(0, 4)).toEqual(['Choose…', 'Specials', 'Season 1', 'Season 2']);

        fireEvent.change(season, { target: { value: '0' } });
        await waitFor(() => expect(requests.some((r) => r.path === '/api/jobs/2/season-roster?season=0')).toBe(true));
        expect(await within(card()).findByText('Specials: 1 of 2 episodes are in the library.')).toBeInTheDocument();

        const picker = within(card()).getByRole('combobox', { name: 'Track #1' });
        const user = userEvent.setup();
        await user.click(picker);
        await user.clear(picker);
        await user.type(picker, 'christmas');
        const found = await screen.findAllByRole('option');
        expect(found.map((o) => o.textContent)).toEqual(['S00E02 · Christmas Special']);
        fireEvent.click(found[0]);

        expect(await within(card()).findByText('This disc completes the specials.')).toBeInTheDocument();
        expect(await within(card()).findByText('Doctor Who/Season 00/Doctor Who - S00E02.mkv')).toBeInTheDocument();
        expect(within(card()).getByRole('button', { name: 'Add 1 episode to the library' })).toBeEnabled();
    });
});
