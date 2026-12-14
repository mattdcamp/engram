import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';
import { missingReferences, outcomeText } from './subtitles';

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

const episode = (n: number, hasReference: boolean) => ({
    episode_code: `S01E0${n}`, episode_number: n, name: `Episode ${n}`, assigned_title_ids: [], status: 'missing', has_reference: hasReference,
});

const roster = (references: boolean[]) => ({
    available: true,
    season_number: 1,
    show_id: 55,
    episode_source: 'tmdb',
    current_ordering: 'aired',
    ordering_available: false,
    ordering_diverges: false,
    ordering_options: [],
    tvdb_suggestion: null,
    namespace_note: null,
    episodes: references.map((has, i) => episode(i + 1, has)),
});

const requests: { method: string; path: string; body: unknown }[] = [];
const server = {
    job: {} as Job,
    references: [true, false, false],
    preview: [] as unknown[],
    outcomes: [] as unknown[],
    fail: null as { path: string; status: number; detail: string } | null,
};

const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function stubServer(references = [true, false, false]) {
    server.job = {
        id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'Justice League', volume_label: 'JL', detected_season: 1,
        progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 1, error_message: null,
    } as Job;
    server.references = references;
    server.fail = null;
    vi.stubGlobal('fetch', async (request: Request) => {
        const path = new URL(request.url).pathname;
        const body = request.method !== 'GET' ? await request.json().catch(() => null) : null;
        requests.push({ method: request.method, path, body });
        if (server.fail && request.method !== 'GET' && path === server.fail.path) return json({ detail: server.fail.detail }, server.fail.status);
        if (path === '/api/jobs/2/subtitles/preview') return json({ results: server.preview });
        if (path === '/api/jobs/2/subtitles/commit') {
            server.references = server.references.map(() => true);
            return json({ outcomes: server.outcomes });
        }
        if (path === '/api/jobs/2/rematch') {
            server.job = { ...server.job, state: 'matching' };
            return json({ ok: true });
        }
        if (path.endsWith('/review/destinations')) return json({ destinations: [] });
        if (path === '/api/jobs') return json([server.job]);
        if (path.endsWith('/review-plan')) return json({ ...plan, job_state: server.job.state });
        if (path.endsWith('/season-roster')) return json(roster(server.references));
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
const srt = (name: string, text = '1\n00:00:01,000 --> 00:00:02,000\nHello\n') => new File([text], name, { type: 'text/plain' });

async function openAndPick(files: File[]) {
    fireEvent.click(await within(card()).findByTestId('subtitle-upload-open'));
    const dialog = await screen.findByRole('dialog', { name: 'Upload subtitles' });
    fireEvent.change(within(dialog).getByTestId('subtitle-upload-files'), { target: { files } });
    return dialog;
}

describe('missingReferences', () => {
    it('lists only the episodes with no reference', () => {
        expect(missingReferences(roster([true, false, false]) as never)).toEqual(['S01E02', 'S01E03']);
        expect(missingReferences({ available: false, episodes: [] } as never)).toEqual([]);
        expect(missingReferences(undefined)).toEqual([]);
    });
});

describe('outcomeText', () => {
    it('says what was saved and why the rest was not', () => {
        expect(
            outcomeText([
                { filename: 'a.srt', season: 1, episode: 2, status: 'imported' },
                { filename: 'b.srt', season: 1, episode: 1, status: 'skipped', reason: 'already_covered' },
                { filename: 'c.srt', season: 1, episode: 3, status: 'error', reason: 'not a valid SRT' },
            ]),
        ).toEqual({ added: ['S01E02'], notAdded: ['b.srt (already has a reference)', 'c.srt (not a valid SRT)'] });
    });
});

describe('subtitle upload in review', () => {
    it('warns which episodes have no reference subtitles', async () => {
        stubServer();
        await renderReview();
        const warning = await within(card()).findByTestId('missing-references');
        expect(warning).toHaveTextContent('2 episodes have no reference subtitles (S01E02, S01E03)');
        expect(warning).toHaveTextContent("Engram can't match them by their dialogue");
    });

    it('shows nothing when every episode has a reference', async () => {
        stubServer([true, true]);
        await renderReview();
        // The season's progress comes from the same roster: once it shows, the roster is in.
        await waitFor(() => expect(card().querySelector('[data-season-progress]')).not.toBeNull());
        expect(within(card()).queryByTestId('missing-references')).toBeNull();
    });

    it('previews which episode each file is for, then saves only the ticked ones', async () => {
        stubServer();
        server.preview = [
            { filename: 'JL - S01E02.srt', season: 1, episode: 2, status: 'ready' },
            { filename: 'JL - S01E01.srt', season: 1, episode: 1, status: 'already_covered' },
            { filename: 'extra.srt', season: null, episode: null, status: 'unparseable' },
        ];
        server.outcomes = [
            { filename: 'JL - S01E02.srt', season: 1, episode: 2, status: 'imported' },
            { filename: 'extra.srt', season: 1, episode: 3, status: 'imported' },
        ];
        await renderReview();
        const dialog = await openAndPick([srt('JL - S01E02.srt'), srt('JL - S01E01.srt'), srt('extra.srt'), srt('notes.txt')]);

        // The .txt file is left out; nothing is written by the preview.
        await waitFor(() => expect(writes().map((w) => w.path)).toEqual(['/api/jobs/2/subtitles/preview']));
        expect((writes()[0].body as { files: { filename: string }[] }).files.map((f) => f.filename)).toEqual([
            'JL - S01E02.srt', 'JL - S01E01.srt', 'extra.srt',
        ]);

        expect(await within(dialog).findByRole('checkbox', { name: 'Save JL - S01E02.srt as S01E02' })).toBeChecked();
        expect(within(dialog).getByRole('checkbox', { name: 'Save JL - S01E01.srt as S01E01' })).toBeDisabled();
        expect(within(dialog).getByText('Already has a reference; not needed')).toBeInTheDocument();
        expect(within(dialog).getByRole('checkbox', { name: 'Save extra.srt as Episode not known' })).toBeDisabled();
        expect(within(dialog).getByTestId('subtitle-upload-save')).toHaveTextContent('Save 1 file');

        // The episode can be typed for a file whose name doesn't say it.
        fireEvent.change(within(dialog).getByRole('spinbutton', { name: 'Season for extra.srt' }), { target: { value: '1' } });
        fireEvent.change(within(dialog).getByRole('spinbutton', { name: 'Episode for extra.srt' }), { target: { value: '3' } });
        expect(within(dialog).getByRole('checkbox', { name: 'Save extra.srt as S01E03' })).toBeChecked();

        fireEvent.click(within(dialog).getByTestId('subtitle-upload-save'));
        await waitFor(() => expect(writes().map((w) => w.path)).toContain('/api/jobs/2/subtitles/commit'));
        const commit = writes().find((w) => w.path === '/api/jobs/2/subtitles/commit')!;
        expect((commit.body as { files: unknown[] }).files).toEqual([
            expect.objectContaining({ filename: 'JL - S01E02.srt', season: 1, episode: 2, content: expect.stringContaining('Hello') }),
            expect.objectContaining({ filename: 'extra.srt', season: 1, episode: 3 }),
        ]);

        // Saved: the warning goes with the refreshed roster, and the card says matching hasn't run again.
        const result = await within(card()).findByTestId('subtitle-upload-result');
        expect(result).toHaveTextContent('Saved subtitles for S01E02, S01E03.');
        expect(result).toHaveTextContent('The tracks are not matched again by themselves.');
        await waitFor(() => expect(within(card()).queryByTestId('subtitle-upload-open')).toBeNull());
        expect(screen.queryByRole('dialog')).toBeNull();
        expect(writes().some((w) => w.path === '/api/jobs/2/rematch')).toBe(false);
    });

    it('offers the re-match afterwards, through the same confirmation, and holds the disc while it runs', async () => {
        stubServer();
        server.preview = [{ filename: 'a.srt', season: 1, episode: 2, status: 'ready' }];
        server.outcomes = [{ filename: 'a.srt', season: 1, episode: 2, status: 'imported' }];
        await renderReview();
        const dialog = await openAndPick([srt('a.srt')]);
        fireEvent.click(await within(dialog).findByRole('button', { name: 'Save 1 file' }));
        fireEvent.click(await within(card()).findByTestId('subtitle-upload-rematch'));
        const confirm = await screen.findByRole('dialog', { name: 'Re-match every track?' });
        fireEvent.click(within(confirm).getByRole('button', { name: 'Re-match all' }));
        await waitFor(() => expect(writes().map((w) => w.path)).toContain('/api/jobs/2/rematch'));
        expect(await within(card()).findByRole('button', { name: 'Matching again…' })).toBeDisabled();
    });

    it('shows the server’s reason when the preview is refused', async () => {
        stubServer();
        server.fail = { path: '/api/jobs/2/subtitles/preview', status: 409, detail: 'Cannot import manual subtitles in state: matching' };
        await renderReview();
        const dialog = await openAndPick([srt('a.srt')]);
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('Cannot import manual subtitles in state: matching');
    });

    it('says so when no subtitle files were picked', async () => {
        stubServer();
        await renderReview();
        const dialog = await openAndPick([srt('notes.txt')]);
        expect(await within(dialog).findByRole('alert')).toHaveTextContent('No .srt files were picked.');
        expect(writes()).toEqual([]);
    });
});
