import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';
import { dialogOpen, isTyping, shortcutFor } from './shortcuts';

describe('shortcutFor', () => {
    it('maps the review keys', () => {
        expect(shortcutFor({ key: 'ArrowDown' })).toEqual({ type: 'track', step: 1 });
        expect(shortcutFor({ key: 'ArrowUp' })).toEqual({ type: 'track', step: -1 });
        expect(shortcutFor({ key: 'j' })).toEqual({ type: 'disc', step: 1 });
        expect(shortcutFor({ key: 'k' })).toEqual({ type: 'disc', step: -1 });
        expect(shortcutFor({ key: 'x' })).toEqual({ type: 'tick' });
        expect(shortcutFor({ key: '1' })).toEqual({ type: 'guess' });
        expect(shortcutFor({ key: 'e' })).toEqual({ type: 'extra' });
        expect(shortcutFor({ key: 'd' })).toEqual({ type: 'discard' });
        expect(shortcutFor({ key: '/' })).toEqual({ type: 'picker' });
        expect(shortcutFor({ key: '?', shiftKey: true })).toEqual({ type: 'help' });
        expect(shortcutFor({ key: 'Enter', ctrlKey: true })).toEqual({ type: 'primary' });
        expect(shortcutFor({ key: 'Enter', metaKey: true })).toEqual({ type: 'primary' });
    });

    it('leaves the palette, browser chords, plain Enter, shifted letters and held one-shot keys alone', () => {
        expect(shortcutFor({ key: 'k', ctrlKey: true })).toBeNull();
        expect(shortcutFor({ key: 'k', metaKey: true })).toBeNull();
        expect(shortcutFor({ key: 'x', altKey: true })).toBeNull();
        expect(shortcutFor({ key: 'Enter' })).toBeNull();
        expect(shortcutFor({ key: 'E', shiftKey: true })).toBeNull();
        expect(shortcutFor({ key: 'x', repeat: true })).toBeNull();
        expect(shortcutFor({ key: 'Enter', ctrlKey: true, repeat: true })).toBeNull();
        expect(shortcutFor({ key: 'ArrowDown', repeat: true })).toEqual({ type: 'track', step: 1 });
    });
});

describe('isTyping and dialogOpen', () => {
    afterEach(() => {
        document.body.innerHTML = '';
    });

    it('treats text boxes, selects, editable text and pickers as typing, not tick boxes or buttons', () => {
        document.body.innerHTML = `
            <input id="text" /><input id="box" type="checkbox" /><select id="sel"></select><textarea id="area"></textarea>
            <div id="edit" contenteditable="true"></div><input id="combo" role="combobox" /><button id="btn">b</button>`;
        const el = (id: string) => document.getElementById(id);
        expect(isTyping(el('text'))).toBe(true);
        expect(isTyping(el('sel'))).toBe(true);
        expect(isTyping(el('area'))).toBe(true);
        expect(isTyping(el('edit'))).toBe(true);
        expect(isTyping(el('combo'))).toBe(true);
        expect(isTyping(el('box'))).toBe(false);
        expect(isTyping(el('btn'))).toBe(false);
        expect(isTyping(null)).toBe(false);
    });

    it('sees an open dialog', () => {
        expect(dialogOpen()).toBe(false);
        document.body.innerHTML = '<div role="dialog"></div>';
        expect(dialogOpen()).toBe(true);
    });
});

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
    review_reason: null,
    extras_policy: 'skip',
    groups: [{ key: 'features', label: 'Feature', title_ids: [100], collapsed: false, summary: '1 track' }],
    tracks: [track(0, { group: 'features', suggested_action: 'feature', duration_seconds: 7056 })],
    blockers: [],
    identity_sources: [],
    primary_action: action({ label: 'Add #0 to the library as the movie', title_id: 100, requires_confirmation: true }),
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

function stubServer() {
    const jobs: Record<number, Job> = {
        1: job(1, { content_type: 'movie', tmdb_name: 'Blade Runner', tmdb_year: 1982 }),
        2: job(2, { content_type: 'tv', tmdb_name: 'Firefly', tmdb_year: 2002, detected_season: 1 }),
    };
    const plans: Record<number, ReviewPlan> = { 1: moviePlan, 2: tvPlan };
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
                    title_id: d.title_id, path: `/library/${d.episode_code ?? 'movie'}.mkv`, relative_path: `x/${d.episode_code ?? 'movie'}.mkv`,
                    is_folder: false, exists: false, problem: null,
                })),
            });
        }
        if (path === '/api/config') return json({});
        if (request.method === 'POST') {
            jobs[id] = { ...jobs[id], state: 'completed' };
            return json({ status: 'reviewed' });
        }
        if (path === '/api/jobs') return json(Object.values(jobs));
        if (path.endsWith('/review-plan')) return json({ ...plans[id], job_state: jobs[id].state });
        if (path.endsWith('/season-roster')) return json(roster);
        if (path.endsWith('/titles')) return json([]);
        if (path.endsWith('/poster')) return json({ poster_url: null });
        return json(jobs[id] ?? {});
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderQueue(at: string) {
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
const posts = () => requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/review/destinations'));
const press = (key: string, extra: Partial<KeyboardEventInit> = {}) =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key, ...extra });
const tick = (index: number) => within(card(2)).getByRole('checkbox', { name: `Select track #${index}`, hidden: true });

