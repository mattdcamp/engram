import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EditPlan, HistoryDetail } from '../api/history';
import { createAppRouter } from '../router';
import { episodeMatches } from './describe';

const LIB = '/library/TV/Firefly (2002)/Season 01';

const detail: HistoryDetail = {
    id: 7,
    volume_label: 'FIREFLY_D1',
    content_type: 'tv',
    state: 'completed',
    outcome: 'filed',
    detected_title: 'Firefly',
    tmdb_id: 1437,
    tmdb_name: 'Firefly',
    tmdb_year: 2002,
    detected_season: 1,
    completed_at: '2026-12-01T10:00:00+00:00',
    editable: true,
    identity: {
        engram: { title: 'Firefly', tmdb_name: 'Firefly', content_type: 'tv', season: 1, confidence: 0.92, source: 'discdb' },
        user: null,
    },
    tracks: [
        {
            title_id: 71, title_index: 0, duration_seconds: 2580, file_size_bytes: 4 * 1024 ** 3, state: 'completed',
            outcome: 'filed', matched_episode: 'S01E02', organized_to: `${LIB}/Firefly - S01E02.mkv`,
            choice: { engram: { matched_episode: 'S01E02', confidence: 0.41, source: 'engram' }, user: null },
            ripped_before: [],
        },
        {
            title_id: 72, title_index: 1, duration_seconds: 2600, file_size_bytes: 4 * 1024 ** 3, state: 'completed',
            outcome: 'filed', matched_episode: 'S01E03', organized_to: `${LIB}/Firefly - S01E03.mkv`,
            choice: { engram: null, user: { matched_episode: 'S01E03', source: 'user' } },
            ripped_before: [],
        },
        {
            title_id: 73, title_index: 2, duration_seconds: 300, file_size_bytes: 200 * 1024 ** 2, state: 'completed',
            outcome: 'discarded', choice: { engram: null, user: null }, ripped_before: [],
        },
    ],
    earlier_rips: [{ job_id: 3, created_at: '2026-10-01T10:00:00+00:00', outcome: 'filed', matching_tracks: 2, filed_tracks: 2 }],
    edits: [],
};

const roster = {
    available: true,
    season_number: 1,
    episodes: [
        { episode_code: 'S01E01', episode_number: 1, name: 'Serenity', status: 'missing', assigned_title_ids: [] },
        { episode_code: 'S01E02', episode_number: 2, name: 'The Train Job', status: 'filed', assigned_title_ids: [71] },
        { episode_code: 'S01E03', episode_number: 3, name: 'Bushwhacked', status: 'filed', assigned_title_ids: [72] },
    ],
};

const plan = (extra: Partial<EditPlan>): EditPlan => ({
    job_id: 7, kind: 'track', summary: 'Track 1: S01E02 → S01E01', moves: [], changes: [], problems: [],
    folders_to_tidy: [], record_only_possible: false, can_apply: true, token: 'tok-1', ...extra,
});

const requests: { method: string; path: string; body: unknown }[] = [];

function stubServer(responses: { preview?: EditPlan[]; apply?: unknown[]; amend?: { status: number; body: unknown }[] } = {}) {
    const previews = [...(responses.preview ?? [])];
    const applies = [...(responses.apply ?? [])];
    const amends = [...(responses.amend ?? [])];
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const body = request.method === 'GET' ? null : await request.text().then((t) => (t ? JSON.parse(t) : null));
        requests.push({ method: request.method, path: url.pathname, body });
        const json = (data: unknown, status = 200) =>
            new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
        if (url.pathname === '/api/history/7' && request.method === 'GET') return json(detail);
        if (url.pathname === '/api/history/7' && request.method === 'DELETE') return json({ removed: [7], refused: [] });
        if (url.pathname === '/api/jobs/7/season-roster') return json(roster);
        if (url.pathname === '/api/history/7/edit/preview') return json(previews.shift());
        if (url.pathname === '/api/history/7/edit/apply') return json(applies.shift());
        if (url.pathname.endsWith('/amend')) {
            const answer = amends.shift()!;
            return json(answer.body, answer.status);
        }
        if (url.pathname.endsWith('/poster')) return json({ poster_url: null });
        return json([]);
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderDetail() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/history/7'] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { level: 1, name: 'Firefly' });
    return router;
}

/** Opens "Change track 1" and picks S01E01 by typing "s1e1" into the episode box. */
async function chooseEpisodeOne() {
    fireEvent.click(screen.getByRole('button', { name: 'Change track 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Change track 1' });
    const box = await within(dialog).findByRole('combobox', { name: 'Episode' });
    await userEvent.setup().type(box, 's1e1');
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['S01E01Serenity']);
    fireEvent.click(options[0]);
    await waitFor(() => expect(box).toHaveValue('S01E01 · Serenity'));
    return dialog;
}

