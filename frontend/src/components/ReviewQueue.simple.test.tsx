import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import ReviewQueue from './ReviewQueue';

vi.mock('../hooks/useWebSocket', () => ({
    useWebSocket: () => ({ addMessageListener: () => () => {} }),
}));

const PREFERENCE = 'engram:display:simpleReview';

const title = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    job_id: 1,
    title_index: id,
    duration_seconds: 1320,
    file_size_bytes: 1_000_000,
    chapter_count: 5,
    is_selected: true,
    output_filename: `Frasier_t0${id}.mkv`,
    matched_episode: null,
    match_confidence: 0,
    state: 'review',
    ...extra,
});

// A disc after its rip: one track matched, one left for the reviewer, and
// three that were skipped and never ripped.
const RIPPED_DISC = [
    title(1, { state: 'matched', matched_episode: 'S01E01', match_confidence: 0.93 }),
    title(2),
    title(3, { state: 'skipped', output_filename: null }),
    title(4, { state: 'skipped', output_filename: null }),
    title(5, { state: 'skipped', output_filename: null }),
];

const ROSTER = {
    available: true,
    season_number: 1,
    show_id: 3452,
    reason: null,
    episodes: [
        { episode_code: 'S01E01', episode_number: 1, name: 'The Good Son' },
        { episode_code: 'S01E02', episode_number: 2, name: 'Space Quest' },
    ],
};

function mockBackend(titles: unknown[] = RIPPED_DISC) {
    const calls = vi.fn(async (url: string, init?: RequestInit) => {
        const body =
            init?.method === 'POST'
                ? url.endsWith('/process-matched')
                    ? { status: 'processed', job_id: 1, organized: 2, conflicts: 0, unresolved: 0 }
                    : { status: 'reviewed', job_id: 1 }
                : url.endsWith('/titles')
                  ? titles
                  : url.includes('/season-roster')
                    ? ROSTER
                    : url.startsWith('/api/config')
                      ? { tmdb_configured: true }
                      : {
                            id: 1,
                            state: 'review_needed',
                            content_type: 'tv',
                            detected_title: 'Frasier',
                            detected_season: 1,
                            tmdb_id: 3452,
                        };
        return {
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/json' }),
            json: async () => body,
            text: async () => JSON.stringify(body),
        };
    });
    vi.stubGlobal('fetch', calls);
    return calls;
}

const posts = (calls: Mock) =>
    calls.mock.calls
        .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
        .map(([url, init]) => ({ url: url as string, body: JSON.parse(((init as RequestInit).body as string) ?? 'null') }));

/** jsdom has no matchMedia; answer the review page's breakpoint query. */
function stubViewport({ wide }: { wide: boolean }) {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('min-width: 768px') ? wide : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
    }));
}

function renderPage() {
    return render(
        <MemoryRouter initialEntries={['/review/1']}>
            <Routes>
                <Route path="/review/:jobId" element={<ReviewQueue />} />
                <Route path="/" element={<div data-testid="dashboard" />} />
            </Routes>
        </MemoryRouter>,
    );
}

beforeEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    stubViewport({ wide: false });
});
afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('ReviewQueue without the simple review preference', () => {
    it('shows the usual page, every track included', async () => {
        mockBackend();
        renderPage();
        await screen.findByText('Ranked candidates');

        expect(screen.queryByTestId('simple-review')).not.toBeInTheDocument();
        expect(document.querySelectorAll('[data-title-row]')).toHaveLength(5);
        expect(screen.getByRole('button', { name: /re-match all/i })).toBeInTheDocument();
    });
});

