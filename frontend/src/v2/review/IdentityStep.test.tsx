import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../api/queries';
import { IdentityStep } from './IdentityStep';
import { cleanLabel } from './identity';

type Hit = { tmdb_id: number; name: string; type: 'tv' | 'movie'; year: string; poster_path: string | null };

const bladeRunner: Hit = { tmdb_id: 78, name: 'Blade Runner', type: 'movie', year: '1982', poster_path: '/br.jpg' };
const bladeRunner2049: Hit = { tmdb_id: 335984, name: 'Blade Runner 2049', type: 'movie', year: '2017', poster_path: null };
const firefly: Hit = { tmdb_id: 1437, name: 'Firefly', type: 'tv', year: '2002', poster_path: '/ff.jpg' };
const fireproof: Hit = { tmdb_id: 14438, name: 'Fireproof', type: 'movie', year: '2008', poster_path: null };

const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

const posts: { path: string; body: unknown }[] = [];
const searches: string[] = [];

/**
 * A server with TMDB results per query. `held` replies wait until released,
 * to play out a slow, stale search; `answer` is what the identity POST returns.
 */
function stubServer({
    hits = {} as Record<string, Hit[]>,
    held = {} as Record<string, Promise<void>>,
    searchError = null as string | null,
    answer = json({ status: 'ok' }) as Response,
} = {}) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        if (request.method === 'POST') {
            posts.push({ path: url.pathname, body: await request.json() });
            return answer.clone();
        }
        if (url.pathname === '/api/tmdb/search') {
            const query = url.searchParams.get('query') ?? '';
            searches.push(query);
            await held[query];
            if (searchError) return json({ detail: searchError }, 400);
            return json({ results: hits[query] ?? [] });
        }
        const seasons = url.pathname.match(/^\/api\/tmdb\/tv\/(\d+)\/seasons$/);
        if (seasons) return json({ tmdb_id: Number(seasons[1]), season_numbers: [0, 1] });
        return json({});
    });
}

function renderStep(job: Partial<Job>) {
    const onDone = vi.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={queryClient}>
            <IdentityStep
                job={{ id: 9, state: 'review_needed', content_type: 'unknown', volume_label: 'DISC', ...job } as Job}
                onDone={onDone}
            />
        </QueryClientProvider>,
    );
    return { onDone };
}

const confirmButton = () => screen.getByRole('button', { name: /^(This is|Choose|Type the)/ });

afterEach(() => {
    vi.unstubAllGlobals();
    posts.length = 0;
    searches.length = 0;
});

