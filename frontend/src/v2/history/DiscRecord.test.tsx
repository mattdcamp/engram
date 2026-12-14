import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscRecord } from './DiscRecord';

const HASH = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

function show(record: Record<string, unknown>) {
    vi.stubGlobal('fetch', async (request: Request) => {
        const url = new URL(request.url);
        const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
        if (url.pathname === '/api/jobs/7/detail') {
            return json({ id: 7, volume_label: 'FIREFLY_D1', drive_id: 'E:', content_type: 'tv', state: 'completed', ...record });
        }
        return json({});
    });
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <DiscRecord jobId={7} />
        </QueryClientProvider>,
    );
}

afterEach(() => vi.unstubAllGlobals());

describe('disc record on a History page', () => {
    it('shows how long it took, both folders, subtitles, and the content hash with its TheDiscDB match', async () => {
        const writeText = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
        show({
            created_at: '2026-12-01T10:00:00+00:00',
            completed_at: '2026-12-01T11:12:00+00:00',
            staging_path: '/staging/job_7',
            final_path: '/library/TV/Firefly (2002)/Season 01',
            subtitle_status: 'partial',
            subtitles_downloaded: 12,
            subtitles_total: 14,
            subtitles_failed: 2,
            content_hash: HASH,
            discdb_slug: 'firefly-2002',
            discdb_disc_slug: 'disc-1',
        });
        const record = await screen.findByRole('region', { name: 'Disc record' });
        expect(record).toHaveTextContent('Took1 h 12 min');
        expect(record).toHaveTextContent('Staging/staging/job_7');
        expect(record).toHaveTextContent('Library/library/TV/Firefly (2002)/Season 01');
        expect(screen.getByTestId('subtitles')).toHaveTextContent('Some downloaded · 12 of 14 · 2 failed');
        expect(screen.getByTestId('content-hash')).toHaveTextContent('a1b2c3d4e5f60718…');
        expect(screen.getByTestId('discdb')).toHaveTextContent('firefly-2002 / disc-1');

        fireEvent.click(screen.getByRole('button', { name: 'Copy hash' }));
        expect(await screen.findByText('Copied.')).toBeInTheDocument();
        expect(writeText).toHaveBeenCalledWith(HASH);
    });

    it('says when there is no hash or no TheDiscDB match, and leaves a failed disc’s staging folder to its own panel', async () => {
        show({ state: 'failed', staging_path: '/staging/job_7', content_hash: null });
        const record = await screen.findByRole('region', { name: 'Disc record' });
        expect(record).toHaveTextContent('Content hashNone (the scan may have stopped before it was worked out)');
        expect(record).not.toHaveTextContent('/staging/job_7');
        expect(screen.queryByTestId('discdb')).toBeNull();
        expect(screen.queryByTestId('subtitles')).toBeNull();
        expect(record).not.toHaveTextContent('Took');
    });

    it('marks a hash TheDiscDB does not know', async () => {
        show({ content_hash: HASH, discdb_slug: null });
        expect(await screen.findByTestId('discdb')).toHaveTextContent('Not found');
    });
});
