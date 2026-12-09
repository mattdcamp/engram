import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ReviewQueue from './ReviewQueue';

vi.mock('../hooks/useWebSocket', () => ({
    useWebSocket: () => ({ addMessageListener: () => () => {} }),
}));

const feature = (id: number, source: string, extra: Record<string, unknown> = {}) => ({
    id,
    job_id: 1,
    title_index: id,
    duration_seconds: 7485,
    file_size_bytes: 55_400_000_000,
    chapter_count: 50,
    is_selected: true,
    output_filename: `A_NEW_HOPE_t0${id}.mkv`,
    matched_episode: null,
    match_confidence: 0,
    state: 'review',
    video_resolution: '4K',
    source_filename: source,
    ...extra,
});

// A New Hope back in the drive: last time its 00802.mpls was filed.
const TITLES = [
    feature(0, '00802.mpls', {
        ripped_before: [{ job_id: 5, outcome: 'filed', filed_as: 'Star Wars (1977) {edition-Theatrical}' }],
        audio_languages: ['en', 'fr'],
        version_role: 'alternate',
        alternate_of: 4,
    }),
    feature(4, '00800.mpls', {
        ripped_before: [{ job_id: 5, outcome: 'skipped' }],
        version_role: 'original',
    }),
];

function mockBackend() {
    vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
            const body = url.endsWith('/titles')
                ? TITLES
                : url.startsWith('/api/config')
                  ? { tmdb_configured: true }
                  : {
                        id: 1,
                        state: 'review_needed',
                        content_type: 'movie',
                        detected_title: 'Star Wars',
                        volume_label: 'A_NEW_HOPE',
                        tmdb_id: 11,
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
    localStorage.clear();
});

describe('movie review with Track details on', () => {
    beforeEach(() => localStorage.setItem('engram:display:trackDetails', 'true'));

    it('shows each version’s playlist and what became of it last time', async () => {
        mockBackend();
        renderPage();

        expect(await screen.findByTestId('movie-source-0')).toHaveTextContent('00802.mpls');
        expect(screen.getByTestId('movie-source-4')).toHaveTextContent('00800.mpls');
        expect(screen.getByTestId('movie-prior-rip-0')).toHaveTextContent(
            'In library as Star Wars (1977) {edition-Theatrical} (job 5)',
        );
        expect(screen.getByTestId('movie-prior-rip-4')).toHaveTextContent('Last time: skipped (job 5)');
        expect(screen.getByTestId('movie-languages-0')).toHaveTextContent('ENFR');
        expect(screen.queryByTestId('movie-languages-4')).not.toBeInTheDocument();
    });

    it('marks the likely original and the localized version', async () => {
        mockBackend();
        renderPage();

        expect(await screen.findByTestId('movie-version-4')).toHaveTextContent('LIKELY ORIGINAL');
        expect(screen.getByTestId('movie-version-0')).toHaveTextContent('ALT VERSION');
    });
});

describe('movie review with Track details off', () => {
    it('leaves the rows as they were', async () => {
        mockBackend();
        renderPage();

        await screen.findByText('Select movie version');
        expect(screen.queryByTestId('movie-source-0')).not.toBeInTheDocument();
        expect(screen.queryByTestId('movie-prior-rip-0')).not.toBeInTheDocument();
        expect(screen.queryByTestId('movie-languages-0')).not.toBeInTheDocument();
        expect(screen.queryByTestId('movie-version-4')).not.toBeInTheDocument();
    });
});
