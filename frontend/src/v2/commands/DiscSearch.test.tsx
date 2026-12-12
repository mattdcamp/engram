import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { useKBar, type ActionImpl } from 'kbar';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobsQuery, type Job } from '../api/queries';
import { CommandPalette } from './CommandPalette';
import { DiscSearch } from './DiscSearch';

const navigate = vi.fn();
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => navigate }));

const searches: string[] = [];

const jobs = [
    { id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'Firefly', detected_season: 1, volume_label: 'FIREFLY_D1' },
    { id: 5, state: 'ripping', content_type: 'movie', tmdb_name: 'Alien', tmdb_year: 1979, volume_label: 'ALIEN' },
    { id: 1, state: 'completed', content_type: 'movie', tmdb_name: 'Heat', tmdb_year: 1995, volume_label: 'HEAT' },
] as Job[];
const filed = {
    id: 41,
    state: 'completed',
    outcome: 'filed',
    content_type: 'movie',
    tmdb_name: 'Blade Runner',
    tmdb_year: 1982,
    volume_label: 'BR_FINAL',
    completed_at: '2026-11-03T20:15:00Z',
    created_at: '2026-11-03T19:00:00Z',
};

// The palette as the rest of the app sees it: what it offers, and a way to type into it.
let palette: { actions: Record<string, ActionImpl>; type: (text: string) => void };
function Probe() {
    const { actions, query } = useKBar((state) => ({ actions: state.actions }));
    useEffect(() => {
        palette = { actions, type: (text) => query.setSearch(text) };
    });
    return null;
}

function renderPalette() {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        searches.push(`${url.pathname}?q=${url.searchParams.get('q')}`);
        const found = url.pathname === '/api/jobs/history' && url.searchParams.get('q') === 'final' ? [filed] : [];
        return new Response(JSON.stringify(found), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(jobsQuery().queryKey, jobs);
    render(
        <QueryClientProvider client={queryClient}>
            <CommandPalette>
                <DiscSearch />
                <Probe />
            </CommandPalette>
        </QueryClientProvider>,
    );
}

const offered = (section: string) =>
    Object.values(palette.actions)
        .filter((action) => action.section === section)
        .map((action) => action.name);
const run = (id: string) => act(() => palette.actions[id].command?.perform());

afterEach(() => {
    vi.unstubAllGlobals();
    navigate.mockClear();
    searches.length = 0;
});

describe('finding a disc from the palette', () => {
    it('offers the discs in the drives and the queue, and opens each where it lives', () => {
        renderPalette();
        expect(offered('Discs')).toEqual(['Review Firefly · Season 1', 'Show Alien (1979)']);
        // It reads the disc list the page already holds rather than asking again.
        expect(searches).toEqual([]);

        run('search.disc.2');
        expect(navigate).toHaveBeenLastCalledWith({ to: '/review/$jobId', params: { jobId: 2 } });
        run('search.disc.5');
        expect(navigate).toHaveBeenLastCalledWith({ to: '/', hash: 'job-5' });
    });

    it('finds a filed disc by what was typed, even when only its label matches, and opens its History page', async () => {
        renderPalette();
        act(() => palette.type('f'));
        act(() => palette.type('final'));
        await waitFor(() => expect(offered('History')).toHaveLength(1), { timeout: 3000 });

        expect(offered('History')[0]).toMatch(/^Blade Runner \(1982\) · Movie · In library /);
        // One letter is not a search, and typing is waited out: only the finished word was asked for.
        expect(searches).toEqual(['/api/jobs/history?q=final']);
        expect(palette.actions['search.history.41'].keywords).toContain('final');

        run('search.history.41');
        expect(navigate).toHaveBeenLastCalledWith({ to: '/history/$jobId', params: { jobId: 41 } });
    });
});
