import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory } from '@tanstack/react-router';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppRouter } from '../router';
import { crumbs } from './paths';

const REFUSED =
    'This endpoint is only reachable from the host machine. To use it from another device (e.g. a Docker deployment), enable LAN access in Settings.';

const dir = (parent: string, name: string, mkv_count = 0) => ({ name, path: `${parent}/${name}`, type: 'dir', mkv_count });

const listings: Record<string, unknown> = {
    '': { cwd: null, parent: null, roots: ['/', '/home/engram'], entries: [] },
    '/media': {
        cwd: '/media',
        parent: '/',
        roots: [],
        entries: [
            dir('/media', 'Firefly'),
            dir('/media', 'A Very Long Folder Name That Has To Wrap On A Phone Screen', 2),
            { name: 'Serenity.iso', path: '/media/Serenity.iso', type: 'iso' },
        ],
    },
    '/media/Firefly': {
        cwd: '/media/Firefly',
        parent: '/media',
        roots: [],
        entries: [dir('/media/Firefly', 'Season 1', 8), { name: 'Pilot.mkv', path: '/media/Firefly/Pilot.mkv', type: 'mkv' }],
    },
    '/big': {
        cwd: '/big',
        parent: '/',
        roots: [],
        entries: Array.from({ length: 150 }, (_, i) => dir('/big', `Folder ${String(i).padStart(3, '0')}`)),
    },
};

const previews: Record<string, unknown> = {
    '/media/Firefly': {
        root: '/media/Firefly',
        units: [{ show_name: 'Firefly', season: 1, file_count: 8, total_bytes: 4_000_000_000 }],
        loose_files: ['/media/Firefly/Pilot.mkv'],
        disc_images: [],
        total_jobs: 1,
        total_files: 9,
        total_bytes: 4_500_000_000,
        truncated: false,
    },
    '/media/Serenity.iso': {
        root: '/media/Serenity.iso',
        units: [],
        loose_files: [],
        disc_images: [{ name: 'Serenity.iso', path: '/media/Serenity.iso', kind: 'iso', total_bytes: 40_000_000_000 }],
        total_jobs: 1,
        total_files: 0,
        total_bytes: 0,
        truncated: false,
    },
};

interface Server {
    savedPath: string | null;
    refuse: Set<string>;
    start: (body: { path: string; force_keys: string[] }) => unknown;
}

let server: Server;
const requests: { method: string; path: string; query: string; body: unknown }[] = [];

function json(data: unknown, status = 200) {
    return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubServer() {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const body = request.method === 'POST' ? await request.json() : null;
        requests.push({ method: request.method, path: url.pathname, query: url.searchParams.get('path') ?? '', body });
        if (server.refuse.has(url.pathname)) return json({ detail: REFUSED }, 403);
        switch (url.pathname) {
            case '/api/config':
                return json({ import_watch_path: server.savedPath, import_destination_mode: 'library' });
            case '/api/jobs':
                return json([{ id: 41, state: 'identifying', content_type: 'tv', detected_title: 'Firefly', detected_season: 1, volume_label: 'Firefly' }]);
            case '/api/import/browse': {
                const listing = listings[url.searchParams.get('path') ?? ''];
                return listing ? json(listing) : json({ detail: `Not a directory: ${url.searchParams.get('path')}` }, 400);
            }
            case '/api/import/preview':
                return json(previews[(body as { path: string }).path]);
            case '/api/import/start':
                return json(server.start(body as { path: string; force_keys: string[] }));
        }
        return json({}, 404);
    });
}

/** IntersectionObserver for jsdom: the test says when the end of the list comes into view. */
const observers: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
class FakeObserver {
    constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() {
        observers.push(this.callback);
    }
    disconnect() {
        const at = observers.indexOf(this.callback);
        if (at >= 0) observers.splice(at, 1);
    }
}

beforeEach(() => {
    server = { savedPath: '/media', refuse: new Set(), start: () => ({ job_ids: [41], blocked: [] }) };
    stubServer();
    vi.stubGlobal('IntersectionObserver', FakeObserver);
});

afterEach(() => {
    vi.unstubAllGlobals();
    requests.length = 0;
    observers.length = 0;
});

