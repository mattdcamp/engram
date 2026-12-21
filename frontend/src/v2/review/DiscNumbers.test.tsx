import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';

const track = (id: number, index: number, episode: string | null): ReviewTrack =>
    ({
        title_id: id,
        title_index: index,
        duration_seconds: 2520,
        state: episode ? 'matched' : 'review',
        group: 'episodes',
        suggested_action: episode ? 'keep' : 'assign',
        reason: episode ? { code: 'matched', text: `Matched ${episode}`, evidence: {} } : { code: 'unmatched', text: 'No episode matched', evidence: {} },
        matched_episode: episode,
        match_confidence: episode ? 0.9 : 0,
        video_resolution: '1080p',
        is_extra: false,
        sources: [],
    }) as ReviewTrack;

const plan: ReviewPlan = {
    job_id: 2,
    content_type: 'tv',
    job_state: 'review_needed',
    review_reason: null,
    extras_policy: 'skip',
    groups: [{ key: 'episodes', label: 'Episodes', title_ids: [101, 102], collapsed: false, summary: '' }],
    tracks: [track(101, 1, 'S03E06'), track(102, 2, null)],
    blockers: [],
    identity_sources: [],
    primary_action: {
        code: 'choose', label: 'Choose 1 more', enabled: false, title_id: null,
        requires_confirmation: false, keeps_extras: 0, deletes_rips: 0,
    },
} as ReviewPlan;

const episode = (n: number, name: string) => ({
    episode_code: `S03E0${n}`, episode_number: n, name, assigned_title_ids: [], status: 'missing', filed_by: [],
});

const roster = (source: 'tmdb' | 'tvdb') => ({
    available: true,
    season_number: 3,
    show_id: 688,
    episode_source: source,
    episodes: [episode(5, 'War Crimes'), episode(6, 'Gone Quiet'), episode(7, 'The Indians in the Lobby')],
});

// The season 3 box opens with a special, so its discs count every episode one higher.
const BOX = { tmdb_id: 688, available: true, label: 'Blu-Ray Order', episodes: { S03E05: 'S03E06', S03E06: 'S03E07', S03E07: 'S03E08' } };

const requests: string[] = [];
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

function stubServer({ source = 'tmdb', numbering = BOX }: { source?: 'tmdb' | 'tvdb'; numbering?: unknown } = {}) {
    const job = {
        id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'The West Wing', tmdb_id: 688, volume_label: 'WW_S3_D2',
        detected_season: 3, progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 2, error_message: null,
    } as Job;
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        requests.push(url.pathname);
        if (url.pathname.endsWith('/review/destinations')) return json({ destinations: [] });
        if (url.pathname === '/api/shows/688/disc-numbering') return json(numbering);
        if (url.pathname === '/api/jobs') return json([job]);
        if (url.pathname.endsWith('/review-plan')) return json(plan);
        if (url.pathname.endsWith('/season-roster')) return json(roster(source));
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

describe('disc numbers in review', () => {
    it('says what the discs call each episode, and finds one by its disc number', async () => {
        stubServer();
        await renderReview();

        // The matched track's choice carries the number printed on the disc.
        const matched = await within(card()).findByRole('combobox', { name: 'Track #1' });
        await waitFor(() => expect(matched).toHaveValue('S03E06 · Gone Quiet · disc ep 7'));

        // "d8" asks for the disc's episode 8: the library's S03E07.
        const picker = within(card()).getByRole('combobox', { name: 'Track #2' });
        expect(picker).toHaveAttribute('placeholder', expect.stringContaining('d3 (number on the disc)'));
        const user = userEvent.setup();
        await user.click(picker);
        await user.type(picker, 'd8');
        const found = await screen.findAllByRole('option');
        expect(found.map((o) => o.textContent)).toEqual(['S03E07 · The Indians in the Lobby· disc ep 8']);
        fireEvent.click(found[0]);
        await waitFor(() => expect(picker).toHaveValue('S03E07 · The Indians in the Lobby · disc ep 8'));

        // The season's list says it per episode.
        const list = within(card()).getByRole('list', { name: 'Every episode of the season' });
        const row = list.querySelector('[data-season-episode="S03E05"]')!;
        expect(row).toHaveTextContent('S03E05disc ep 6War Crimes');
    });

    it('says nothing when the discs number the show as the library does', async () => {
        stubServer({ numbering: { tmdb_id: 688, available: false, label: null, episodes: {} } });
        await renderReview();
        const matched = await within(card()).findByRole('combobox', { name: 'Track #1' });
        await waitFor(() => expect(requests).toContain('/api/shows/688/disc-numbering'));
        await waitFor(() => expect(matched).toHaveValue('S03E06 · Gone Quiet'));
        expect(within(card()).getByRole('combobox', { name: 'Track #2' })).toHaveAttribute(
            'placeholder',
            'Type an episode: s1e3, 3, or its name',
        );
        expect(card().querySelector('[data-episode-disc]')).toBeNull();
    });

    it('does not ask for a disc on TheTVDB numbering', async () => {
        stubServer({ source: 'tvdb' });
        await renderReview();
        const matched = await within(card()).findByRole('combobox', { name: 'Track #1' });
        await waitFor(() => expect(matched).toHaveValue('S03E06 · Gone Quiet'));
        expect(requests).not.toContain('/api/shows/688/disc-numbering');
    });
});