describe('History detail', () => {
    it('shows every track, what it became, its full path and who chose it', async () => {
        stubServer();
        await renderDetail();
        const first = document.querySelector('[data-track="71"]')!;
        await waitFor(() => expect(first).toHaveTextContent('S01E02 · The Train Job'));
        expect(first).toHaveTextContent('43:00');
        expect(first).toHaveTextContent('4.0 GB');
        expect(first).toHaveTextContent(`${LIB}/Firefly - S01E02.mkv`);
        expect(first.querySelector('[data-choice]')).toHaveTextContent('Engram chose: S01E02 · The Train Job (41% sure, from audio match)');
        expect(first.querySelector('[data-choice]')).toHaveTextContent('You: no change recorded');
        // Decided by hand before choices were kept: Engram's pick is unknown.
        const second = document.querySelector('[data-track="72"]')!;
        expect(second.querySelector('[data-choice]')).toHaveTextContent('Engram chose: not recorded · You: S01E03 · Bushwhacked');
        expect(document.querySelector('[data-track="73"]')).toHaveTextContent('Discarded');
        expect(screen.getByRole('region', { name: 'You already have this' })).toHaveTextContent('2 of 2 matching tracks added');
        expect(screen.getByRole('region', { name: 'What it is' })).toHaveTextContent('Engram chose: Firefly · Season 1 (92% sure, from TheDiscDB)');
    });

    it('previews a track change with every move, then applies it once confirmed', async () => {
        const moves: EditPlan['moves'] = [
            { title_id: 71, role: 'media', source: `${LIB}/Firefly - S01E02.mkv`, target: `${LIB}/Firefly - S01E01.mkv` },
            { title_id: 71, role: 'sidecar', source: `${LIB}/Firefly - S01E02.en.srt`, target: `${LIB}/Firefly - S01E01.en.srt` },
        ];
        stubServer({
            preview: [plan({ moves })],
            apply: [{ status: 'applied', message: 'Moved 2 files.', plan: plan({ moves }), moved: moves, rolled_back: false, stuck: [] }],
        });
        await renderDetail();
        const dialog = await chooseEpisodeOne();
        expect(requests.some((r) => r.path.includes('/edit/'))).toBe(false);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Show what will change' }));

        const files = await within(dialog).findByRole('region', { name: 'Files that will move' });
        expect(files).toHaveTextContent(`From ${LIB}/Firefly - S01E02.mkv`);
        expect(files).toHaveTextContent(`To ${LIB}/Firefly - S01E01.en.srt`);
        expect(requests.find((r) => r.path.endsWith('/preview'))?.body).toEqual({
            kind: 'track', track: { title_id: 71, kind: 'episode', episode_code: 'S01E01' },
        });
        // Nothing has moved yet, and the screen doesn't claim it has.
        expect(within(dialog).queryByText('Moved 2 files.')).toBeNull();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Move 2 files' }));

        expect(await within(dialog).findByText('Moved 2 files.')).toBeInTheDocument();
        expect(requests.find((r) => r.path.endsWith('/apply'))?.body).toEqual({
            request: { kind: 'track', track: { title_id: 71, kind: 'episode', episode_code: 'S01E01' } },
            token: 'tok-1',
            record_only: false,
        });
        // The record is reloaded from the server afterwards.
        await waitFor(() => expect(requests.filter((r) => r.path === '/api/history/7' && r.method === 'GET').length).toBeGreaterThan(1));
    });

    it('a conflict blocks the change: nothing can be confirmed', async () => {
        stubServer({
            preview: [
                plan({
                    moves: [{ title_id: 71, role: 'media', source: `${LIB}/Firefly - S01E02.mkv`, target: `${LIB}/Firefly - S01E01.mkv` }],
                    problems: [{ code: 'target_exists', blocking: true, message: `There's already a file at ${LIB}/Firefly - S01E01.mkv. Engram never overwrites.` }],
                    can_apply: false,
                }),
            ],
        });
        await renderDetail();
        const dialog = await chooseEpisodeOne();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Show what will change' }));
        const problems = await within(dialog).findByRole('list', { name: 'Problems' });
        expect(problems).toHaveTextContent('Engram never overwrites.');
        expect(within(dialog).getByRole('button', { name: 'Move 1 file' })).toBeDisabled();
        expect(within(dialog).queryByRole('checkbox')).toBeNull();
        expect(requests.some((r) => r.path.endsWith('/apply'))).toBe(false);
    });

    it('a missing file can be fixed in the record only', async () => {
        const missing = plan({
            moves: [{ title_id: 71, role: 'media', source: `${LIB}/Firefly - S01E02.mkv`, target: `${LIB}/Firefly - S01E01.mkv` }],
            problems: [{ code: 'source_missing', blocking: true, message: `The file isn't at ${LIB}/Firefly - S01E02.mkv any more.` }],
            can_apply: false,
            record_only_possible: true,
            token: 'tok-missing',
        });
        stubServer({
            preview: [missing],
            apply: [{ status: 'applied', message: 'Updated the record. No files were moved.', plan: missing, moved: [], rolled_back: false, stuck: [] }],
        });
        await renderDetail();
        const dialog = await chooseEpisodeOne();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Show what will change' }));
        expect(await within(dialog).findByRole('list', { name: 'Problems' })).toHaveTextContent("isn't at");
        expect(within(dialog).getByRole('button', { name: 'Move 1 file' })).toBeDisabled();

        fireEvent.click(within(dialog).getByRole('checkbox', { name: /Update the record without moving any file/ }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Update the record only' }));
        expect(await within(dialog).findByText('Updated the record. No files were moved.')).toBeInTheDocument();
        expect(requests.find((r) => r.path.endsWith('/apply'))?.body).toMatchObject({ token: 'tok-missing', record_only: true });
    });

    it('shows a changed plan instead of applying a stale one', async () => {
        const fresh = plan({ token: 'tok-2', summary: 'Track 1: S01E02 → S01E01', can_apply: false,
            problems: [{ code: 'target_exists', blocking: true, message: 'Someone put a file there meanwhile.' }] });
        stubServer({
            preview: [plan({})],
            apply: [{ status: 'plan_changed', message: 'The library changed since the preview. Check the new plan.', plan: fresh, moved: [], stuck: [] }],
        });
        await renderDetail();
        const dialog = await chooseEpisodeOne();
        fireEvent.click(within(dialog).getByRole('button', { name: 'Show what will change' }));
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Update the record' }));
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('The library changed since the preview.');
        expect(within(dialog).getByRole('list', { name: 'Problems' })).toHaveTextContent('Someone put a file there meanwhile.');
    });

    it('discards a track after saying plainly that the file moves to Extras and is not deleted', async () => {
        stubServer({ amend: [{ status: 200, body: { status: 'amended', title_id: 71, kind: 'discard' } }] });
        await renderDetail();
        fireEvent.click(screen.getByRole('button', { name: 'Change track 1' }));
        const dialog = await screen.findByRole('dialog', { name: 'Change track 1' });
        fireEvent.click(within(dialog).getByRole('radio', { name: 'Discard' }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Show what will change' }));

        const summary = dialog.querySelector('[data-discard-summary]')!;
        expect(summary).toHaveTextContent('Nothing is deleted.');
        expect(summary).toHaveTextContent("into the show's Extras folder for season 1");
        expect(summary).toHaveTextContent('History then lists it as an extra.');
        expect(summary).toHaveTextContent(`Now at ${LIB}/Firefly - S01E02.mkv`);
        expect(requests.some((r) => r.path.endsWith('/amend') || r.path.includes('/edit/'))).toBe(false);

        fireEvent.click(within(dialog).getByRole('button', { name: 'Discard track 1' }));
        expect(await within(dialog).findByRole('status')).toHaveTextContent("Track 1 was moved to the show's Extras folder.");
        expect(requests.find((r) => r.path.endsWith('/amend'))).toEqual({
            method: 'POST',
            path: '/api/jobs/7/titles/71/amend',
            body: { target: { kind: 'discard' } },
        });
        await waitFor(() => expect(requests.filter((r) => r.path === '/api/history/7' && r.method === 'GET').length).toBeGreaterThan(1));
    });

    it('shows the server’s reason when a discard fails, and nothing is claimed done', async () => {
        stubServer({ amend: [{ status: 400, body: { detail: 'Organized file is missing: /x.mkv' } }] });
        await renderDetail();
        fireEvent.click(screen.getByRole('button', { name: 'Change track 2' }));
        const dialog = await screen.findByRole('dialog', { name: 'Change track 2' });
        fireEvent.click(within(dialog).getByRole('radio', { name: 'Discard' }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Show what will change' }));
        fireEvent.click(within(dialog).getByRole('button', { name: 'Discard track 2' }));
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('Organized file is missing: /x.mkv');
        expect(within(dialog).queryByRole('status')).toBeNull();
    });

    it('removes the disc from History after confirming that files stay', async () => {
        stubServer();
        const router = await renderDetail();
        fireEvent.click(screen.getByRole('button', { name: 'Remove from History' }));
        const dialog = await screen.findByRole('dialog', { name: 'Remove Firefly from History?' });
        expect(dialog).toHaveTextContent('Files already in your library are not touched, moved or deleted.');
        expect(requests.some((r) => r.method === 'DELETE')).toBe(false);
        fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }));
        await waitFor(() => expect(requests.some((r) => r.method === 'DELETE' && r.path === '/api/history/7')).toBe(true));
        await waitFor(() => expect(router.state.location.pathname).toBe('/history'));
    });
});

describe('episodeMatches', () => {
    const ep = { episode_code: 'S01E03', episode_number: 3, name: 'Bushwhacked' };
    it.each(['s1e3', 'S01E03', '1x03', '3', 'bush', 'WHACK', 's01e03', ''])('matches %j', (q) => {
        expect(episodeMatches(q, ep)).toBe(true);
    });
    it.each(['s1e4', 's2e3', '13', '4', 'train'])('does not match %j', (q) => {
        expect(episodeMatches(q, ep)).toBe(false);
    });
});
