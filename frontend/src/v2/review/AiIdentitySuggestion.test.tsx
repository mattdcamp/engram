import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan } from '../api/queries';
import { card, job, renderHome, requests, stubServer } from '../dashboard/testing';
import { createAppRouter } from '../router';
import { aiSuggestionFor, suggestionEffect } from './aiIdentity';

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

const ai = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ status: 'ready', content_type: 'tv', tmdb_id: 1437, name: 'Firefly', year: '2002', season: 1, confidence: 0.87, reason: 'The label reads FIREFLY_D1.', ...extra });
const posts = () => requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/review/destinations'));

describe('aiSuggestionFor', () => {
    const base = { state: 'review_needed', ai_identity_json: ai(), tmdb_id: 999, content_type: 'tv', detected_season: 1 };

    it('offers a ready suggestion that names another title', () => {
        expect(aiSuggestionFor(base)).toMatchObject({ name: 'Firefly', tmdb_id: 1437, season: 1 });
    });

    it('offers it when only the season or the kind differs', () => {
        expect(aiSuggestionFor({ ...base, tmdb_id: 1437, detected_season: 2 })).not.toBeNull();
        expect(aiSuggestionFor({ ...base, tmdb_id: 1437, content_type: 'movie' })).not.toBeNull();
    });

    it('stays quiet when the disc already is what the AI says', () => {
        expect(aiSuggestionFor({ ...base, tmdb_id: 1437 })).toBeNull();
        expect(aiSuggestionFor({ ...base, tmdb_id: 1437, detected_season: 3, ai_identity_json: ai({ season: null }) })).toBeNull();
    });

    it('stays quiet until the suggestion is ready and usable', () => {
        expect(aiSuggestionFor({ ...base, ai_identity_json: ai({ status: 'pending' }) })).toBeNull();
        expect(aiSuggestionFor({ ...base, ai_identity_json: ai({ status: 'applied' }) })).toBeNull();
        expect(aiSuggestionFor({ ...base, ai_identity_json: ai({ tmdb_id: null }) })).toBeNull();
        expect(aiSuggestionFor({ ...base, ai_identity_json: 'not json' })).toBeNull();
        expect(aiSuggestionFor({ ...base, ai_identity_json: null })).toBeNull();
    });

    it('only where the server takes an identity answer', () => {
        expect(aiSuggestionFor({ ...base, state: 'ripping' })).not.toBeNull();
        for (const state of ['identifying', 'matching', 'organizing', 'completed', 'failed']) {
            expect(aiSuggestionFor({ ...base, state })).toBeNull();
        }
    });

    it('says what using it does', () => {
        expect(suggestionEffect('ripping', 'card')).toContain('The rip carries on');
        expect(suggestionEffect('review_needed', 'review')).toContain('Choices made on this page are dropped.');
        expect(suggestionEffect('review_needed', 'card')).not.toContain('this page');
    });
});

describe('AI identity suggestion on the disc card', () => {
    it('re-identifies a ripping disc with the suggestion, and says the rip carries on', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/7/re-identify', body: { status: 're-identifying', job_id: 7 } }]);
        await renderHome({ jobs: [job({ id: 7, state: 'ripping', content_type: 'tv', volume_label: 'FIREFLY_D1', tmdb_id: null, ai_identity_json: ai() })] });
        const item = await card(/FIREFLY_D1/);
        const box = within(item).getByTestId('ai-identity-suggestion');
        expect(box).toHaveTextContent('AI suggests Firefly (2002), season 1 · TV show · 87% sure');
        expect(box).toHaveTextContent('The label reads FIREFLY_D1.');
        const use = within(box).getByRole('button', { name: 'Use suggestion' });
        expect(use).toHaveAccessibleDescription(/identifies the disc again as this\. The rip carries on/);

        fireEvent.click(use);
        await waitFor(() =>
            expect(posts()).toEqual([
                { method: 'POST', path: '/api/jobs/7/re-identify', body: { title: 'Firefly', content_type: 'tv', tmdb_id: 1437, season: 1 } },
            ]),
        );
        expect(await within(item).findByText('Saved. Engram is looking at the disc again; the rip carries on.')).toBeInTheDocument();
    });

    it('sends a movie with no season', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/8/re-identify', body: { status: 're-identifying', job_id: 8 } }]);
        await renderHome({
            jobs: [job({ id: 8, state: 'ripping', volume_label: 'BR_DISC', ai_identity_json: ai({ content_type: 'movie', tmdb_id: 78, name: 'Blade Runner', year: '1982', season: null }) })],
        });
        fireEvent.click(within(await card(/BR_DISC/)).getByRole('button', { name: 'Use suggestion' }));
        await waitFor(() =>
            expect(posts()[0]?.body).toEqual({ title: 'Blade Runner', content_type: 'movie', tmdb_id: 78, season: null }),
        );
    });

    it('shows the server’s reason when it refuses', async () => {
        stubServer([{ method: 'POST', path: '/api/jobs/7/re-identify', status: 409, body: { detail: 'Job moved on to matching' } }]);
        await renderHome({ jobs: [job({ id: 7, state: 'ripping', content_type: 'tv', volume_label: 'FIREFLY_D1', ai_identity_json: ai() })] });
        const item = await card(/FIREFLY_D1/);
        fireEvent.click(within(item).getByRole('button', { name: 'Use suggestion' }));
        expect(await within(item).findByRole('alert')).toHaveTextContent("Couldn't use it: Job moved on to matching");
    });

    it('is not offered when the disc already is the suggestion, or while it identifies', async () => {
        stubServer();
        await renderHome({
            jobs: [
                job({ id: 1, state: 'ripping', content_type: 'tv', volume_label: 'SAME', tmdb_id: 1437, detected_season: 1, ai_identity_json: ai() }),
                job({ id: 2, state: 'identifying', content_type: 'tv', volume_label: 'BUSY', drive_id: 'F:', ai_identity_json: ai() }),
            ],
        });
        expect(within(await card(/SAME/)).queryByTestId('ai-identity-suggestion')).toBeNull();
        expect(within(await card(/BUSY/)).queryByTestId('ai-identity-suggestion')).toBeNull();
    });
});