describe('IdentityStep', () => {
    it('starts the search from the detected title, else a cleaned-up label', async () => {
        stubServer({ hits: { 'Blade Runner': [bladeRunner] } });
        renderStep({ volume_label: 'BLADE_RUNNER_DISC_1' });
        expect(screen.getByLabelText('Search TMDB')).toHaveValue('Blade Runner');
        expect(await screen.findByRole('radio', { name: /Blade Runner/ })).not.toBeChecked();
        expect(searches).toEqual(['Blade Runner']);
        expect(confirmButton()).toHaveTextContent('Choose what this disc is');
        expect(confirmButton()).toBeDisabled();
    });

    it('prefers the detected title over the label', () => {
        stubServer();
        renderStep({ detected_title: 'Firefly', volume_label: 'FF_S1_D1' });
        expect(screen.getByLabelText('Search TMDB')).toHaveValue('Firefly');
    });

    it('cleans volume labels into search text', () => {
        expect(cleanLabel('FIREFLY_S1D2')).toBe('Firefly');
        expect(cleanLabel('THE.WIRE.SEASON.3.DISC.2')).toBe('The Wire');
        expect(cleanLabel('Planet Earth II BLURAY')).toBe('Planet Earth II');
        expect(cleanLabel('')).toBe('');
    });

    it('files a movie picked from the search results', async () => {
        stubServer({ hits: { 'Blade Runner': [bladeRunner, bladeRunner2049] } });
        const { onDone } = renderStep({ detected_title: 'Blade Runner', content_type: 'movie' });
        const pick = await screen.findByRole('radio', { name: /Blade Runner 1982/ });
        expect(pick.closest('label')!.querySelector('img')).toHaveAttribute('src', 'https://image.tmdb.org/t/p/w92/br.jpg');
        fireEvent.click(pick);
        expect(pick).toBeChecked();
        expect(screen.queryByLabelText('Season')).toBeNull();
        fireEvent.click(confirmButton());
        await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
        expect(posts).toEqual([
            {
                path: '/api/jobs/9/re-identify',
                body: { title: 'Blade Runner', content_type: 'movie', season: null, tmdb_id: 78 },
            },
        ]);
    });

    it('files a TV show with the season picked from the ones TMDB lists', async () => {
        stubServer({ hits: { Fire: [fireproof], Firefly: [firefly] } });
        const { onDone } = renderStep({ volume_label: 'FIRE' });
        fireEvent.change(screen.getByLabelText('Search TMDB'), { target: { value: 'Firefly' } });
        fireEvent.click(await screen.findByRole('radio', { name: /Firefly 2002 · TV/ }));

        const season = screen.getByLabelText('Season');
        expect(season).toHaveValue('all');
        await waitFor(() =>
            expect(within(season).getAllByRole('option').map((o) => o.textContent)).toEqual([
                'All seasons',
                'Specials (season 0)',
                'Season 1',
            ]),
        );
        expect(confirmButton()).toHaveTextContent('This is Firefly (2002), all seasons');
        fireEvent.change(season, { target: { value: '1' } });
        fireEvent.click(screen.getByRole('button', { name: 'This is Firefly (2002), season 1' }));

        await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
        expect(posts).toEqual([
            {
                path: '/api/jobs/9/re-identify',
                body: { title: 'Firefly', content_type: 'tv', season: 1, tmdb_id: 1437 },
            },
        ]);
    });

    it('never lets a slow, stale search reply overwrite a newer one', async () => {
        let release = () => {};
        const held = { Fire: new Promise<void>((resolve) => (release = resolve)) };
        stubServer({ hits: { Fire: [fireproof], Firefly: [firefly] }, held });
        renderStep({ volume_label: 'FIRE' });
        await waitFor(() => expect(searches).toEqual(['Fire']));

        fireEvent.change(screen.getByLabelText('Search TMDB'), { target: { value: 'Firefly' } });
        expect(await screen.findByRole('radio', { name: /Firefly/ })).toBeInTheDocument();
        release();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(screen.getByRole('radio', { name: /Firefly/ })).toBeInTheDocument();
        expect(screen.queryByRole('radio', { name: /Fireproof/ })).toBeNull();
    });

    it("shows the server's reason when search can't run, and lets the title be typed", async () => {
        stubServer({ searchError: 'TMDB API key not configured' });
        const { onDone } = renderStep({ detected_title: 'Thunderbirds', content_type: 'tv' });
        expect(await screen.findByText('TMDB API key not configured')).toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Not on TMDB? Type the title' }));
        expect(screen.getByLabelText('Title')).toHaveValue('Thunderbirds');
        expect(screen.getByRole('radio', { name: 'TV show' })).toBeChecked();
        fireEvent.change(screen.getByLabelText('Season'), { target: { value: '2' } });
        fireEvent.click(screen.getByRole('button', { name: 'This is Thunderbirds, season 2' }));

        await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
        expect(posts).toEqual([
            {
                path: '/api/jobs/9/re-identify',
                body: { title: 'Thunderbirds', content_type: 'tv', season: 2, tmdb_id: null },
            },
        ]);
    });

    it("shows the server's reason when saving fails, and stays", async () => {
        stubServer({
            hits: { 'Blade Runner': [bladeRunner] },
            answer: json({ detail: 'Job must be in review_needed or ripping state, currently: completed' }, 400),
        });
        const { onDone } = renderStep({ detected_title: 'Blade Runner' });
        fireEvent.click(await screen.findByRole('radio', { name: /Blade Runner/ }));
        fireEvent.click(confirmButton());
        expect(await screen.findByRole('alert')).toHaveTextContent('currently: completed');
        expect(onDone).not.toHaveBeenCalled();
        expect(confirmButton()).toBeEnabled();
    });

    it('offers same-name twins as quick picks that keep the disc season', async () => {
        stubServer();
        const { onDone } = renderStep({
            detected_title: 'Frasier',
            content_type: 'tv',
            detected_season: 2,
            candidates_json: JSON.stringify([
                { tmdb_id: 3452, name: 'Frasier', year: '1993', popularity: 75.6 },
                { tmdb_id: 195241, name: 'Frasier', year: '2023', popularity: 5.7 },
            ]),
        });
        expect(screen.getByText('More than one show matches this disc. Which is it?')).toBeInTheDocument();
        const suggestions = screen.getByRole('radiogroup', { name: 'Suggestions' });
        fireEvent.click(within(suggestions).getByRole('radio', { name: /Frasier 2023/ }));
        fireEvent.click(screen.getByRole('button', { name: 'This is Frasier (2023), season 2' }));

        await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
        expect(posts).toEqual([
            {
                path: '/api/jobs/9/re-identify',
                body: { title: 'Frasier', content_type: 'tv', season: 2, tmdb_id: 195241 },
            },
        ]);
    });

    it("offers the AI's suggestion with its reason", async () => {
        stubServer();
        renderStep({
            volume_label: 'SERENITY',
            ai_identity_json: JSON.stringify({
                status: 'ready', content_type: 'tv', tmdb_id: 1437, name: 'Firefly', year: '2002', season: 1,
                confidence: 0.87, reason: 'The disc runtime matches four episodes.',
            }),
        });
        const pick = screen.getByRole('radio', { name: /AI suggests Firefly \(2002\), season 1 · TV show · 87% sure/ });
        expect(pick.closest('label')).toHaveTextContent('The disc runtime matches four episodes.');
        fireEvent.click(pick);
        fireEvent.click(screen.getByRole('button', { name: 'This is Firefly (2002), season 1' }));
        await waitFor(() =>
            expect(posts[0]).toEqual({
                path: '/api/jobs/9/re-identify',
                body: { title: 'Firefly', content_type: 'tv', season: 1, tmdb_id: 1437 },
            }),
        );
    });

    it('names a disc by hand through set-name when the disc asked for a name', async () => {
        stubServer();
        const { onDone } = renderStep({
            volume_label: 'XK29',
            identity_prompt_json: JSON.stringify({ kind: 'name', reason: 'Disc label unreadable' }),
        });
        expect(screen.getByText('Disc label unreadable')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Not on TMDB? Type the title' }));
        fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Home Movies 1998' } });
        fireEvent.click(screen.getByRole('radio', { name: 'TV show' }));
        fireEvent.click(screen.getByRole('button', { name: 'This is Home Movies 1998, all seasons' }));

        await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
        expect(posts).toEqual([
            {
                path: '/api/jobs/9/set-name',
                body: { name: 'Home Movies 1998', content_type: 'tv', season: null, all_seasons: true },
            },
        ]);
    });

    it('asks only for the season when that is all that is missing', async () => {
        stubServer();
        const reason = "Identified as 'Eureka' but the season could not be detected from the disc label — select a season to continue.";
        const { onDone } = renderStep({
            detected_title: 'Eureka',
            content_type: 'tv',
            tmdb_id: 1854,
            volume_label: 'EUREKA_D3',
            identity_prompt_json: JSON.stringify({ kind: 'season', reason }),
        });
        expect(screen.getByRole('heading', { name: 'Which season of Eureka is this?' })).toBeInTheDocument();
        expect(screen.getByText(reason)).toBeInTheDocument();
        expect(screen.queryByLabelText('Search TMDB')).toBeNull();
        await waitFor(() => expect(screen.getByRole('option', { name: 'Season 1' })).toBeInTheDocument());
        fireEvent.change(screen.getByLabelText('Season'), { target: { value: '1' } });
        fireEvent.click(screen.getByRole('button', { name: 'This is Eureka, season 1' }));

        await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
        expect(posts).toEqual([
            { path: '/api/jobs/9/set-name', body: { name: 'Eureka', content_type: 'tv', season: 1 } },
        ]);
    });

    it('a season prompt can still be answered with a different show', () => {
        stubServer();
        renderStep({
            detected_title: 'Eureka',
            content_type: 'tv',
            identity_prompt_json: JSON.stringify({ kind: 'season', reason: 'select a season' }),
        });
        fireEvent.click(screen.getByRole('button', { name: "It's a different show" }));
        expect(screen.getByLabelText('Search TMDB')).toHaveValue('Eureka');
    });
});
