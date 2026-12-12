import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { jobKey, reviewPlanKey, type Job, type ReviewPlan, type ReviewTrack } from '../api/queries';
import { createAppRouter } from '../router';

const track = (index: number, extra: Partial<ReviewTrack>): ReviewTrack => ({
    title_id: 100 + index,
    title_index: index,
    duration_seconds: 600,
    state: 'review',
    group: 'extras',
    suggested_action: 'none',
    reason: { code: 'too_short', text: '10 min: too short to be the feature', evidence: {} },
    matched_episode: null,
    match_confidence: 0,
    video_resolution: '4K',
    is_extra: false,
    ...extra,
});

const plan: ReviewPlan = {
    job_id: 1,
    content_type: 'movie',
    job_state: 'review_needed',
    review_reason: 'Multiple feature-length titles found. Please select the correct version.',
    extras_policy: 'skip',
    groups: [
        { key: 'features', label: 'Feature', title_ids: [100, 103], collapsed: false, summary: '2 tracks · 1:53:12 to 1:57:36' },
        { key: 'alternates', label: 'Alternate versions', title_ids: [], collapsed: true, summary: 'None' },
        { key: 'extras', label: 'Extras', title_ids: [105, 106], collapsed: true, summary: '2 tracks · 0:30 to 14:10' },
        { key: 'not_ripped', label: 'Not ripped', title_ids: [], collapsed: true, summary: 'None' },
    ],
    tracks: [
        track(0, {
            group: 'features', duration_seconds: 7056, suggested_action: 'feature',
            reason: { code: 'likely_original', text: 'Likely the original version', evidence: { minutes: 118 } },
        }),
        track(3, {
            group: 'features', duration_seconds: 6792, suggested_action: 'discard',
            reason: { code: 'feature_candidate', text: 'Another feature-length cut, −5 min from #0', evidence: {} },
        }),
        track(5, { duration_seconds: 30 }),
        track(6, { duration_seconds: 850 }),
    ],
    blockers: [{ code: 'runtime_mismatch', text: 'Feature is 118 min; Blade Runner 2049 runs 164 min on TMDB.', count: 0 }],
    primary_action: {
        code: 'file_movie', label: 'File #0 as the movie, skip 3 others', enabled: true, title_id: 100,
        requires_confirmation: true,
    },
};

async function renderReview() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    queryClient.setQueryData(jobKey(1), {
        id: 1, content_type: 'movie', tmdb_name: 'Blade Runner', tmdb_year: 1982, volume_label: 'BLADE_RUNNER',
    } as Job);
    queryClient.setQueryData(reviewPlanKey(1), plan);
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/v2/review/1'] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Blade Runner (1982)' });
}

describe('Review v2 (read-only)', () => {
    it('shows the disc, its groups and a reason on every track', async () => {
        await renderReview();
        expect(screen.getByText('Movie · 4 tracks')).toBeInTheDocument();

        const features = document.querySelector<HTMLDetailsElement>('[data-group="features"]')!;
        expect(features.open).toBe(true);
        const original = within(features).getByText('#0').closest('li')!;
        expect(original).toHaveTextContent('1:57:36');
        expect(original).toHaveTextContent('Likely the original version');
        expect(original).toHaveTextContent('File as the movie');
        expect(within(features).getByText('#3').closest('li')).toHaveTextContent('Skip');

        const extras = document.querySelector<HTMLDetailsElement>('[data-group="extras"]')!;
        expect(extras.open).toBe(false);
        expect(extras).toHaveTextContent('2 tracks · 0:30 to 14:10');
        // Empty groups aren't drawn.
        expect(document.querySelector('[data-group="alternates"]')).toBeNull();
    });

    it('states the blocker and the one action, which is read-only for now', async () => {
        await renderReview();
        expect(document.querySelector('[data-blocker="runtime_mismatch"]')).toHaveTextContent(
            'Blade Runner 2049 runs 164 min',
        );
        const action = screen.getByRole('button', { name: 'File #0 as the movie, skip 3 others' });
        expect(action).toBeDisabled();
        expect(screen.getByRole('link', { name: 'Act on the current page' })).toHaveAttribute('href', '/review/1');
    });
});