/** The TV disc open, with its pickers filled in from the roster. */
async function openTv() {
    const router = await renderQueue('/review/2');
    await waitFor(() => expect(within(card(2)).getByRole('combobox', { name: 'Track #1' })).toHaveValue('S01E01 · Serenity'));
    return router;
}

describe('review shortcuts', () => {
    it('lists the shortcuts on ? or from the Shortcuts button, and ? closes the list', async () => {
        stubServer();
        await openTv();
        press('?', { shiftKey: true });
        const list = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' });
        expect(list).toHaveTextContent('Next or previous track');
        expect(list).toHaveTextContent('Next or previous disc');
        press('?', { shiftKey: true });
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

        fireEvent.click(screen.getByTestId('review-shortcuts-open'));
        expect(await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    });

    it('moves between tracks, ticks one, and stages choices without sending anything', async () => {
        stubServer();
        await openTv();
        press('ArrowDown');
        expect(tick(1)).toHaveFocus();
        press('x');
        expect(tick(1)).toBeChecked();
        expect(within(card(2)).getByText('1 track selected:')).toBeInTheDocument();

        press('ArrowDown');
        expect(tick(2)).toHaveFocus();
        press('1');
        await waitFor(() => expect(within(card(2)).getByRole('combobox', { name: 'Track #2' })).toHaveValue('S01E03 · Bushwhacked'));
        press('e');
        await waitFor(() => expect(within(card(2)).getByRole('combobox', { name: 'Track #2' })).toHaveValue('Extra'));
        press('d');
        await waitFor(() =>
            expect(within(card(2)).getByRole('combobox', { name: 'Track #2' })).toHaveValue('Discard (delete this rip)'),
        );
        press('ArrowUp');
        expect(tick(1)).toHaveFocus();
        expect(posts()).toEqual([]);
    });

    it('jumps into the episode picker with /, and then the keys are the picker’s', async () => {
        stubServer();
        await openTv();
        press('ArrowDown');
        press('/');
        const picker = within(card(2)).getByRole('combobox', { name: 'Track #1' });
        expect(picker).toHaveFocus();
        press('x');
        press('ArrowDown');
        // The picker's list is open over the page, so the tick box is looked up directly.
        expect(card(2).querySelector('[data-track="1"] input[type="checkbox"]')).not.toBeChecked();
        expect(picker).toHaveFocus();
    });

    it('does nothing while a dialog is open', async () => {
        stubServer();
        await openTv();
        press('ArrowDown');
        fireEvent.click(within(card(2)).getByRole('button', { name: 'Discard this disc' }));
        await screen.findByRole('dialog', { name: 'Discard this disc?' });
        fireEvent.keyDown(document.body, { key: 'x' });
        fireEvent.keyDown(document.body, { key: 'j' });
        expect(tick(1)).not.toBeChecked();
        expect(card(2).querySelector('[data-panel]')).not.toBeNull();
        expect(posts()).toEqual([]);
    });

    it('Ctrl+Enter adds the decided TV tracks exactly as the button does', async () => {
        stubServer();
        await openTv();
        press('ArrowDown');
        press('ArrowDown');
        press('1');
        const button = await within(card(2)).findByRole('button', { name: 'Add 2 episodes to the library' });
        await waitFor(() => expect(button).toBeEnabled());
        press('Enter', { ctrlKey: true });
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(posts()[0]).toEqual({
            method: 'POST',
            path: '/api/jobs/2/review/batch',
            body: { decisions: [{ title_id: 101, episode_code: 'S01E01' }, { title_id: 102, episode_code: 'S01E03' }] },
        });
    });

    it('Ctrl+Enter on a movie asks first, as its button does', async () => {
        stubServer();
        await renderQueue('/review/1');
        await within(card(1)).findByRole('button', { name: 'Add #0 to the library as the movie' });
        press('Enter', { metaKey: true });
        expect(await screen.findByRole('dialog')).toBeInTheDocument();
        expect(posts()).toEqual([]);
    });

    it('J and K move between discs, but not from inside a select', async () => {
        stubServer();
        const router = await openTv();
        press('k');
        await waitFor(() => expect(router.state.location.pathname).toBe('/review/1'));
        await waitFor(() => expect(card(1).querySelector('[data-panel]')).not.toBeNull());
        press('j');
        await waitFor(() => expect(router.state.location.pathname).toBe('/review/2'));

        const select = document.createElement('select');
        document.body.appendChild(select);
        select.focus();
        fireEvent.keyDown(select, { key: 'k' });
        expect(router.state.location.pathname).toBe('/review/2');
        select.remove();
    });
});
