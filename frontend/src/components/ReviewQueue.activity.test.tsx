import '@testing-library/jest-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewQueue from './ReviewQueue';
import type { WebSocketMessage } from '../types';

// Capture the page's WebSocket listener so the test can push messages to it.
const listeners: Array<(msg: WebSocketMessage) => void> = [];
vi.mock('../hooks/useWebSocket', () => ({
    useWebSocket: () => ({
        addMessageListener: (listener: (msg: WebSocketMessage) => void) => {
            listeners.push(listener);
            return () => {
                listeners.splice(listeners.indexOf(listener), 1);
            };
        },
    }),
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

function mockBackend(titles: unknown[]) {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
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
        }),
    );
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

function push(msg: WebSocketMessage) {
    act(() => {
        for (const listener of [...listeners]) listener(msg);
    });
}

beforeEach(() => {
    listeners.length = 0;
    vi.unstubAllGlobals();
    localStorage.clear();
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

describe('ReviewQueue: transcription and AI progress', () => {
    it('shows a step the server reports live, and clears it when done', async () => {
        mockBackend([title(1), title(2)]);
        renderPage();
        await waitFor(() => expect(document.querySelector('[data-title-row="2"]')).toBeInTheDocument());

        push({
            type: 'title_activity',
            job_id: 1,
            title_id: 2,
            activity: { phase: 'transcribing', percent: 37, phase_elapsed_seconds: 4, source: 'ai_check' },
        });
        const row = document.querySelector<HTMLElement>('[data-title-row="2"]')!;
        expect(row).toHaveTextContent('Transcribing 37%');
        expect(document.querySelector('[data-title-row="1"]')).not.toHaveTextContent('Transcribing');

        // Another job's track with the same id is not this one.
        push({
            type: 'title_activity',
            job_id: 9,
            title_id: 2,
            activity: null,
        });
        expect(row).toHaveTextContent('Transcribing 37%');

        push({ type: 'title_activity', job_id: 1, title_id: 2, activity: null });
        expect(screen.queryByTestId('title-activity')).not.toBeInTheDocument();
    });

    it('shows a step that was already running when the page loaded', async () => {
        mockBackend([
            title(1, {
                activity: { phase: 'asking_ai', percent: null, phase_elapsed_seconds: 7, source: 'ai_check' },
            }),
        ]);
        renderPage();
        await waitFor(() =>
            expect(document.querySelector('[data-title-row="1"]')).toHaveTextContent('Asking AI · 0:07'),
        );
    });
});
