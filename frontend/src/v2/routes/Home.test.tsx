import '@testing-library/jest-dom';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { card, job, renderHome, requests, stubServer } from '../dashboard/testing';

/** IntersectionObserver for jsdom: tests say when the sentinel scrolls into view. */
const observers: { callback: IntersectionObserverCallback; target: Element | null }[] = [];
/** Once scrolled to, the sentinel stays in view (like a short list), so a new observer reports it at once, as a real one does. */
let sentinelInView = false;
const report = (callback: IntersectionObserverCallback, target: Element) =>
    callback([{ isIntersecting: true, target } as IntersectionObserverEntry], {} as IntersectionObserver);
class FakeObserver {
    private entry: { callback: IntersectionObserverCallback; target: Element | null };
    constructor(callback: IntersectionObserverCallback) {
        this.entry = { callback, target: null };
        observers.push(this.entry);
    }
    observe(target: Element) {
        this.entry.target = target;
        if (sentinelInView) queueMicrotask(() => observers.includes(this.entry) && report(this.entry.callback, target));
    }
    disconnect() {
        observers.splice(observers.indexOf(this.entry), 1);
    }
    unobserve() {}
    takeRecords() {
        return [];
    }
}
const scrollToSentinel = () =>
    act(() => {
        sentinelInView = true;
        for (const { callback, target } of [...observers]) if (target) report(callback, target);
    });

beforeEach(() => {
    document.title = 'Engram v2';
    vi.stubGlobal('IntersectionObserver', FakeObserver);
});
afterEach(() => {
    vi.unstubAllGlobals();
    observers.length = 0;
    sentinelInView = false;
});

describe('v2 Home', () => {
    it('groups discs: the ones that need you first, then working, then finished', async () => {
        stubServer();
        await renderHome({
            jobs: [
                job({ id: 1, state: 'completed', volume_label: 'OLD' }),
                job({ id: 2, state: 'ripping', volume_label: 'NOW', progress_percent: 52.4 }),
                job({ id: 3, state: 'review_needed', volume_label: 'YOU' }),
                job({ id: 4, state: 'ripping', volume_label: 'NAMELESS', identity_prompt_json: '{"kind":"name","reason":""}' }),
            ],
        });
        const needYou = await screen.findByRole('region', { name: 'Needs you' });
        expect(needYou).toHaveTextContent('2 discs need you');
        expect(needYou).toHaveTextContent('YOU');
        expect(needYou).toHaveTextContent('NAMELESS');
        expect(screen.getByRole('region', { name: 'Working' })).toHaveTextContent('Ripping · 52%');
        expect(screen.getByRole('region', { name: 'Finished' })).toHaveTextContent('OLD');
    });

    it('puts the number of discs waiting on you in the tab title', async () => {
        stubServer();
        const { unmount } = await renderHome({
            jobs: [
                job({ id: 1, state: 'review_needed' }),
                job({ id: 2, state: 'review_needed' }),
                job({ id: 3, state: 'review_needed' }),
                job({ id: 4, state: 'ripping' }),
            ],
        });
        await waitFor(() => expect(document.title).toBe('(3) Engram'));
        unmount();
        expect(document.title).toBe('Engram v2');
    });

    it('leaves the tab title alone when nothing waits on you', async () => {
        stubServer();
        await renderHome({ jobs: [job({ id: 4, state: 'ripping' })] });
        await screen.findByRole('region', { name: 'Working' });
        expect(document.title).toBe('Engram v2');
    });

    it('says so when there are no discs', async () => {
        stubServer();
        await renderHome({ jobs: [] });
        expect(await screen.findByText('No discs right now.')).toBeInTheDocument();
    });

    it('shows free space per disk', async () => {
        stubServer();
        await renderHome({
            jobs: [],
            storage: [
                { role: 'staging', configured: true, free_bytes: 120e9, total_bytes: 500e9 },
                { role: 'movies', configured: true, free_bytes: 2.1e12, total_bytes: 8e12 },
                { role: 'tv', configured: true, free_bytes: 2.1e12, total_bytes: 8e12, same_volume_as: 'movies' },
            ],
        });
        const space = await screen.findByRole('region', { name: 'Free space' });
        expect(space).toHaveTextContent('Staging: 120.0 GB free');
        expect(space).toHaveTextContent('Movies + TV: 2.1 TB free');
    });

    it('clears finished discs and says where they went', async () => {
        stubServer([{ method: 'DELETE', path: '/api/jobs/completed', body: { status: 'cleared', cleared_count: 2 } }]);
        await renderHome({ jobs: [job({ id: 1, state: 'completed' }), job({ id: 2, state: 'failed' })] });
        const finished = await screen.findByRole('region', { name: 'Finished' });
        fireEvent.click(within(finished).getByRole('button', { name: 'Clear finished discs' }));
        expect(await within(finished).findByText('Cleared 2 finished discs from this list. They stay in History.')).toHaveAttribute('role', 'status');
        expect(requests).toContainEqual(expect.objectContaining({ method: 'DELETE', path: '/api/jobs/completed' }));
    });

    it('loads older finished discs as you scroll, with no page controls', async () => {
        const recent = Array.from({ length: 10 }, (_, i) => job({ id: 100 - i, state: 'completed', volume_label: `RECENT_${i}` }));
        const older = (page: number) =>
            Array.from({ length: 20 }, (_, i) => ({
                id: 80 - (page - 1) * 20 - i,
                volume_label: `OLDER_${page}_${i}`,
                content_type: 'movie',
                state: 'completed',
                cleared_at: i === 0 ? '2026-12-01T00:00:00' : null,
            }));
        stubServer([{ path: '/api/jobs/history', body: (url: URL) => (url.searchParams.get('page') === '1' ? older(1) : []) }]);
        await renderHome({ jobs: recent });
        const finished = await screen.findByRole('region', { name: 'Finished' });
        expect(within(finished).getAllByRole('listitem')).toHaveLength(10);
        expect(requests.some((r) => r.path.startsWith('/api/jobs/history'))).toBe(false);

        scrollToSentinel();
        // A batch at a time until the list is all drawn and the server has no more.
        await waitFor(() => expect(within(finished).getAllByRole('listitem')).toHaveLength(29));
        expect(finished).toHaveTextContent('OLDER_1_19');
        // Cleared discs stay off the dashboard.
        expect(finished).not.toHaveTextContent('OLDER_1_0');
        const pages = () => requests.filter((r) => r.path.startsWith('/api/jobs/history') && !r.path.includes('date_from')).map((r) => new URL(r.path, 'http://x').searchParams.get('page'));
        await waitFor(() => expect(finished.querySelector('[data-sentinel]')).toBeNull());
        expect(pages()).toEqual(['1', '2']);
        expect(screen.queryByRole('button', { name: /load more|show more|next page|previous page|^page/i })).toBeNull();
    });
});

