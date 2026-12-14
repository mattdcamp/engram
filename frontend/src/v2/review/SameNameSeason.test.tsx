import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../api/queries';
import { IdentityStep } from './IdentityStep';
import { missingSeasonNote } from './seasonCheck';

const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

/** Fargo the series has five seasons; a same-name miniseries has one; the film has none. */
const SEASONS: Record<number, number[]> = { 60622: [0, 1, 2, 3, 4, 5], 999: [1], 3452: [1, 2, 3], 195241: [1] };
const lookups: number[] = [];

function stubServer() {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        if (url.pathname === '/api/tmdb/search') {
            return json({
                results: [
                    { tmdb_id: 60622, name: 'Fargo', type: 'tv', year: '2014', poster_path: null },
                    { tmdb_id: 999, name: 'Fargo', type: 'tv', year: '2030', poster_path: null },
                    { tmdb_id: 275, name: 'Fargo', type: 'movie', year: '1996', poster_path: null },
                ],
            });
        }
        const seasons = url.pathname.match(/^\/api\/tmdb\/tv\/(\d+)\/seasons$/);
        if (seasons) {
            lookups.push(Number(seasons[1]));
            return json({ tmdb_id: Number(seasons[1]), season_numbers: SEASONS[Number(seasons[1])] ?? [] });
        }
        return json({});
    });
}

function renderStep(job: Partial<Job>) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={queryClient}>
            <IdentityStep job={{ id: 9, state: 'review_needed', content_type: 'tv', volume_label: 'DISC', ...job } as Job} onDone={vi.fn()} />
        </QueryClientProvider>,
    );
}

const optionFor = (name: RegExp) => screen.getByRole('radio', { name }).closest('label')!;

afterEach(() => {
    vi.unstubAllGlobals();
    lookups.length = 0;
});

describe('same-name season warning', () => {
    it('words the note, and says nothing when the season is there or unknown', () => {
        expect(missingSeasonNote([1], 3)).toBe('TMDB lists no season 3');
        expect(missingSeasonNote([1, 2], 0)).toBe('TMDB lists no specials');
        expect(missingSeasonNote([1, 2, 3], 3)).toBeNull();
        expect(missingSeasonNote([1], 'all')).toBeNull();
        expect(missingSeasonNote(undefined, 3)).toBeNull();
    });

    it('flags each TV result that has no season of the disc, asking once per show', async () => {
        stubServer();
        renderStep({ detected_title: 'Fargo', detected_season: 3 });
        await screen.findByRole('radio', { name: /Fargo 1996/ });
        await waitFor(() => expect(within(optionFor(/Fargo 2030/)).getByText('TMDB lists no season 3')).toBeInTheDocument());
        expect(optionFor(/Fargo 2014/).querySelector('[data-season-missing]')).toBeNull();
        expect(optionFor(/Fargo 1996/).querySelector('[data-season-missing]')).toBeNull();
        // The series and the miniseries are looked up once each; the film never.
        expect([...lookups].sort()).toEqual([60622, 999].sort());
    });

    it('stays quiet, and asks nothing, while the disc is for all seasons', async () => {
        stubServer();
        renderStep({ detected_title: 'Fargo', detected_season: null });
        await screen.findByRole('radio', { name: /Fargo 2030/ });
        expect(document.querySelector('[data-season-missing]')).toBeNull();
        expect(lookups).toEqual([]);
    });

    it('flags a same-name twin without the season', async () => {
        stubServer();
        renderStep({
            detected_title: 'Frasier',
            detected_season: 2,
            candidates_json: JSON.stringify([
                { tmdb_id: 3452, name: 'Frasier', year: '1993', popularity: 75.6 },
                { tmdb_id: 195241, name: 'Frasier', year: '2023', popularity: 5.7 },
            ]),
        });
        const suggestions = screen.getByRole('radiogroup', { name: 'Suggestions' });
        const twin = within(suggestions).getByRole('radio', { name: /Frasier 2023/ }).closest('label')!;
        await waitFor(() => expect(within(twin).getByText('TMDB lists no season 2')).toBeInTheDocument());
        const older = within(suggestions).getByRole('radio', { name: /Frasier 1993/ }).closest('label')!;
        expect(older.querySelector('[data-season-missing]')).toBeNull();
    });
});
