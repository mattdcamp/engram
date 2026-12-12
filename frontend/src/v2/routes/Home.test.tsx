import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { jobsKey, type Job } from '../api/queries';
import { createAppRouter } from '../router';

async function renderWith(jobs: Partial<Job>[]) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    queryClient.setQueryData(jobsKey(), jobs as Job[]);
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/v2'] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('link', { name: /Engram/ });
}

describe('v2 Home', () => {
    it('lists discs that need you first, with a way to review them', async () => {
        await renderWith([
            { id: 1, state: 'ripping', content_type: 'tv', detected_title: 'Firefly', detected_season: 1, volume_label: 'FIREFLY_D1', total_titles: 6 },
            { id: 2, state: 'review_needed', content_type: 'movie', tmdb_name: 'Blade Runner', tmdb_year: 1982, volume_label: 'BLADE_RUNNER', total_titles: 48, review_reason: 'Multiple feature-length titles found.' },
        ]);
        const items = await screen.findAllByRole('listitem');
        expect(items[0]).toHaveTextContent('Blade Runner (1982)');
        expect(items[0]).toHaveTextContent('Needs you');
        expect(items[0]).toHaveTextContent('Multiple feature-length titles found.');
        expect(screen.getByRole('link', { name: 'Review' })).toHaveAttribute('href', '/v2/review/2');
        expect(items[1]).toHaveTextContent('Firefly · Season 1');
        expect(items[1]).toHaveTextContent('FIREFLY_D1 · 6 tracks');
    });

    it('says so when there are no discs', async () => {
        await renderWith([]);
        expect(await screen.findByText('No discs right now.')).toBeInTheDocument();
    });
});
