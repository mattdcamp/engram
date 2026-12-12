/**
 * Test helpers for the dashboard: a fake server behind `fetch` that records
 * every request, and Home rendered through the real router from a seeded
 * cache (as the local copy would seed it).
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { render, screen } from '@testing-library/react';
import { vi } from 'vitest';
import {
    armedDrivesKey,
    discSummariesKey,
    drivesKey,
    parkedDiscsKey,
    recoveryQuery,
    storageKey,
    type DiscSummary,
    type LiveTitle,
    type StorageVolume,
} from '../api/dashboard';
import { jobsKey, titlesKey, type Job } from '../api/queries';
import { createAppRouter } from '../router';

export interface FakeRoute {
    method?: string;
    path: string | RegExp;
    status?: number;
    /** The answer, or a function of the request's URL. */
    body: unknown;
}

export const requests: { method: string; path: string; body: unknown }[] = [];

/** What the fake server answers for the jobs list and each disc's tracks: the seed, unless a test changes it. */
export const served: { jobs: Job[]; titles: Record<number, LiveTitle[]> } = { jobs: [], titles: {} };

const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

/** Answer requests from `routes`; anything else gets an empty answer of the right shape. */
export function stubServer(routes: FakeRoute[] = []) {
    requests.length = 0;
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const text = request.method === 'GET' ? '' : await request.text();
        requests.push({ method: request.method, path: url.pathname + url.search, body: text ? JSON.parse(text) : null });
        const route = routes.find(
            (r) => (r.method ?? 'GET') === request.method && (typeof r.path === 'string' ? r.path === url.pathname : r.path.test(url.pathname)),
        );
        if (route) return json(typeof route.body === 'function' ? (route.body as (u: URL) => unknown)(url) : route.body, route.status);
        if (url.pathname === '/api/jobs') return json(served.jobs);
        const titles = url.pathname.match(/^\/api\/jobs\/(\d+)\/titles$/);
        if (titles) return json(served.titles[Number(titles[1])] ?? []);
        if (url.pathname === '/api/jobs/history') return json([]);
        if (url.pathname === '/api/dashboard/discs' || url.pathname === '/api/drives') return json([]);
        return json({});
    });
}

export const job = (extra: Partial<Job>): Job =>
    ({
        id: 1,
        state: 'ripping',
        content_type: 'movie',
        volume_label: 'DISC',
        drive_id: 'E:',
        total_titles: 1,
        progress_percent: 0,
        current_speed: '',
        eta_seconds: 0,
        current_title: 0,
        error_message: null,
        ...extra,
    }) as Job;

export const title = (extra: Partial<LiveTitle>): LiveTitle =>
    ({
        id: 10,
        job_id: 1,
        title_index: 0,
        duration_seconds: 2700,
        file_size_bytes: 5e9,
        chapter_count: 8,
        is_selected: true,
        output_filename: null,
        matched_episode: null,
        match_confidence: 0,
        state: 'pending',
        ...extra,
    }) as LiveTitle;

export interface Seed {
    jobs: Job[];
    titles?: Record<number, LiveTitle[]>;
    summaries?: DiscSummary[];
    storage?: StorageVolume[];
    drives?: string[];
    armed?: Record<string, unknown>;
    parked?: { drive_id: string; volume_label: string }[];
    recovery?: Record<number, { can_retry: boolean; reason: string | null }>;
}

export async function renderHome(seed: Seed) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    served.jobs = seed.jobs;
    served.titles = seed.titles ?? {};
    queryClient.setQueryData(jobsKey(), seed.jobs);
    for (const [id, list] of Object.entries(seed.titles ?? {})) queryClient.setQueryData(titlesKey(Number(id)), list);
    queryClient.setQueryData(discSummariesKey(), seed.summaries ?? []);
    queryClient.setQueryData(storageKey(), { volumes: seed.storage ?? [] });
    queryClient.setQueryData(drivesKey(), (seed.drives ?? []).map((drive_id) => ({ drive_id, status: 'ready' })));
    queryClient.setQueryData(armedDrivesKey(), { armed: seed.armed ?? {} });
    queryClient.setQueryData(parkedDiscsKey(), { discs: seed.parked ?? [] });
    for (const [id, recovery] of Object.entries(seed.recovery ?? {})) {
        queryClient.setQueryData(recoveryQuery(Number(id)).queryKey, { job_id: Number(id), ...recovery });
    }
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: ['/v2'] }));
    const view = render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('link', { name: /Engram/ });
    return { ...view, queryClient };
}

/** The card for a disc, by its name. */
export const card = (name: string | RegExp) => screen.findByRole('listitem', { name });
