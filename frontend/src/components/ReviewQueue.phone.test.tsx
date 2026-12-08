import '@testing-library/jest-dom';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewQueue from './ReviewQueue';

vi.mock('../hooks/useWebSocket', () => ({
    useWebSocket: () => ({ addMessageListener: () => () => {} }),
}));

const title = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    job_id: 1,
    title_index: id,
    duration_seconds: 1320,
    file_size_bytes: 1_000_000,
    chapter_count: 5,
    is_selected: true,
    output_filename: null,
    matched_episode: null,
    match_confidence: 0,
    state: 'review',
    ...extra,
});

function mockBackend(titles: unknown[] = [title(1), title(2), title(3)]) {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
            const body = url.endsWith('/titles')
                ? titles
                : url.includes('/season-roster')
                  ? { available: false, episodes: [] }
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
            return { ok: true, status: 200, json: async () => body, text: async () => '' };
        }),
    );
}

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
            </Routes>
        </MemoryRouter>,
    );
}

const row = (id: number) => document.querySelector<HTMLElement>(`[data-title-row="${id}"]`)!;

describe('ReviewQueue on a wide screen', () => {
    beforeEach(() => {
        vi.unstubAllGlobals();
        stubViewport({ wide: true });
        mockBackend();
    });
    afterEach(() => vi.unstubAllGlobals());

    it('keeps the inspector beside the list and the actions in the header', async () => {
        renderPage();
        await screen.findByText('Ranked candidates');

        expect(screen.queryByTestId('title-detail-slot')).not.toBeInTheDocument();
        expect(screen.queryByTestId('review-inline-inspector')).not.toBeInTheDocument();
        expect(screen.queryByTestId('review-dock')).not.toBeInTheDocument();
        const header = screen.getByTestId('sv-page-header');
        expect(within(header).getByRole('button', { name: /re-match all/i })).toBeInTheDocument();
        expect(within(header).getByRole('button', { name: /keyboard shortcuts/i })).toBeInTheDocument();
    });

    it('opens on the first ripped track, not on one that was skipped', async () => {
        mockBackend([title(1, { state: 'skipped' }), title(2), title(3)]);
        renderPage();

        expect(await screen.findByText(/inspector — title #2/i)).toBeInTheDocument();
        expect(row(1)).toHaveTextContent('skipped, not ripped');
    });
});

describe('ReviewQueue on a phone', () => {
    const scrollIntoView = vi.fn();

    beforeEach(() => {
        vi.unstubAllGlobals();
        stubViewport({ wide: false });
        mockBackend();
        scrollIntoView.mockClear();
        Element.prototype.scrollIntoView = scrollIntoView;
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        // @ts-expect-error jsdom has no scrollIntoView of its own to restore
        delete Element.prototype.scrollIntoView;
    });

    it('opens the inspector under the selected title', async () => {
        renderPage();
        const inspector = await screen.findByTestId('review-inline-inspector');

        // The first title is selected to begin with; its inspector sits in the
        // slot inside that row, not in a column of its own.
        const slot = screen.getByTestId('title-detail-slot');
        expect(slot).toContainElement(inspector);
        expect(row(1).parentElement).toContainElement(slot);
        expect(within(inspector).getByText('Ranked candidates')).toBeInTheDocument();
        expect(within(inspector).getByText(/inspector — title #1/i)).toBeInTheDocument();
        // Nothing scrolls when the page first opens.
        expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it('moves the inspector to the title that is tapped and brings that row into view', async () => {
        renderPage();
        await screen.findByTestId('review-inline-inspector');

        fireEvent.click(row(3));

        await waitFor(() =>
            expect(row(3).parentElement).toContainElement(screen.getByTestId('review-inline-inspector')),
        );
        expect(screen.getAllByTestId('title-detail-slot')).toHaveLength(1);
        expect(row(1).parentElement).not.toContainElement(screen.getByTestId('review-inline-inspector'));
        expect(screen.getByText(/inspector — title #3/i)).toBeInTheDocument();
        // Once the inspector is in place, not before: the page is too short to
        // scroll the row to the top until then.
        await waitFor(() => expect(scrollIntoView).toHaveBeenCalledTimes(1));
        expect(scrollIntoView.mock.instances[0]).toBe(row(3));
    });

    it('docks the bulk selection bar above the page actions', async () => {
        renderPage();
        await screen.findByTestId('review-inline-inspector');
        expect(screen.getByTestId('review-dock-bulk')).toBeEmptyDOMElement();

        fireEvent.click(screen.getByRole('checkbox', { name: 'Select title 2 for bulk actions' }));

        const bulk = screen.getByTestId('review-dock-bulk');
        await waitFor(() => expect(within(bulk).getByText('1 selected')).toBeInTheDocument());
        expect(within(bulk).getByRole('button', { name: 'Mark as Extra' })).toBeInTheDocument();
        expect(screen.getAllByText('1 selected')).toHaveLength(1);
        // Checking a row is not picking it: the inspector and the screen stay put.
        expect(row(1).parentElement).toContainElement(screen.getByTestId('review-inline-inspector'));
        expect(scrollIntoView).not.toHaveBeenCalled();
    });

    it('docks the page actions to the bottom bar instead of the header', async () => {
        renderPage();
        await screen.findByTestId('review-inline-inspector');

        const bar = screen.getByTestId('review-actionbar');
        await waitFor(() =>
            expect(within(bar).getByRole('button', { name: /re-match all/i })).toBeInTheDocument(),
        );
        const header = screen.getByTestId('sv-page-header');
        expect(within(header).queryByRole('button', { name: /re-match all/i })).not.toBeInTheDocument();
        // Still the same single button, not a copy in each place.
        expect(screen.getAllByRole('button', { name: /re-match all/i })).toHaveLength(1);
    });

    it('still says so when no title is waiting for review', async () => {
        mockBackend([title(1, { state: 'completed', matched_episode: 'S01E01' })]);
        renderPage();

        expect(await screen.findByText('No titles awaiting review.')).toBeInTheDocument();
        expect(screen.queryByTestId('title-detail-slot')).not.toBeInTheDocument();
    });
});
