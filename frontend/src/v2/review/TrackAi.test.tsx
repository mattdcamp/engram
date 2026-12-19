import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job, ReviewPlan, ReviewTrack, Title } from '../api/queries';
import { applyLiveMessage } from '../live/applyLiveMessage';
import { createAppRouter } from '../router';
import { activityText, aiCode, aiSuggestionOf } from './aiFacts';

const track = (index: number, extra: Partial<ReviewTrack> = {}): ReviewTrack => ({
    title_id: 100 + index,
    title_index: index,
    duration_seconds: 2640,
    state: 'review',
    group: 'episodes',
    suggested_action: 'assign',
    reason: { code: 'unmatched', text: 'No match', evidence: {} },
    matched_episode: null,
    match_confidence: 0,
    video_resolution: '1080p',
    is_extra: false,
    sources: [],
    ...extra,
});

const plan = (tracks: ReviewTrack[]): ReviewPlan => ({
    job_id: 2,
    content_type: 'tv',
    job_state: 'review_needed',
    review_reason: null,
    extras_policy: 'keep',
    groups: [{ key: 'episodes', label: 'Episodes', title_ids: tracks.map((t) => t.title_id), collapsed: false, summary: '' }],
    tracks,
    blockers: [],
    identity_sources: [],
    primary_action: {
        code: 'choose', label: 'Choose 1 more', enabled: false, title_id: null,
        requires_confirmation: false, keeps_extras: 0, deletes_rips: 0,
    },
});

const roster = {
    available: true,
    season_number: 1,
    episodes: [1, 2, 3].map((n) => ({ episode_code: `S01E0${n}`, episode_number: n, name: `Episode ${n}`, assigned_title_ids: [], status: 'missing' })),
};

const suggestion = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({
        llm_suggestion: {
            episode: 3,
            confidence: 0.82,
            reasoning: 'The crew boards a derelict ship.',
            evidence: [
                { quote: 'Reavers have been here', episode: 3, verified: true },
                { quote: 'Something made up', episode: 2, verified: false },
            ],
            model: 'gemini-flash-lite',
            ...extra,
        },
    });

const requests: { method: string; path: string; body: unknown }[] = [];
const server = { job: {} as Job, plan: plan([]), titles: [] as Partial<Title>[], config: {} as Record<string, unknown> };

const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function stubServer({
    tracks = [track(1)],
    titles = [{ id: 101 }],
    config = { ai_episode_matching_enabled: true, ai_provider: 'gemini', ai_api_key: '***' },
    job = {},
}: { tracks?: ReviewTrack[]; titles?: Partial<Title>[]; config?: Record<string, unknown>; job?: Partial<Job> } = {}) {
    server.job = {
        id: 2, state: 'review_needed', content_type: 'tv', tmdb_name: 'Firefly', volume_label: 'FIREFLY', detected_season: 1,
        progress_percent: 0, current_speed: '', eta_seconds: 0, current_title: 0, total_titles: 1, error_message: null, ...job,
    } as Job;
    server.plan = plan(tracks);
    server.titles = titles;
    server.config = config;
    // The generated client sends a Request; the shared client a path and options.
    vi.stubGlobal('fetch', async (input: Request | string, init?: RequestInit) => {
        const request = typeof input === 'string' ? new Request(new URL(input, 'http://localhost'), init) : input;
        const url = new URL(request.url);
        const path = url.pathname;
        const body = request.method === 'POST' ? await request.json().catch(() => null) : null;
        requests.push({ method: request.method, path: path + url.search, body });
        if (/^\/api\/jobs\/2\/titles\/\d+\/llm-match$/.test(path) && request.method === 'POST') return json({ status: 'running' }, 202);
        if (/^\/api\/jobs\/2\/titles\/\d+\/llm-match$/.test(path)) return json({ running: true, status_code: null, result: null });
        if (path === '/api/jobs/2/titles/101/reassign') {
            const code = (body as { episode_code: string }).episode_code;
            server.plan = plan([track(1, { state: 'matched', suggested_action: 'keep', matched_episode: code, reason: { code: 'matched', text: 'Your pick', evidence: {} } })]);
            return json({ status: 'reassigned', title_id: 101 });
        }
        if (path.endsWith('/review/destinations')) return json({ destinations: [] });
        if (path === '/api/jobs') return json([server.job]);
        if (path.endsWith('/review-plan')) return json(server.plan);
        if (path.endsWith('/season-roster')) return json(roster);
        if (path.endsWith('/titles')) return json(server.titles);
        if (path.endsWith('/poster')) return json({ poster_url: null });
        if (path === '/api/config') return json(server.config);
        return json(server.job);
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
});

async function renderReview() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/review/2'] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { level: 1 });
    return queryClient;
}