describe('drives', () => {
    it('says "Done: swap the disc" when a drive has finished reading its disc', async () => {
        stubServer();
        await renderHome({
            jobs: [job({ id: 5, state: 'matching', tmdb_name: 'Heat', drive_id: 'E:' }), job({ id: 6, state: 'ripping', tmdb_name: 'Alien', drive_id: 'F:' })],
            drives: ['E:', 'F:', 'G:'],
        });
        const drives = await screen.findByRole('region', { name: 'Drives' });
        const e = drives.querySelector('[data-drive="E:"]')!;
        expect(e).toHaveTextContent('Done: swap the disc');
        expect(e).toHaveTextContent('Drive E: has finished reading Heat.');
        expect(drives.querySelector('[data-drive="F:"]')).toHaveTextContent('Reading Alien');
        expect(drives.querySelector('[data-drive="G:"]')).toHaveTextContent('Empty, ready for a disc');
    });

    it('shows an armed drive, and disarms it', async () => {
        stubServer([{ method: 'POST', path: '/api/manual/disarm', body: { status: 'disarmed', drive_id: 'E:' } }]);
        await renderHome({
            jobs: [],
            drives: ['E:'],
            armed: { 'E:': { title: 'Firefly', content_type: 'tv', season: 1, tmdb_id: null, disc_number: 2 } },
        });
        const drives = await screen.findByRole('region', { name: 'Drives' });
        expect(drives).toHaveTextContent('Armed: the next disc rips as Firefly · season 1 · disc 2');
        fireEvent.click(within(drives).getByRole('button', { name: 'Disarm drive E:' }));
        await waitFor(() => expect(within(drives).getByRole('status')).toHaveTextContent('Drive E: is no longer armed.'));
        expect(requests).toContainEqual({ method: 'POST', path: '/api/manual/disarm', body: { drive_id: 'E:' } });
    });

    it('arms a drive for the next disc', async () => {
        stubServer([{ method: 'POST', path: '/api/manual/arm', body: { status: 'armed', drive_id: 'E:' } }]);
        await renderHome({ jobs: [], drives: ['E:'] });
        const drives = await screen.findByRole('region', { name: 'Drives' });
        fireEvent.click(within(drives).getByRole('button', { name: 'Arm drive E: for the next disc' }));
        const dialog = await screen.findByRole('dialog', { name: 'Arm drive E:' });
        fireEvent.change(within(dialog).getByLabelText('Title'), { target: { value: 'Firefly' } });
        fireEvent.change(within(dialog).getByLabelText('Season'), { target: { value: '2' } });
        fireEvent.click(within(dialog).getByRole('button', { name: 'Arm drive' }));
        await waitFor(() => expect(within(drives).getByRole('status')).toHaveTextContent('Drive E: is armed.'));
        expect(requests).toContainEqual({
            method: 'POST',
            path: '/api/manual/arm',
            body: { drive_id: 'E:', title: 'Firefly', content_type: 'tv', season: 2, disc_number: null, tmdb_id: null },
        });
    });

    it('says when a disc is parked until setup is finished', async () => {
        stubServer();
        await renderHome({ jobs: [], parked: [{ drive_id: 'E:', volume_label: 'ALIEN' }] });
        expect(await screen.findByRole('region', { name: 'Drives' })).toHaveTextContent('Disc found in drive E: (ALIEN). Finish setup');
    });
});

