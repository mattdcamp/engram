import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { posterQuery, type Job } from '../api/queries';
import { Poster } from './Poster';

const job = { id: 7, tmdb_id: 78, tmdb_name: 'Blade Runner', volume_label: 'BLADE_RUNNER' } as Job;

function renderPoster(posterUrl: string | null) {
    const queryClient = new QueryClient();
    queryClient.setQueryData(posterQuery(job.id).queryKey, { poster_url: posterUrl });
    return render(
        <QueryClientProvider client={queryClient}>
            <Poster job={job} />
        </QueryClientProvider>,
    );
}

describe('Poster', () => {
    it('shows the TMDB poster', () => {
        const { container } = renderPoster('https://image.tmdb.org/t/p/w500/blade.jpg');
        expect(container.querySelector('img')).toHaveAttribute('src', 'https://image.tmdb.org/t/p/w500/blade.jpg');
    });

    it("shows the title's initial when TMDB has no poster", () => {
        const { container } = renderPoster(null);
        expect(container.querySelector('img')).toBeNull();
        expect(container).toHaveTextContent('B');
    });
});