describe('AI identity suggestion on the review page', () => {
    const plan: ReviewPlan = {
        job_id: 3,
        content_type: 'movie',
        job_state: 'review_needed',
        review_reason: null,
        extras_policy: 'skip',
        groups: [{ key: 'features', label: 'Feature', title_ids: [100], collapsed: false, summary: '1 track' }],
        tracks: [
            {
                title_id: 100, title_index: 0, duration_seconds: 7056, state: 'review', group: 'features', suggested_action: 'feature',
                reason: { code: 'longest', text: 'The longest track', evidence: {} }, matched_episode: null, match_confidence: 0,
                video_resolution: '1080p', is_extra: false, sources: [],
            },
        ],
        blockers: [],
        identity_sources: [],
        primary_action: {
            code: 'file_movie', label: 'Add #0 to the library as the movie', enabled: true, title_id: 100,
            requires_confirmation: true, keeps_extras: 0, deletes_rips: 0,
        },
    };

    it('identifies the disc again from review, saying the page’s choices are dropped, and the disc moves on', async () => {
        let state = 'review_needed';
        const discJob = () =>
            ({
                id: 3, state, content_type: 'movie', volume_label: 'BR_DISC', tmdb_name: 'Blade Runner 2049', tmdb_id: 335984,
                progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 1, error_message: null,
                ai_identity_json: ai({ content_type: 'movie', tmdb_id: 78, name: 'Blade Runner', year: '1982', season: null }),
            }) as Job;
        vi.stubGlobal('fetch', async (request: Request) => {
            const path = new URL(request.url).pathname;
            const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
            requests.push({ method: request.method, path, body });
            const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
            if (path === '/api/jobs/3/re-identify') {
                state = 'identifying';
                return json({ status: 're-identifying', job_id: 3 });
            }
            if (path === '/api/jobs') return json([discJob()]);
            if (path.endsWith('/review-plan')) return json({ ...plan, job_state: state });
            if (path.endsWith('/review/destinations')) return json({ destinations: [] });
            if (path.endsWith('/titles')) return json([]);
            if (path.endsWith('/poster')) return json({ poster_url: null });
            if (path === '/api/config') return json({});
            return json(discJob());
        });
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/review/3'] }));
        render(
            <QueryClientProvider client={queryClient}>
                <RouterProvider router={router} />
            </QueryClientProvider>,
        );
        const panel = await waitFor(() => {
            const el = document.querySelector<HTMLElement>('[data-panel="3"]');
            if (!el) throw new Error('no panel yet');
            return el;
        });
        const box = await within(panel).findByTestId('ai-identity-suggestion');
        expect(box).toHaveTextContent('AI suggests Blade Runner (1982) · movie · 87% sure');
        const use = within(box).getByRole('button', { name: 'Use suggestion' });
        expect(use).toHaveAccessibleDescription(/Choices made on this page are dropped\./);

        fireEvent.click(use);
        await waitFor(() =>
            expect(posts()).toEqual([
                { method: 'POST', path: '/api/jobs/3/re-identify', body: { title: 'Blade Runner', content_type: 'movie', tmdb_id: 78, season: null } },
            ]),
        );
        // The disc left review: its card closes, as after the identity step.
        await waitFor(() => expect(document.querySelector('[data-panel="3"]')).toBeNull());
        expect(screen.queryByRole('dialog')).toBeNull();
    });
});
