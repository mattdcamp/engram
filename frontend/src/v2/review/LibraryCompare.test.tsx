import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { KBarProvider } from 'kbar';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Comparison, Destination, Job, MediaFacts, ReviewPlan, ReviewTrack } from '../api/queries';
import { compareRows, verdictDetail, verdictText } from './compare';
import { LibraryCompare } from './LibraryCompare';
import { ReviewPanel } from './ReviewPanel';

const facts = (extra: Partial<MediaFacts> = {}): MediaFacts => ({
    size_bytes: 4_000_000_000,
    modified_at: '2024-03-01T10:00:00+00:00',
    duration_seconds: 2600,
    video_codec: 'h264',
    width: 1920,
    height: 1080,
    resolution: '1080p',
    hdr: null,
    audio_codec: 'ac3',
    audio_channels: 6,
    audio_tracks: 2,
    subtitle_tracks: 3,
    probed: true,
    ...extra,
});

const better: Comparison = {
    library: facts({ width: 1280, height: 720, resolution: '720p', size_bytes: 2_000_000_000 }),
    rip: facts(),
    verdict: 'better',
    basis: 'resolution',
    differences: ['resolution', 'size'],
    complete: true,
};

describe('verdictText', () => {
    it.each<[Partial<Comparison>, string]>([
        [{ verdict: 'better', basis: 'resolution' }, 'This rip is higher resolution'],
        [{ verdict: 'worse', basis: 'resolution' }, 'This rip is lower resolution'],
        [{ verdict: 'better', basis: 'hdr' }, 'This rip has HDR'],
        [{ verdict: 'worse', basis: 'hdr' }, 'The library copy has HDR'],
        [{ verdict: 'better', basis: 'size' }, 'Same resolution, this rip is bigger'],
        [{ verdict: 'worse', basis: 'size' }, 'Same resolution, this rip is smaller'],
        [{ verdict: 'same', basis: 'equal' }, 'Same quality'],
        [{ verdict: 'different', basis: 'duration' }, 'Different length: probably a different cut'],
        [{ verdict: null, basis: null, complete: false }, 'Reading the library copy…'],
        [{ verdict: null, basis: null, library: facts({ probed: false }) }, "Can't compare: the library copy couldn't be read"],
    ])('%o says "%s"', (over, text) => {
        expect(verdictText({ ...better, ...over })).toBe(text);
    });

    it('names the fact behind the verdict, library first', () => {
        expect(verdictDetail(better)).toBe('720p → 1080p');
        expect(verdictDetail({ ...better, verdict: 'different', basis: 'duration', rip: facts({ duration_seconds: 2900 }) })).toBe(
            '43:20 → 48:20',
        );
        expect(verdictDetail({ ...better, verdict: 'same', basis: 'equal' })).toBeNull();
    });
});

describe('compareRows', () => {
    it('marks the rows that differ and spells the facts out', () => {
        const rows = compareRows(better);
        const byLabel = Object.fromEntries(rows.map((r) => [r.label, r]));
        expect(byLabel.Resolution).toEqual({ label: 'Resolution', library: '1280×720 · 720p', rip: '1920×1080 · 1080p', differs: true });
        expect(byLabel.Size.differs).toBe(true);
        expect(byLabel.Video).toMatchObject({ library: 'H.264', differs: false });
        expect(byLabel.Audio.library).toBe('AC-3 5.1 · 2 tracks');
        expect(byLabel.HDR.library).toBe('SDR');
        expect(byLabel.Modified.differs).toBe(false);
    });

    it('leaves out rows nothing is known about', () => {
        const bare = { size_bytes: 10, modified_at: null, probed: false } as MediaFacts;
        const nulls = Object.fromEntries(Object.keys(facts()).map((k) => [k, null])) as unknown as MediaFacts;
        const rows = compareRows({ ...better, library: { ...nulls, ...bare }, rip: { ...nulls, ...bare } });
        expect(rows.map((r) => r.label)).toEqual(['Size']);
    });
});

describe('LibraryCompare', () => {
    it('is one line until tapped, then two columns with the differences marked', async () => {
        const user = userEvent.setup();
        render(<LibraryCompare comparison={better} label="Track #0" />);
        const toggle = screen.getByRole('button', { name: /This rip is higher resolution/ });
        expect(toggle).toHaveAttribute('aria-expanded', 'false');
        expect(toggle).toHaveTextContent('720p → 1080p');
        expect(screen.queryByRole('table')).toBeNull();

        await user.click(toggle);
        const table = screen.getByRole('table', { name: 'Track #0: in library and this rip' });
        expect(within(table).getByRole('columnheader', { name: 'In library' })).toBeInTheDocument();
        expect(within(table).getByRole('columnheader', { name: 'This rip' })).toBeInTheDocument();
        const marked = table.querySelectorAll('[data-differs]');
        expect([...marked].map((r) => r.querySelector('th')?.textContent?.replace('●', ''))).toEqual(['Resolution', 'Size']);

        await user.click(toggle);
        expect(screen.queryByRole('table')).toBeNull();
    });
});