describe('a card stays put', () => {
    it('keeps showing the last copy while a refetch is on its way', async () => {
        stubServer();
        const { queryClient } = await renderHome({ jobs: [job({ id: 2, state: 'ripping', tmdb_name: 'Alien', progress_percent: 40 })] });
        const item = await card('Alien');
        void queryClient.invalidateQueries();
        expect(item).toHaveTextContent('Ripping · 40%');
        expect(within(item).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');
    });
});

describe('since last time', () => {
    const seen = '2026-12-11T23:00:00.000Z';
    const history = [
        { id: 31, outcome: 'filed', content_type: 'movie', tmdb_name: 'Alien', completed_at: '2026-12-12T02:10:00+00:00' },
        { id: 30, outcome: 'failed', content_type: 'tv', tmdb_name: 'Firefly', detected_season: 1, completed_at: '2026-12-12T01:00:00+00:00' },
        { id: 29, outcome: 'filed', content_type: 'movie', tmdb_name: 'Heat', completed_at: '2026-12-11T23:30:00+00:00' },
        // Finished the same day, but before the page was last looked at.
        { id: 28, outcome: 'filed', content_type: 'movie', tmdb_name: 'Ronin', completed_at: '2026-12-11T09:00:00+00:00' },
    ];
    const routes = (preferences: Record<string, unknown>) => [
        { path: '/api/preferences', body: preferences },
        { path: '/api/preferences', method: 'PUT', body: {} },
        { path: '/api/jobs/history', body: (url: URL) => (url.searchParams.get('date_from') === '2026-12-11' ? history : []) },
    ];

    it('lists the discs that finished since, one per row, and stays until dismissed', async () => {
        stubServer(routes({ 'dashboard.seen_at': seen }));
        await renderHome({ jobs: [] });
        const summary = await screen.findByRole('region', { name: 'Since last time' });
        expect(within(summary).getByRole('heading')).toHaveTextContent(/^Since last time$/);
        // One row per disc, newest first, each with what became of it and nothing else in words.
        const rows = within(summary).getAllByRole('listitem');
        expect(rows.map((row) => within(row).getByRole('link').textContent)).toEqual(['Alien', 'Firefly S1', 'Heat']);
        expect(rows[0]).toHaveTextContent('In library');
        expect(rows[1]).toHaveTextContent('Failed');
        expect(summary).not.toHaveTextContent('Ronin');
        expect(summary).not.toHaveTextContent('finished');
        expect(within(summary).getByRole('link', { name: 'Alien' })).toHaveAttribute('href', '/v2/history/31');

        fireEvent.click(within(summary).getByRole('button', { name: 'Dismiss' }));
        await waitFor(() => expect(screen.queryByRole('region', { name: 'Since last time' })).toBeNull());
        const saved = requests.find((r) => r.method === 'PUT' && r.path === '/api/preferences');
        const at = (saved?.body as Record<string, string>)['dashboard.seen_at'];
        expect(Date.parse(at)).toBeGreaterThan(Date.parse(seen));
    });

    it('starts counting from the first visit, showing nothing yet', async () => {
        stubServer(routes({}));
        await renderHome({ jobs: [] });
        await waitFor(() => expect(requests.some((r) => r.method === 'PUT' && r.path === '/api/preferences')).toBe(true));
        expect(screen.queryByRole('region', { name: 'Since last time' })).toBeNull();
    });
});
