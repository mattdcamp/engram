import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewQueue from './ReviewQueue';

vi.mock('../hooks/useWebSocket', () => ({
    useWebSocket: () => ({ addMessageListener: () => () => {} }),
}));

const WARNING =
    'Feature is 146 min; Harry Potter and the Deathly Hallows: Part 2 runs 130 min on TMDB. ' +
    'Check this is the right movie before you select it. If this is an extended cut, select it as usual.';

const TITLES = [
    {
        id: 709,
        job_id: 64,
        title_index: 2,
        duration_seconds: 8765,
        file_size_bytes: 59_336_189_952,
        chapter_count: 30,
        is_selected: true,
        output_filename: 'Harry Potter and the Deathly Hallows - Part 1_t02.mkv',
        matched_episode: null,
        match_confidence: 0,
        state: 'matched',
        video_resolution: '4K',
        source_filename: '00037.mpls',
    },
];

function mockBackend(job: Record<string, unknown>) {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
            const body = url.endsWith('/titles')
                ? TITLES
                : url.startsWith('/api/config')
                  ? { tmdb_configured: true }
                  : {
                        id: 64,
                        state: 'review_needed',
                        content_type: 'movie',
                        detected_title: 'Harry Potter and the Deathly Hallows: Part 2',
                        volume_label: 'Harry Potter_DeathlyHallowsP1',
                        tmdb_id: 12445,
                        ...job,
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
        <MemoryRouter initialEntries={['/review/64']}>
            <Routes>
                <Route path="/review/:jobId" element={<ReviewQueue />} />
            </Routes>
        </MemoryRouter>,
    );
}

beforeEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
    }));
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('Movie review: runtime warning', () => {
    it('shows the lengths when the feature does not match the chosen movie', async () => {
        mockBackend({ runtime_warning: WARNING });
        renderPage();
        const notice = await screen.findByTestId('runtime-warning-notice');
        expect(notice).toHaveTextContent('Feature is 146 min');
        expect(notice).toHaveTextContent('runs 130 min on TMDB');
    });

    it('shows nothing extra when there is no warning', async () => {
        mockBackend({ runtime_warning: null });
        renderPage();
        await screen.findByText('Select movie version');
        expect(screen.queryByTestId('runtime-warning-notice')).not.toBeInTheDocument();
    });
});