const row = () => document.querySelector<HTMLElement>('[data-card="2"] [data-track="1"]')!;
const posts = () => requests.filter((r) => r.method === 'POST' && !r.path.endsWith('/review/destinations'));

describe('the AI on review tracks', () => {
    it('shows what a track is doing, live', async () => {
        stubServer({ titles: [{ id: 101, activity: { phase: 'transcribing', percent: 37, phase_elapsed_seconds: 102, source: 'ai_check' } }] });
        const queryClient = await renderReview();
        expect(await within(row()).findByText('Transcribing 37% · 1:42')).toBeInTheDocument();
        // The AI is already on it: it can't be asked again until it is done.
        expect(row().querySelector('[data-command="review.ask-ai.101"]')).toBeDisabled();

        applyLiveMessage(queryClient, {
            type: 'title_activity', job_id: 2, title_id: 101,
            activity: { phase: 'asking_ai', percent: null, phase_elapsed_seconds: 8, source: 'ai_check' },
        } as never);
        expect(await within(row()).findByText('Asking AI · 0:08')).toBeInTheDocument();
    });

    it('spins beside the step while the track is worked on, and stops when the server says it ended', async () => {
        stubServer({ titles: [{ id: 101, activity: { phase: 'extracting_audio', percent: null, phase_elapsed_seconds: 3, source: 'ai_check' } }] });
        const queryClient = await renderReview();
        const step = await within(row()).findByRole('status');
        expect(step).toHaveTextContent('Extracting audio · 0:03');
        expect(step).toHaveAttribute('data-activity', 'extracting_audio');
        expect(step.querySelector('[data-spinner]')).toHaveAttribute('aria-hidden', 'true');

        // Matching a track again shows its own steps the same way.
        applyLiveMessage(queryClient, {
            type: 'title_activity', job_id: 2, title_id: 101,
            activity: { phase: 'sampling', percent: 40, phase_elapsed_seconds: 12, source: 'matching' },
        } as never);
        expect(await within(row()).findByText('Transcribing samples 40% · 0:12')).toBeInTheDocument();
        expect(within(row()).getByRole('status')).toHaveAttribute('data-activity-source', 'matching');

        applyLiveMessage(queryClient, { type: 'title_activity', job_id: 2, title_id: 101, activity: null } as never);
        await waitFor(() => expect(within(row()).queryByRole('status')).toBeNull());
        expect(row().querySelector('[data-spinner]')).toBeNull();
    });

    describe('asked about every selected track at once', () => {
        const rowOf = (index: number) => document.querySelector<HTMLElement>(`[data-card="2"] [data-track="${index}"]`)!;
        const stepOf = (index: number) => rowOf(index).querySelector<HTMLElement>('[data-activity]');
        const batch = () => document.querySelector<HTMLElement>('[data-ai-batch]');
        const askAllButton = () => document.querySelector<HTMLElement>('[data-command="review.ask-ai"]');
        const live = (queryClient: QueryClient, titleId: number, activity: unknown) =>
            applyLiveMessage(queryClient, { type: 'title_activity', job_id: 2, title_id: titleId, activity } as never);
        const answer = (queryClient: QueryClient, titleId: number, result: unknown) =>
            applyLiveMessage(queryClient, { type: 'llm_match_result', job_id: 2, title_id: titleId, status_code: 200, result } as never);
        const check = (phase: string, percent: number | null = null) =>
            ({ phase, percent, phase_elapsed_seconds: 0, source: 'ai_check' }) as NonNullable<Title['activity']>;

        async function askAll() {
            stubServer({ tracks: [track(1), track(2), track(3)], titles: [{ id: 101 }, { id: 102 }, { id: 103 }] });
            const queryClient = await renderReview();
            fireEvent.click(await screen.findByRole('button', { name: 'Select all' }));
            fireEvent.click(await screen.findByRole('button', { name: 'Ask the AI' }));
            await waitFor(() => expect(posts()).toHaveLength(3));
            return queryClient;
        }

        it('sends one request per track and marks every row at once', async () => {
            await askAll();
            expect(posts().map((p) => p.path).sort()).toEqual([101, 102, 103].map((id) => `/api/jobs/2/titles/${id}/llm-match?background=true`));
            // Before the server has said anything, each row already shows it was asked.
            for (const index of [1, 2, 3]) {
                expect(stepOf(index)).toHaveTextContent('Starting');
                expect(rowOf(index).querySelector('[data-command^="review.ask-ai."]')).toBeDisabled();
            }
            expect(batch()).toHaveTextContent('AI check: 0 of 3 done');
            expect(askAllButton()).toBeDisabled();
        });

        it('shows Queued on the rows waiting their turn and the step on the one being worked on', async () => {
            const queryClient = await askAll();
            live(queryClient, 101, check('transcribing', 37));
            live(queryClient, 102, check('queued'));
            live(queryClient, 103, check('queued'));

            await waitFor(() => expect(stepOf(1)).toHaveTextContent('Transcribing 37%'));
            expect(stepOf(1)!.querySelector('[data-spinner]')).not.toBeNull();
            for (const index of [2, 3]) {
                expect(stepOf(index)).toHaveTextContent('Queued');
                expect(stepOf(index)).toHaveAttribute('data-activity', 'queued');
                // Waiting is not working: no spinner.
                expect(stepOf(index)!.querySelector('[data-spinner]')).toBeNull();
            }
            expect(batch()).toHaveTextContent('AI check: 0 of 3 done · 1 working · 2 queued');
            expect(batch()!.querySelector('[data-spinner]')).not.toBeNull();
        });

        it('clears each row when its own check ends, not when the whole run does', async () => {
            const queryClient = await askAll();
            live(queryClient, 101, check('asking_ai'));
            live(queryClient, 102, check('queued'));
            live(queryClient, 103, check('queued'));
            await waitFor(() => expect(stepOf(1)).toHaveTextContent('Asking AI'));

            // The first track gets its answer; the second takes its turn.
            server.titles = [{ id: 101, match_details: suggestion() }, { id: 102, activity: check('preparing') }, { id: 103, activity: check('queued') }];
            live(queryClient, 101, null);
            live(queryClient, 102, check('preparing'));
            answer(queryClient, 101, { suggestion: { episode: 3, confidence: 0.82 }, reason: null });

            await waitFor(() => expect(rowOf(1).querySelector('[data-ai-suggestion]')).not.toBeNull());
            expect(stepOf(1)).toBeNull();
            expect(rowOf(1).querySelector('[data-spinner]')).toBeNull();
            await waitFor(() => expect(stepOf(2)).toHaveTextContent('Preparing audio'));
            expect(stepOf(3)).toHaveTextContent('Queued');
            await waitFor(() => expect(batch()).toHaveTextContent('AI check: 1 of 3 done · 1 working · 1 queued'));

            // The second fails: its row says why and stops; the third still runs.
            server.titles = [{ id: 101, match_details: suggestion() }, { id: 102 }, { id: 103, activity: check('transcribing', 5) }];
            live(queryClient, 102, null);
            live(queryClient, 103, check('transcribing', 5));
            answer(queryClient, 102, { suggestion: null, reason: 'no_match' });
            await waitFor(() => expect(within(rowOf(2)).getByText('The AI found no confident match.')).toBeInTheDocument());
            expect(stepOf(2)).toBeNull();
            await waitFor(() => expect(stepOf(3)).toHaveTextContent('Transcribing 5%'));
            await waitFor(() => expect(batch()).toHaveTextContent('AI check: 2 of 3 done · 1 working'));

            server.titles = [{ id: 101, match_details: suggestion() }, { id: 102 }, { id: 103 }];
            live(queryClient, 103, null);
            answer(queryClient, 103, { suggestion: null, reason: 'no_match' });
            await waitFor(() => expect(batch()).toHaveTextContent('AI check done: 3 tracks.'));
            expect(batch()).toHaveAttribute('data-ai-batch', 'done');
            expect(batch()!.querySelector('[data-spinner]')).toBeNull();
            expect(stepOf(3)).toBeNull();
            await waitFor(() => expect(askAllButton()).toBeEnabled());
            expect(askAllButton()).toHaveTextContent('Ask the AI');
        });

        it('asks for the season once, not on every row', async () => {
            stubServer({ tracks: [track(1), track(2)], titles: [{ id: 101 }, { id: 102 }], job: { detected_season: null } });
            await renderReview();
            fireEvent.click(await screen.findByRole('button', { name: 'Select all' }));
            fireEvent.click(await screen.findByRole('button', { name: 'Ask the AI' }));
            expect(await screen.findByText('Choose the season first, then ask the AI.')).toBeInTheDocument();
            expect(posts()).toEqual([]);
            expect(batch()).toBeNull();
        });
    });

    it('asks the AI about one track and shows its answer when it arrives', async () => {
        stubServer();
        const queryClient = await renderReview();
        fireEvent.click(await within(row()).findByRole('button', { name: 'Try AI match' }));
        await waitFor(() => expect(posts()).toEqual([{ method: 'POST', path: '/api/jobs/2/titles/101/llm-match?background=true', body: null }]));

        server.titles = [{ id: 101, match_details: suggestion() }];
        await waitFor(() => {
            applyLiveMessage(queryClient, {
                type: 'llm_match_result', job_id: 2, title_id: 101, status_code: 200,
                result: { suggestion: { episode: 3, confidence: 0.82 }, reason: null },
            } as never);
            expect(row().querySelector('[data-ai-suggestion]')).not.toBeNull();
        });
        expect(within(row()).getByText('Suggests S01E03')).toBeInTheDocument();
        expect(await within(row()).findByRole('button', { name: 'Try AI again' })).toBeEnabled();
    });

    it('says why the AI made no suggestion', async () => {
        stubServer();
        const queryClient = await renderReview();
        fireEvent.click(await within(row()).findByRole('button', { name: 'Try AI match' }));
        await waitFor(() => expect(posts()).toHaveLength(1));
        await waitFor(() => {
            applyLiveMessage(queryClient, {
                type: 'llm_match_result', job_id: 2, title_id: 101, status_code: 200,
                result: { suggestion: null, reason: 'no_match' },
            } as never);
            expect(within(row()).getByText('The AI found no confident match.')).toBeInTheDocument();
        });
    });

    it('asks for the season first on a disc with none', async () => {
        stubServer({ job: { detected_season: null } });
        await renderReview();
        fireEvent.click(await within(row()).findByRole('button', { name: 'Try AI match' }));
        expect(await within(row()).findByText('Choose the season first, then try again.')).toBeInTheDocument();
        expect(posts()).toEqual([]);
    });

    it('shows the suggestion with its quotes, and accepts it in one tap', async () => {
        stubServer({ titles: [{ id: 101, match_details: suggestion() }] });
        await renderReview();
        const card = await waitFor(() => {
            const found = row().querySelector<HTMLElement>('[data-ai-suggestion]');
            expect(found).not.toBeNull();
            return found!;
        });
        expect(card).toHaveTextContent('Suggests S01E03 · 82%');
        expect(card).toHaveTextContent('The crew boards a derelict ship.');
        const quotes = within(card).getAllByRole('listitem');
        expect(quotes.map((q) => q.getAttribute('data-verified'))).toEqual(['true', 'false']);
        expect(quotes[0]).toHaveTextContent('“Reavers have been here” → E03');
        expect(card).not.toHaveTextContent('Check it yourself');

        fireEvent.click(within(card).getByRole('button', { name: 'Accept AI suggestion for Track #1' }));
        await waitFor(() =>
            expect(posts()).toEqual([
                { method: 'POST', path: '/api/jobs/2/titles/101/reassign', body: { episode_code: 'S01E03', source: 'ai_llm' } },
            ]),
        );
        // The track now has the AI's episode; nothing is added until the disc is approved.
        await waitFor(() => expect(within(row()).getByRole('combobox', { name: 'Track #1' })).toHaveValue('S01E03 · Episode 3'));
        expect(within(row()).getByText('In use')).toBeInTheDocument();
    });

    it('suggests both episodes for a double-length track, and accepts the pair in one tap', async () => {
        stubServer({
            titles: [
                {
                    id: 101,
                    match_details: suggestion({
                        episode: 1,
                        through_episode: 2,
                        evidence: [
                            { quote: 'Left behind by the motorcade', episode: 1, verified: false },
                            { quote: 'Staff the president', episode: 2, verified: true },
                        ],
                    }),
                },
            ],
        });
        await renderReview();
        const card = await waitFor(() => {
            const found = row().querySelector<HTMLElement>('[data-ai-suggestion]');
            expect(found).not.toBeNull();
            return found!;
        });
        expect(card).toHaveTextContent('Suggests S01E01-E02 · 82%');
        expect(card.querySelector('[data-ai-run]')).toHaveTextContent('One track holding 2 episodes in a row.');
        // A quote found for either episode of the pair backs the pick.
        expect(card).not.toHaveTextContent('Check it yourself');

        fireEvent.click(within(card).getByRole('button', { name: 'Accept AI suggestion for Track #1' }));
        await waitFor(() =>
            expect(posts()).toEqual([
                { method: 'POST', path: '/api/jobs/2/titles/101/reassign', body: { episode_code: 'S01E01-E02', source: 'ai_llm' } },
            ]),
        );
        await waitFor(() => expect(within(row()).getByText('In use')).toBeInTheDocument());
    });

    it('warns when none of the quotes for its pick are in the dialogue', async () => {
        stubServer({
            titles: [{ id: 101, match_details: suggestion({ evidence: [{ quote: 'Not said', episode: 3, verified: false }] }) }],
        });
        await renderReview();
        expect(await within(row()).findByText(/None of the AI's quotes for this episode are in the dialogue/)).toBeInTheDocument();
    });

    it('is not offered when AI episode matching is off, or no provider is set up', async () => {
        stubServer({ config: { ai_episode_matching_enabled: false, ai_provider: 'gemini', ai_api_key: '***' } });
        await renderReview();
        await within(row()).findByRole('combobox', { name: 'Track #1' });
        expect(within(row()).queryByRole('button', { name: /Try AI/ })).toBeNull();
    });

    it('needs no key for a local provider', async () => {
        stubServer({ config: { ai_episode_matching_enabled: true, ai_provider: 'ollama', ai_api_key: '' } });
        await renderReview();
        expect(await within(row()).findByRole('button', { name: 'Try AI match' })).toBeEnabled();
    });
});

describe('AI facts', () => {
    it('words each phase with its clock', () => {
        expect(activityText({ phase: 'transcribing', percent: 37, phase_elapsed_seconds: 0, source: 'ai_check' }, 102)).toBe('Transcribing 37% · 1:42');
        expect(activityText({ phase: 'transcribing', percent: null, phase_elapsed_seconds: 0, source: 'matching' }, 5)).toBe('Transcribing · 0:05');
        expect(activityText({ phase: 'preparing', percent: null, phase_elapsed_seconds: 0, source: 'ai_check' }, 61)).toBe('Preparing audio · 1:01');
    });

    it('reads the saved suggestion, and nothing from bad data', () => {
        expect(aiSuggestionOf({ match_details: suggestion() })?.episode).toBe(3);
        expect(aiSuggestionOf({ match_details: suggestion() })?.through).toBeNull();
        expect(aiSuggestionOf({ match_details: suggestion({ episode: 1, through_episode: 2 }) })?.through).toBe(2);
        // A run that ends before it starts, or is longer than any track holds, is read as one episode.
        expect(aiSuggestionOf({ match_details: suggestion({ through_episode: 2 }) })?.through).toBeNull();
        expect(aiSuggestionOf({ match_details: suggestion({ through_episode: 40 }) })?.through).toBeNull();
        expect(aiCode(4, { episode: 1, through: 2 })).toBe('S04E01-E02');
        expect(aiCode(4, { episode: 3, through: null })).toBe('S04E03');
        expect(aiCode(null, { episode: 3, through: null })).toBeNull();
        expect(aiSuggestionOf({ match_details: '{"llm_suggestion":{"episode":"3"}}' })).toBeNull();
        expect(aiSuggestionOf({ match_details: 'not json' })).toBeNull();
        expect(aiSuggestionOf({ match_details: null })).toBeNull();
    });
});
