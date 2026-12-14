import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';

const track = (index: number, extra: Partial<ReviewTrack> = {}): ReviewTrack =>
    ({
        title_id: 100 + index,
        title_index: index,
        duration_seconds: 2640,
        state: 'review',
        group: 'episodes',
        suggested_action: 'assign',
        reason: { code: 'unmatched', text: 'No episode matched', evidence: {} },
        matched_episode: null,
        match_confidence: 0,
        video_resolution: '1080p',
        is_extra: false,
        sources: [],
        ...extra,
    }) as ReviewTrack;

const tracks = [
    track(1, { suggested_action: 'keep', matched_episode: 'S01E02', reason: { code: 'matched', text: 'Matched', evidence: {} } }),
    track(2),
];

const plan = {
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
        code: 'choose', label: 'Choose 1 more', enabled: false, title_id: null,
        requires_confirmation: false, keeps_extras: 0, deletes_rips: 0,
    },
} as ReviewPlan;

const roster = {
    available: true,
    season_number: 1,
    episodes: [
        { episode_code: 'S01E01', episode_number: 1, name: 'Serenity', assigned_title_ids: [], status: 'in_library', filed_by: [{ job_id: 9, disc_number: 1, volume_label: 'FIREFLY_D1' }] },
        { episode_code: 'S01E02', episode_number: 2, name: 'The Train Job', assigned_title_ids: [], status: 'missing', filed_by: [] },
        { episode_code: 'S01E03', episode_number: 3, name: 'Bushwhacked', assigned_title_ids: [], status: 'missing', filed_by: [] },
    ],
};

const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

function stubServer() {
    const job = {
        id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'Firefly', tmdb_id: 1437, volume_label: 'FIREFLY_D2',
        detected_season: 1, progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 2, error_message: null,
    } as Job;
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
        if (url.pathname.endsWith('/review/destinations')) {
            const decisions = (body as { decisions: { title_id: number }[] }).decisions;
            return json({ destinations: decisions.map((d) => ({ title_id: d.title_id, path: null, relative_path: null, is_folder: false, exists: false, problem: null })) });
        }
        if (url.pathname === '/api/jobs') return json([job]);
        if (url.pathname.endsWith('/review-plan')) return json(plan);
        if (url.pathname.endsWith('/season-roster')) return json(roster);
        if (url.pathname.endsWith('/titles')) return json([]);
        if (url.pathname.endsWith('/poster')) return json({ poster_url: null });
        if (url.pathname === '/api/config') return json({});
        return json(job);
    });
}

afterEach(() => vi.unstubAllGlobals());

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

describe('library marks in review', () => {
    it('marks episodes in the library and on other tracks in the picker', async () => {
        stubServer();
        await renderReview();
        const picker = await within(row(2)).findByRole('combobox', { name: 'Track #2' });
        const user = userEvent.setup();
        await user.click(picker);
        await user.clear(picker);
        await user.type(picker, 's1');
        const options = await screen.findAllByRole('option');
        expect(options.map((o) => o.textContent)).toEqual([
            'S01E01 · Serenity(in library, Disc 1)',
            'S01E02 · The Train Job(also #1)',
            'S01E03 · Bushwhacked',
        ]);
        fireEvent.click(options[2]);
        // The box shows the episode, not the note.
        await waitFor(() => expect(picker).toHaveValue('S01E03 · Bushwhacked'));
    });

    it('lists every episode of the season with the track that has it', async () => {
        stubServer();
        await renderReview();
        const list = await waitFor(() => {
            const found = card().querySelector<HTMLElement>('[data-season-episodes]');
            expect(found).not.toBeNull();
            return found!;
        });
        expect(list).toHaveTextContent('1 in library · 1 on this disc · 1 not yet');
        const notes = () =>
            [...list.querySelectorAll<HTMLElement>('[data-season-episode]')].map((li) => [li.dataset.seasonEpisode, li.lastElementChild?.textContent]);
        expect(notes()).toEqual([
            ['S01E01', 'In library · Disc 1'],
            ['S01E02', 'Track #1'],
            ['S01E03', 'Not in the library'],
        ]);
    });
});