// --- On the review card --------------------------------------------------------------

const track = (id: number, index: number, episode: string): ReviewTrack => ({
    title_id: id,
    title_index: index,
    duration_seconds: 2600,
    state: 'review',
    group: 'episodes',
    suggested_action: 'keep',
    reason: { code: 'matched', text: `Matched ${episode}`, evidence: {} },
    matched_episode: episode,
    match_confidence: 0.9,
    video_resolution: '1080p',
    is_extra: false,
    sources: [],
});

const plan: ReviewPlan = {
    job_id: 5,
    content_type: 'tv',
    job_state: 'review_needed',
    review_reason: null,
    extras_policy: 'keep',
    groups: [{ key: 'episodes', label: 'Episodes', title_ids: [1, 2], collapsed: false, summary: '' }],
    tracks: [track(1, 0, 'S01E01'), track(2, 1, 'S01E02')],
    blockers: [],
    primary_action: {
        code: 'file_episodes',
        label: 'Add 2 episodes to the library',
        enabled: true,
        title_id: null,
        requires_confirmation: false,
        keeps_extras: 0,
        deletes_rips: 0,
    },
    identity_sources: [],
};

const destinations: Destination[] = [
    {
        title_id: 1,
        path: '/tv/Firefly/Season 01/Firefly - S01E01.mkv',
        relative_path: 'Firefly/Season 01/Firefly - S01E01.mkv',
        is_folder: false,
        exists: true,
        problem: null,
        comparison: better,
    },
    {
        title_id: 2,
        path: '/tv/Firefly/Season 01/Firefly - S01E02.mkv',
        relative_path: 'Firefly/Season 01/Firefly - S01E02.mkv',
        is_folder: false,
        exists: false,
        problem: null,
        comparison: null,
    },
];

const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
const posts: { path: string; body: unknown }[] = [];

function renderPanel() {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        if (request.method === 'POST') {
            const body = await request.json();
            posts.push({ path: url.pathname, body });
            if (url.pathname.endsWith('/review/destinations')) return json({ destinations });
            return json({ status: 'ok' });
        }
        if (url.pathname === '/api/jobs/5/review-plan') return json(plan);
        if (url.pathname === '/api/jobs/5') return json({ id: 5, state: 'review_needed' });
        return json({});
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const job = { id: 5, state: 'review_needed', content_type: 'tv', volume_label: 'FIREFLY_D1', detected_season: 1 } as Job;
    render(
        <QueryClientProvider client={queryClient}>
            <KBarProvider>
                <ReviewPanel job={job} onDone={() => {}} />
            </KBarProvider>
        </QueryClientProvider>,
    );
}

afterEach(() => {
    vi.unstubAllGlobals();
    posts.length = 0;
});

describe('Compare before replace on the review card', () => {
    it('shows the comparison only for the track already in the library, and keeps Skip as the answer', async () => {
        const user = userEvent.setup();
        renderPanel();
        const verdict = await screen.findByRole('button', { name: /This rip is higher resolution/ });
        const first = verdict.closest('li') as HTMLElement;
        const second = document.querySelector('li[data-track="1"]') as HTMLElement;
        expect(first).toHaveAttribute('data-track', '0');
        expect(within(second).queryByRole('button', { name: /In library/ })).toBeNull();
        expect(second.querySelector('[data-compare]')).toBeNull();

        // A better rip does not pick Replace: Skip stays chosen.
        expect(within(first).getByRole('button', { name: 'Skip (chosen)' })).toBeInTheDocument();
        expect(within(first).getByRole('button', { name: 'Replace' })).toBeInTheDocument();
        await user.click(verdict);
        expect(within(first).getByRole('table')).toBeInTheDocument();
        expect(within(first).getByRole('button', { name: 'Skip (chosen)' })).toBeInTheDocument();

        // Nothing was sent but the destination preview; the button commits the skip.
        expect(posts.every((p) => p.path.endsWith('/review/destinations'))).toBe(true);
        const primary = await screen.findByRole('button', { name: /skip 1 already there/ });
        await waitFor(() => expect(primary).toBeEnabled());
        await user.click(primary);
        await waitFor(() => expect(posts.some((p) => p.path.endsWith('/review/batch'))).toBe(true));
        const batch = posts.find((p) => p.path.endsWith('/review/batch'))?.body as { decisions: { title_id: number; conflict_resolution?: string }[] };
        expect(batch.decisions.find((d) => d.title_id === 1)?.conflict_resolution).toBe('skip');
    });
});