describe('ReviewQueue with the simple review preference', () => {
    beforeEach(() => localStorage.setItem(PREFERENCE, 'true'));

    it('lists the ripped tracks only, with one picker each', async () => {
        mockBackend();
        renderPage();
        await screen.findByTestId('simple-review');

        expect(screen.getAllByTestId('simple-row')).toHaveLength(2);
        expect(screen.getByRole('combobox', { name: 'Choice for title 1' })).toHaveValue('S01E01');
        expect(screen.getByRole('combobox', { name: 'Choice for title 2' })).toHaveValue('');
        expect(screen.getByRole('button', { name: /3 tracks were not ripped/i })).toBeInTheDocument();
        // None of the usual page's parts: no roster, no checkboxes, no inspector yet.
        expect(document.querySelectorAll('[data-title-row]')).toHaveLength(0);
        expect(screen.queryByText(/season roster/i)).not.toBeInTheDocument();
        expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
        expect(screen.queryByText('Ranked candidates')).not.toBeInTheDocument();
    });

    it('does not proceed until every ripped track has a choice', async () => {
        const calls = mockBackend();
        renderPage();
        await screen.findByTestId('simple-review');

        const bar = screen.getByTestId('review-actionbar');
        const blocked = await within(bar).findByRole('button', { name: 'Choose 1 more' });
        fireEvent.click(blocked);
        expect(posts(calls)).toEqual([]);
        expect(screen.queryByTestId('dashboard')).not.toBeInTheDocument();

        fireEvent.change(screen.getByRole('combobox', { name: 'Choice for title 2' }), {
            target: { value: 'S01E02' },
        });
        fireEvent.click(await within(bar).findByRole('button', { name: 'Proceed' }));

        await screen.findByTestId('dashboard');
        expect(posts(calls)).toEqual([
            {
                url: '/api/jobs/1/review/batch',
                body: {
                    decisions: [
                        { title_id: 1, episode_code: 'S01E01' },
                        { title_id: 2, episode_code: 'S01E02' },
                    ],
                },
            },
            { url: '/api/jobs/1/process-matched', body: null },
        ]);
    });

    it('does not proceed while two tracks share an episode', async () => {
        const calls = mockBackend();
        renderPage();
        await screen.findByTestId('simple-review');

        fireEvent.change(screen.getByRole('combobox', { name: 'Choice for title 2' }), {
            target: { value: 'S01E01' },
        });

        const bar = screen.getByTestId('review-actionbar');
        fireEvent.click(await within(bar).findByRole('button', { name: 'Fix the conflict' }));
        expect(posts(calls)).toEqual([]);
        expect(screen.getAllByRole('alert').some((el) => /also chosen for #1/i.test(el.textContent ?? ''))).toBe(true);
    });

    it('sends a discard and an extra like any other choice', async () => {
        const calls = mockBackend([title(1), title(2)]);
        renderPage();
        await screen.findByTestId('simple-review');

        fireEvent.change(screen.getByRole('combobox', { name: 'Choice for title 1' }), { target: { value: 'extra' } });
        fireEvent.change(screen.getByRole('combobox', { name: 'Choice for title 2' }), { target: { value: 'discard' } });
        fireEvent.click(await screen.findByRole('button', { name: 'Proceed' }));

        await screen.findByTestId('dashboard');
        expect(posts(calls)[0].body).toEqual({
            decisions: [
                { title_id: 1, episode_code: 'extra' },
                { title_id: 2, episode_code: 'skip' },
            ],
        });
    });

    it('opens the full inspector under a track on request, and closes it again', async () => {
        mockBackend();
        renderPage();
        await screen.findByTestId('simple-review');

        fireEvent.click(screen.getByRole('button', { name: 'Details for title 2' }));

        const inspector = await screen.findByTestId('review-inline-inspector');
        const row = screen.getAllByTestId('simple-row')[1];
        expect(row).toContainElement(inspector);
        expect(within(inspector).getByText(/inspector — title #2/i)).toBeInTheDocument();
        expect(within(inspector).getByText('Ranked candidates')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Details for title 2' }));
        await waitFor(() => expect(screen.queryByTestId('review-inline-inspector')).not.toBeInTheDocument());
    });

    it('keeps saving for later and re-matching available under the list', async () => {
        const calls = mockBackend();
        renderPage();
        await screen.findByTestId('simple-review');

        expect(screen.getByRole('button', { name: /re-match all/i })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /save and finish later/i }));

        await screen.findByTestId('dashboard');
        expect(posts(calls).map((p) => p.url)).toEqual(['/api/jobs/1/review/batch']);
    });

    it('puts the one button in the header on a wide screen', async () => {
        stubViewport({ wide: true });
        mockBackend();
        renderPage();
        await screen.findByTestId('simple-review');

        const header = screen.getByTestId('sv-page-header');
        expect(within(header).getByRole('button', { name: 'Choose 1 more' })).toBeInTheDocument();
        expect(within(header).queryByRole('button', { name: /keyboard shortcuts/i })).not.toBeInTheDocument();
        expect(screen.queryByTestId('review-dock')).not.toBeInTheDocument();
    });

    it('leaves a disc that has not been ripped on the usual page', async () => {
        mockBackend([title(1, { state: 'pending' }), title(2, { state: 'skipped' })]);
        renderPage();
        await screen.findByRole('button', { name: /start rip/i });

        expect(screen.queryByTestId('simple-review')).not.toBeInTheDocument();
        expect(document.querySelectorAll('[data-title-row]')).toHaveLength(2);
    });
});
