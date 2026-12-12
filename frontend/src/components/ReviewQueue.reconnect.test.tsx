import '@testing-library/jest-dom';
import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewQueue from './ReviewQueue';

// Capture the page's onOpen so the test can play a socket (re)connecting.
const opens: Array<() => void> = [];
vi.mock('../hooks/useWebSocket', () => ({
    useWebSocket: (_url: string, options: { onOpen?: () => void } = {}) => {
        if (options.onOpen) opens.push(options.onOpen);
        return { addMessageListener: () => () => {} };
    },
}));

const title = (id: number, extra: Record<string, unknown> = {}) => ({
    id,
    job_id: 1,
    title_index: id,
    duration_seconds: 2680,
    file_size_bytes: 1_000_000,
    chapter_count: 5,
    is_selected: true,
    output_filename: `Show_t0${id}.mkv`,
    matched_episode: null,
    match_confidence: 0,
    state: 'review',
    ...extra,
});

let titles: unknown[] = [];
const fetchMock = vi.fn(async (url: string) => {
    const body = url.endsWith('/titles')
        ? titles
        : url.includes('/season-roster')
          ? { available: true, season_number: 3, show_id: 1972, reason: null, episodes: [] }
          : url.startsWith('/api/config')
            ? { tmdb_configured: true }
            : {
                  id: 1,
                  state: 'review_needed',
                  content_type: 'tv',
                  detected_title: 'Battlestar Galactica',
                  detected_season: 3,
                  tmdb_id: 1972,
              };
    return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => body,
        text: async () => JSON.stringify(body),
    };
});

const titleFetches = () => fetchMock.mock.calls.filter(([url]) => url === '/api/jobs/1/titles').length;

function renderPage() {
    return render(
        <MemoryRouter initialEntries={['/review/1']}>
            <Routes>
                <Route path="/review/:jobId" element={<ReviewQueue />} />
            </Routes>
        </MemoryRouter>,
    );
}

// The page re-renders often; every render hands the hook the latest onOpen.
const latestOpen = () => act(() => opens[opens.length - 1]());

beforeEach(() => {
    opens.length = 0;
    fetchMock.mockClear();
    titles = [title(1), title(2)];
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query.includes('min-width: 768px'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
    }));
});
afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
});

describe('ReviewQueue: WebSocket reconnect', () => {
    it('does not refetch on the first connect, which the mount fetch covers', async () => {
        renderPage();
        await waitFor(() => expect(document.querySelector('[data-title-row="2"]')).toBeInTheDocument());
        const before = titleFetches();

        latestOpen();

        await new Promise((r) => setTimeout(r, 20));
        expect(titleFetches()).toBe(before);
    });

    it('reloads the titles after a reconnect, picking up updates missed meanwhile', async () => {
        renderPage();
        await waitFor(() => expect(document.querySelector('[data-title-row="2"]')).toBeInTheDocument());
        latestOpen(); // first connect

        // While the socket was down (phone asleep), track 2 was removed from review.
        titles = [title(1)];
        const before = titleFetches();
        latestOpen(); // reconnect

        await waitFor(() => expect(titleFetches()).toBe(before + 1));
        await waitFor(() => expect(document.querySelector('[data-title-row="2"]')).not.toBeInTheDocument());
        expect(document.querySelector('[data-title-row="1"]')).toBeInTheDocument();
    });
});
