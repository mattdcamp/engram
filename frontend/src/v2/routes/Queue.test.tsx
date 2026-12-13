import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';

const track = (index: number, extra: Partial<ReviewTrack>): ReviewTrack => ({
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

const action = (extra: Partial<ReviewPlan['primary_action']>): ReviewPlan['primary_action'] => ({
    code: 'file_movie', label: '', enabled: true, title_id: null, requires_confirmation: false, keeps_extras: 0, deletes_rips: 0,
    ...extra,
});

const moviePlan: ReviewPlan = {
    job_id: 1,
    content_type: 'movie',
    job_state: 'review_needed',
    review_reason: 'Held so you can check it before it is filed.',
    extras_policy: 'skip',
    groups: [
        { key: 'features', label: 'Feature', title_ids: [100], collapsed: false, summary: '1 track' },
        { key: 'extras', label: 'Extras', title_ids: [105], collapsed: true, summary: '1 track' },
    ],
    tracks: [
        track(0, { group: 'features', suggested_action: 'feature', duration_seconds: 7056, reason: { code: 'longest', text: 'The longest track', evidence: {} } }),
        track(5, { group: 'extras', suggested_action: 'discard', duration_seconds: 300, reason: { code: 'too_short', text: '5 min: too short to be the feature', evidence: {} } }),
    ],
    blockers: [],
    identity_sources: [],
    primary_action: action({ label: 'Add #0 to the library as the movie, delete 1 other rip', title_id: 100, requires_confirmation: true, deletes_rips: 1 }),
};

const tvPlan: ReviewPlan = {
    job_id: 2,
    content_type: 'tv',
    job_state: 'review_needed',
    review_reason: null,
    extras_policy: 'keep',
    groups: [{ key: 'episodes', label: 'Episodes', title_ids: [101, 102], collapsed: false, summary: '2 tracks' }],
    tracks: [
        track(1, { matched_episode: 'S01E01' }),
        track(2, { suggested_action: 'assign', matched_episode: 'S01E03', match_confidence: 0.4, reason: { code: 'low_confidence', text: 'Best guess S01E03 (40%)', evidence: {} } }),
    ],
    blockers: [{ code: 'needs_choice', text: '1 track needs an episode', count: 1 }],
    identity_sources: [],
    primary_action: action({ code: 'choose', label: 'Choose 1 more', enabled: false }),
};

const roster = {
    available: true,
    season_number: 1,
    episodes: [
        { episode_code: 'S01E01', episode_number: 1, name: 'Serenity', assigned_title_ids: [], status: 'missing' },
        { episode_code: 'S01E02', episode_number: 2, name: 'The Train Job', assigned_title_ids: [], status: 'missing' },
        { episode_code: 'S01E03', episode_number: 3, name: 'Bushwhacked', assigned_title_ids: [], status: 'missing' },
    ],
};

const job = (id: number, extra: Partial<Job>) =>
    ({
        id, state: 'review_needed', volume_label: `DISC_${id}`, progress_percent: 0, current_speed: '', eta_seconds: 0,
        current_title: 0, total_titles: 2, error_message: null, detected_season: null, ...extra,
    }) as Job;

const requests: { method: string; path: string; body: unknown }[] = [];

/** A server holding two discs in review; a POST to a disc's review files it. */
function stubServer(plans: Record<number, ReviewPlan> = { 1: moviePlan, 2: tvPlan }) {
    const jobs: Record<number, Job> = {
        1: job(1, { content_type: 'movie', tmdb_name: 'Blade Runner', tmdb_year: 1982 }),
        2: job(2, { content_type: 'tv', tmdb_name: 'Firefly', tmdb_year: 2002, detected_season: 1 }),
    };
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
        requests.push({ method: request.method, path, body });
        const json = (data: unknown) =>
            new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
        const id = Number(/^\/api\/jobs\/(\d+)/.exec(path)?.[1]);
        if (path.endsWith('/review/destinations')) {
            const decisions = (body as { decisions: { title_id: number; episode_code?: string }[] }).decisions;
            return json({
                destinations: decisions.map((d) => ({
                    title_id: d.title_id,
                    path: `/library/${d.episode_code ?? 'movie'}.mkv`,
                    relative_path: d.episode_code ? `Firefly/Season 01/Firefly - ${d.episode_code}.mkv` : 'Blade Runner (1982)/Blade Runner (1982).mkv',
                    is_folder: false,
                    exists: d.episode_code === 'S01E01',
                    problem: null,
                })),
            });
        }
        if (path.endsWith('/cancel')) {
            jobs[id] = { ...jobs[id], state: 'failed', error_message: 'Cancelled by user' };
            return json({ status: 'cancelled', job_id: id });
        }
        if (path === '/api/config') return json({ staging_cleanup_policy: 'on_success' });
        if (request.method === 'POST') {
            jobs[id] = { ...jobs[id], state: 'completed' };
            return json({ status: 'reviewed' });
        }
        if (path === '/api/jobs') return json(Object.values(jobs));
        if (path.endsWith('/review-plan')) return json({ ...plans[id], job_state: jobs[id].state });
        if (path.endsWith('/season-roster')) return json(roster);
        if (path.endsWith('/poster')) return json({ poster_url: null });
        return json(jobs[id] ?? {});
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderQueue(at = '/review') {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [at] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { level: 1 });
    return router;
}

const card = (id: number) => document.querySelector<HTMLElement>(`[data-card="${id}"]`)!;
const progress = () => document.querySelector<HTMLElement>('[data-progress]')!;
// Asking where tracks would go changes nothing, so it is not one of the things a test counts as done.
const posts = () => requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/review/destinations'));

describe('the review queue', () => {
    it('lists every disc waiting, with the first one open', async () => {
        stubServer();
        await renderQueue();
        expect(progress()).toHaveTextContent('0 of 2 done');
        expect(within(card(1)).getByRole('button', { name: /Blade Runner \(1982\)/ })).toHaveAttribute('aria-expanded', 'true');
        expect(await within(card(1)).findByText('The longest track')).toBeInTheDocument();
        expect(within(card(2)).getByRole('button', { name: /Firefly/ })).toHaveAttribute('aria-expanded', 'false');
        expect(await within(card(2)).findByText('1 track needs an episode')).toBeInTheDocument();
        expect(card(2).querySelector('[data-panel]')).toBeNull();
    });

    it('shows which sources named the disc, with their details on a tap', async () => {
        const named: ReviewPlan = {
            ...moviePlan,
            identity_sources: [
                { key: 'tmdb', label: 'TMDB', confidence: 0.7, stance: 'picked', summary: 'Blade Runner (1982)', details: [{ label: 'TMDB id', value: '78' }] },
                { key: 'runtime', label: 'Runtime', confidence: null, stance: 'disagrees', summary: 'Feature is 146 min; TMDB says 117.', details: [] },
            ],
        };
        stubServer({ 1: named, 2: tvPlan });
        await renderQueue('/review/1');
        const list = await within(card(1)).findByRole('list', { name: "Where the disc's identity came from" });
        const tmdb = within(list).getByRole('button', { name: /^TMDB 70%/ });
        expect(within(list).getByRole('button', { name: /^Runtime, disagrees/ })).toBeInTheDocument();
        fireEvent.click(tmdb);
        expect(within(card(1)).getByRole('group', { name: 'TMDB details' })).toHaveTextContent('TMDB id78');
    });

    it('shows where the movie would be filed', async () => {
        stubServer();
        await renderQueue('/review/1');
        expect(await within(card(1)).findByText('Blade Runner (1982)/Blade Runner (1982).mkv')).toBeInTheDocument();
    });

    it('shows where each episode would be filed, and says when a file is already there', async () => {
        stubServer();
        await renderQueue('/review/2');
        const first = await within(card(2)).findByText('Firefly/Season 01/Firefly - S01E01.mkv');
        expect(first.closest('[data-destination]')).toHaveTextContent('a file is already there');
        const sent = requests.filter((r) => r.path === '/api/jobs/2/review/destinations').pop();
        expect((sent?.body as { decisions: unknown[] }).decisions).toContainEqual({ title_id: 101, episode_code: 'S01E01' });
    });

    it('discards a whole disc from its review card, after asking', async () => {
        stubServer();
        const router = await renderQueue();
        fireEvent.click(await within(card(1)).findByRole('button', { name: 'Discard this disc' }));
        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent('nothing from this disc goes to the library');
        expect(dialog).toHaveTextContent('stay in staging until you delete them');
        expect(posts()).toEqual([]);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Discard disc' }));

        await waitFor(() => expect(router.state.location.pathname).toBe('/review/2'));
        expect(posts()).toEqual([{ method: 'POST', path: '/api/jobs/1/cancel', body: null }]);
        await waitFor(() => expect(card(1).querySelector('[data-panel]')).toBeNull());
    });

    it('filing a disc collapses it in place and opens the next, without leaving the queue', async () => {
        stubServer();
        const router = await renderQueue();
        fireEvent.click(await within(card(1)).findByRole('button', { name: 'Add #0 to the library as the movie, delete 1 other rip' }));
        const dialog = await screen.findByRole('dialog');
        expect(dialog).toHaveTextContent('1 other rip of this disc is deleted.');
        fireEvent.click(within(dialog).getByRole('button', { name: 'Add to library' }));

        await waitFor(() => expect(router.state.location.pathname).toBe('/review/2'));
        expect(posts()).toEqual([{ method: 'POST', path: '/api/jobs/1/review', body: { title_id: 100, edition: null } }]);
        await waitFor(() => expect(card(1).querySelector('[data-panel]')).toBeNull());
        expect(card(1)).toHaveTextContent('In library');
        expect(card(2).querySelector('[data-panel]')).not.toBeNull();
        expect(progress()).toHaveTextContent('1 of 2 done');
        // Same list, same order.
        expect([...document.querySelectorAll('[data-card]')].map((el) => el.getAttribute('data-card'))).toEqual(['1', '2']);
    });

    it('picks an episode by typing part of its name, then files the disc', async () => {
        stubServer();
        await renderQueue('/review/2');
        const picker = await within(card(2)).findByRole('combobox', { name: 'Track #2' });
        await waitFor(() => expect(within(card(2)).getByRole('combobox', { name: 'Track #1' })).toHaveValue('S01E01 · Serenity'));
        expect(within(card(2)).getByRole('button', { name: 'Choose 1 more' })).toBeDisabled();

        const user = userEvent.setup();
        await user.click(picker);
        await user.clear(picker);
        await user.type(picker, 'train');
        const options = await screen.findAllByRole('option');
        expect(options.map((o) => o.textContent)).toEqual(['S01E02 · The Train Job']);
        fireEvent.click(options[0]);

        // S01E01 is already in the library: skipped unless its track says otherwise.
        expect(
            await within(card(2)).findByRole('button', { name: 'Add 1 episode to the library, skip 1 already there' }),
        ).toBeEnabled();
        fireEvent.click(within(card(2)).getByRole('button', { name: 'Keep both' }));
        fireEvent.click(await within(card(2)).findByRole('button', { name: 'Add 2 episodes to the library' }));
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(posts()[0]).toEqual({
            method: 'POST',
            path: '/api/jobs/2/review/batch',
            body: {
                decisions: [
                    { title_id: 101, episode_code: 'S01E01', conflict_resolution: 'rename' },
                    { title_id: 102, episode_code: 'S01E02' },
                ],
            },
        });
    });

    it('skips a duplicate by default and commits it with the add in one press', async () => {
        stubServer();
        await renderQueue('/review/2');
        const picker = await within(card(2)).findByRole('combobox', { name: 'Track #2' });
        const user = userEvent.setup();
        await user.click(picker);
        await user.clear(picker);
        await user.type(picker, 'train');
        fireEvent.click((await screen.findAllByRole('option'))[0]);

        // The episode on track #1 is in the library already: Skip is chosen without a click,
        // and nothing is sent until the button is pressed.
        expect(await within(card(2)).findByRole('button', { name: 'Skip (chosen)' })).toBeDefined();
        expect(posts()).toHaveLength(0);
        fireEvent.click(
            await within(card(2)).findByRole('button', { name: 'Add 1 episode to the library, skip 1 already there' }),
        );
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(posts()[0]).toEqual({
            method: 'POST',
            path: '/api/jobs/2/review/batch',
            body: {
                decisions: [
                    { title_id: 101, episode_code: 'S01E01', conflict_resolution: 'skip' },
                    { title_id: 102, episode_code: 'S01E02' },
                ],
            },
        });
    });

    it('selects tracks in bulk and decides them together', async () => {
        stubServer();
        await renderQueue('/review/2');
        fireEvent.click(await within(card(2)).findByRole('button', { name: 'Select all' }));
        expect(card(2)).toHaveTextContent('2 tracks selected');
        // Carry on in order: the ticked tracks get the season's next free episodes, in disc order.
        fireEvent.click(within(card(2)).getByRole('button', { name: 'Fill in order from S01E01' }));
        expect(within(card(2)).getByRole('combobox', { name: 'Track #1' })).toHaveValue('S01E01 · Serenity');
        expect(within(card(2)).getByRole('combobox', { name: 'Track #2' })).toHaveValue('S01E02 · The Train Job');

        fireEvent.click(within(card(2)).getByRole('button', { name: 'Make extras' }));
        // The button waits for the library check on the new choices before it offers to send them.
        expect(await within(card(2)).findByRole('button', { name: 'Add 2 extras to the library' })).toBeDefined();
        expect(within(card(2)).getByRole('combobox', { name: 'Track #2' })).toHaveValue('Extra');

        fireEvent.click(within(card(2)).getByRole('button', { name: 'Clear selection' }));
        fireEvent.click(within(card(2)).getByRole('button', { name: 'Select episodes' }));
        expect(card(2)).not.toHaveTextContent('tracks selected');
    });

    it('approves every disc Engram is sure about in one go, and leaves the rest', async () => {
        stubServer();
        await renderQueue();
        fireEvent.click(await screen.findByRole('button', { name: 'Approve all 1 ready' }));
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(posts()[0]).toEqual({ method: 'POST', path: '/api/jobs/1/review', body: { title_id: 100 } });
        expect(await screen.findByText('Added 1 disc.')).toBeInTheDocument();
        await waitFor(() => expect(card(1)).toHaveTextContent('In library'));
    });

    it('skips episodes already in the library when approving ready discs', async () => {
        // Both tracks matched with confidence; the library already has S01E01 (see the server's destinations).
        const sure: ReviewPlan = {
            ...tvPlan,
            tracks: [
                track(1, { matched_episode: 'S01E01', state: 'matched' }),
                track(2, { matched_episode: 'S01E02', state: 'matched' }),
            ],
            blockers: [],
            primary_action: action({ code: 'file_episodes', label: 'Add 2 episodes to the library' }),
        };
        stubServer({ 1: moviePlan, 2: sure });
        await renderQueue();
        fireEvent.click(await screen.findByRole('button', { name: 'Approve all 2 ready' }));
        await waitFor(() => expect(posts()).toHaveLength(2));
        // The duplicate is sent as a skip; the other match is added by the server with the rest.
        expect(posts()[1]).toEqual({
            method: 'POST',
            path: '/api/jobs/2/review/batch',
            body: { decisions: [{ title_id: 101, episode_code: 'S01E01', conflict_resolution: 'skip' }] },
        });
        expect(await screen.findByText('Added 2 discs. Skipped 1 episode already in the library.')).toBeInTheDocument();
    });

    it('asks what the disc is when Engram could not tell', async () => {
        const unknown: ReviewPlan = {
            ...moviePlan,
            content_type: 'unknown',
            blockers: [{ code: 'identity_unresolved', text: 'Engram could not tell what this disc is', count: 0 }],
            primary_action: action({ code: 'identify', label: 'Say what this disc is' }),
        };
        stubServer({ 1: unknown, 2: tvPlan });
        await renderQueue();
        await waitFor(() => expect(card(1).querySelector('[data-identity]')).not.toBeNull());
    });

    it('says so when the address is not a disc', async () => {
        stubServer();
        await renderQueue('/review/abc');
        expect(screen.getByRole('heading', { name: 'Nothing here' })).toBeInTheDocument();
    });
});