async function renderImport(url = '/v2/import') {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createAppRouter(queryClient, createMemoryHistory({ initialEntries: [url] }));
    render(
        <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
        </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Import', level: 1 });
    return { router, queryClient };
}

const contents = () => screen.findByRole('list', { name: 'Folder contents' });

describe('v2 Import', () => {
    it('opens at the last import folder and browses into folders and back', async () => {
        const { router } = await renderImport();
        const list = await contents();
        expect(within(list).getByText('A Very Long Folder Name That Has To Wrap On A Phone Screen')).toBeInTheDocument();
        expect(within(list).getByText('2 videos')).toBeInTheDocument();
        expect(within(list).getByText('ISO')).toBeInTheDocument();

        fireEvent.click(within(list).getByRole('button', { name: 'Firefly' }));
        expect(await screen.findByText('Season 1')).toBeInTheDocument();
        expect(router.state.location.search).toEqual({ path: '/media/Firefly' });
        const crumbsNav = screen.getByRole('navigation', { name: 'Folder path' });
        expect(within(crumbsNav).getByText('Firefly')).toHaveAttribute('aria-current', 'location');

        // A folder already opened shows at once from the copy.
        const browsesBefore = requests.filter((r) => r.path === '/api/import/browse').length;
        fireEvent.click(within(crumbsNav).getByRole('button', { name: 'media' }));
        await waitFor(() => expect(router.state.location.search).toEqual({ path: '/media' }));
        expect(await screen.findByText('Serenity.iso')).toBeInTheDocument();
        await waitFor(() => expect(requests.filter((r) => r.path === '/api/import/browse').length).toBe(browsesBefore + 1));

        fireEvent.click(within(crumbsNav).getByRole('button', { name: 'Drives' }));
        expect(await screen.findByRole('list', { name: 'Drives' })).toHaveTextContent('/home/engram');
    });

    it('keeps the folder on screen when another one cannot be opened, and says why', async () => {
        await renderImport();
        await contents();
        fireEvent.change(screen.getByLabelText('Folder on the server'), { target: { value: '/nope' } });
        fireEvent.click(screen.getByRole('button', { name: 'Open' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Not a directory: /nope');
        expect(screen.getByText('Serenity.iso')).toBeInTheDocument();
    });

    it('previews each selected unit: show, season, files, size, disc backups and warnings', async () => {
        await renderImport('/v2/import?path=%2Fmedia');
        const list = await contents();
        fireEvent.click(within(list).getByRole('checkbox', { name: 'Select Firefly' }));
        fireEvent.click(within(list).getByRole('checkbox', { name: /Serenity\.iso/ }));

        const picked = screen.getByRole('region', { name: 'To import' });
        const firefly = await waitFor(() => {
            const card = picked.querySelector<HTMLElement>('[data-selected-path="/media/Firefly"]')!;
            expect(card).toHaveTextContent('Engram reads this as Firefly');
            return card;
        });
        expect(firefly).toHaveTextContent('Season 1');
        expect(firefly).toHaveTextContent('8 files · 4.0 GB · 1 job');
        expect(firefly).toHaveTextContent('1 file beside the Season folders won’t be imported');
        const iso = picked.querySelector<HTMLElement>('[data-selected-path="/media/Serenity.iso"]')!;
        await waitFor(() => expect(iso).toHaveTextContent('Disc backups'));
        expect(iso).toHaveTextContent('ISO · 40 GB · 1 job');
        expect(picked.querySelector('[data-totals]')).toHaveTextContent('2 jobs · 8 files · 1 disc backup · 44 GB');
        expect(screen.getByRole('button', { name: 'Start import · 2 jobs' })).toBeEnabled();

        fireEvent.click(screen.getByRole('button', { name: 'Remove Serenity.iso from the import' }));
        expect(await screen.findByRole('button', { name: 'Start import · 1 job' })).toBeEnabled();
    });

    it('starts the import with the chosen destination and links to the new disc', async () => {
        await renderImport('/v2/import?path=%2Fmedia');
        fireEvent.click(within(await contents()).getByRole('checkbox', { name: 'Select Firefly' }));
        fireEvent.click(screen.getByRole('radio', { name: /Organize in place/ }));
        fireEvent.click(await screen.findByRole('button', { name: 'Start import · 1 job' }));

        const result = await screen.findByRole('region', { name: 'Import result' });
        expect(requests.filter((r) => r.path === '/api/import/start').map((r) => r.body)).toEqual([
            { path: '/media/Firefly', destination_mode: 'in_place', force_keys: [] },
        ]);
        expect(result).toHaveTextContent('Started 1 disc');
        await waitFor(() =>
            expect(within(result).getByRole('link', { name: 'Firefly · Season 1' })).toHaveAttribute('href', '/v2/#job-41'),
        );
    });

    it('says why a unit was not started, and imports it again only when asked', async () => {
        const blocked = [
            { unit_key: 'k-s2', show_name: 'Firefly', season: 2, display_path: '/media/Firefly/Season 2', reason: 'already_imported', job_ids: [3] },
            { unit_key: 'k-s3', show_name: 'Firefly', season: 3, display_path: '/media/Firefly/Season 3', reason: 'in_flight', job_ids: [7] },
        ];
        server.start = (body) =>
            body.force_keys.length ? { job_ids: [42], blocked: [blocked[1]] } : { job_ids: [41], blocked };
        await renderImport('/v2/import?path=%2Fmedia');
        fireEvent.click(within(await contents()).getByRole('checkbox', { name: 'Select Firefly' }));
        fireEvent.click(await screen.findByRole('button', { name: 'Start import · 1 job' }));

        const result = await screen.findByRole('region', { name: 'Import result' });
        expect(result).toHaveTextContent('Started 1 of 3');
        expect(result.querySelector('[data-blocked="already_imported"]')).toHaveTextContent(
            'Firefly · Season 2Not started: this was imported before./media/Firefly/Season 2',
        );
        expect(result.querySelector('[data-blocked="in_flight"]')).toHaveTextContent(
            'Not started: Engram is already working on this (Disc 7).',
        );

        fireEvent.click(within(result).getByRole('button', { name: 'Import it again anyway' }));
        await waitFor(() => expect(requests.filter((r) => r.path === '/api/import/start')).toHaveLength(2));
        expect(requests.filter((r) => r.path === '/api/import/start')[1].body).toEqual({
            path: '/media/Firefly', destination_mode: 'library', force_keys: ['k-s2'],
        });
        await waitFor(() => expect(result.querySelector('[data-blocked="already_imported"]')).toBeNull());
        expect(within(result).queryByRole('button', { name: /again anyway/ })).toBeNull();
    });

    it('shows the server’s refusal when import is only allowed from the Engram machine', async () => {
        server.refuse.add('/api/import/browse');
        await renderImport();
        expect(await screen.findByRole('alert')).toHaveTextContent(`Couldn’t open /media: ${REFUSED}`);
    });

    it('shows a refused start beside the selection instead of failing silently', async () => {
        await renderImport('/v2/import?path=%2Fmedia');
        fireEvent.click(within(await contents()).getByRole('checkbox', { name: 'Select Firefly' }));
        const startButton = await screen.findByRole('button', { name: 'Start import · 1 job' });
        server.refuse.add('/api/import/start');
        fireEvent.click(startButton);
        const result = await screen.findByRole('region', { name: 'Import result' });
        expect(result).toHaveTextContent('The import didn’t start');
        expect(within(result).getByRole('alert')).toHaveTextContent(`Couldn’t start: ${REFUSED}`);
    });

    it('draws long folders a page at a time as the list scrolls', async () => {
        await renderImport('/v2/import?path=%2Fbig');
        const list = await contents();
        expect(within(list).getAllByRole('button')).toHaveLength(60);
        expect(list).toHaveTextContent('90 more');
        act(() => observers.forEach((seen) => seen([{ isIntersecting: true }])));
        await waitFor(() => expect(within(list).getAllByRole('button')).toHaveLength(120));
        expect(screen.queryByRole('button', { name: /next|page/i })).toBeNull();
    });
});

describe('breadcrumbs', () => {
    it('splits Windows and POSIX paths with the full path of each part', () => {
        expect(crumbs('C:\\Media\\TV')).toEqual([
            { name: 'C:\\', path: 'C:\\' },
            { name: 'Media', path: 'C:\\Media' },
            { name: 'TV', path: 'C:\\Media\\TV' },
        ]);
        expect(crumbs('/mnt/media')).toEqual([
            { name: '/', path: '/' },
            { name: 'mnt', path: '/mnt' },
            { name: 'media', path: '/mnt/media' },
        ]);
    });
});
