import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ripStatsKey, type RipStats } from '../api/stats';
import { RipGraph, RipGraphView } from './RipGraph';
import { mbps, niceScale, seriesOf } from './ripGraphData';

const none = { average: null, peak: null };

function stats(extra: Partial<RipStats> = {}): RipStats {
    return {
        job_id: 7,
        live: false,
        interval_s: 2,
        elapsed_s: [2, 4, 6, 8],
        rip_bps: [20e6, 30e6, 40e6, 30e6],
        read_bps: [21e6, 31e6, null, 31e6],
        write_bps: [null, null, null, null],
        net_rx_bps: [1e5, 1e5, 1e5, 1e5],
        net_tx_bps: [1e5, 1e5, 1e5, 2e5],
        progress: [10, 20, 30, 40],
        tracks: [
            { title_id: 1, title_index: 0, start_s: 2, end_s: 4 },
            { title_id: 2, title_index: 1, start_s: 4, end_s: 8 },
        ],
        phases: [{ phase: 'rip', start_s: 2, end_s: 8 }],
        summary: {
            duration_s: 8,
            rip_bps: { average: 30e6, peak: 40e6 },
            read_bps: { average: 27.67e6, peak: 31e6 },
            write_bps: none,
            net_rx_bps: { average: 1e5, peak: 1e5 },
            net_tx_bps: { average: 1.25e5, peak: 2e5 },
        },
        ...extra,
    };
}

describe('ripGraphData', () => {
    it('leaves out a series never measured, and adds network in and out together', () => {
        const series = seriesOf(stats());
        expect(series.map((s) => s.key)).toEqual(['rip', 'read', 'net']);
        const net = series.find((s) => s.key === 'net')!;
        expect(net.values).toEqual([2e5, 2e5, 2e5, 3e5]);
        expect(net.peak).toBe(3e5);
    });

    it('rounds the scale up to a clean figure', () => {
        expect(niceScale(37e6, 4)).toEqual({ top: 40e6, step: 10e6 });
        expect(niceScale(0, 4).top).toBeGreaterThan(0);
        expect(mbps(31_400_000)).toBe('31.4');
        expect(mbps(118_200_000)).toBe('118');
        expect(mbps(null)).toBe('–');
    });
});

describe('RipGraphView', () => {
    it('draws the series it has and none it lacks', () => {
        const { container } = render(<RipGraphView data={stats()} live={false} />);
        const drawn = new Set([...container.querySelectorAll('[data-series]')].map((el) => el.getAttribute('data-series')));
        expect(drawn).toEqual(new Set(['rip-area', 'rip', 'read', 'net']));
        // Disc read has a gap: two pieces, not one line across it.
        expect(container.querySelectorAll('[data-series="read"]')).toHaveLength(2);
        // The second track's start is marked; the first starts with the graph.
        expect(container.querySelectorAll('[data-track-start]')).toHaveLength(1);
        expect(screen.queryByText('Staging write')).toBeNull();
    });

    it('gives average and peak as text, and the current figure while live', () => {
        const { rerender } = render(<RipGraphView data={stats()} live={false} />);
        const table = screen.getByRole('table', { name: 'Speeds in MB/s' });
        const rip = within(table).getByRole('row', { name: /Rip/ });
        expect(within(rip).getAllByRole('cell').map((c) => c.textContent)).toEqual(['30.0', '40.0']);
        expect(within(table).queryByRole('columnheader', { name: 'Now' })).toBeNull();

        rerender(<RipGraphView data={stats({ live: true })} live />);
        expect(within(screen.getByRole('table', { name: 'Speeds in MB/s' })).getByRole('columnheader', { name: 'Now' })).toBeInTheDocument();
        const live = within(screen.getByRole('table', { name: 'Speeds in MB/s' })).getByRole('row', { name: /Rip/ });
        expect(within(live).getAllByRole('cell')[0]).toHaveTextContent('30.0');
    });

    it('reads each moment from the keyboard', () => {
        render(<RipGraphView data={stats()} live={false} />);
        const graph = screen.getByRole('slider', { name: 'Rip speeds over time' });
        fireEvent.focus(graph);
        fireEvent.keyDown(graph, { key: 'Home' });
        expect(graph).toHaveAttribute('aria-valuetext', expect.stringContaining('0:02, track 1: Rip 20.0 MB/s'));
        fireEvent.keyDown(graph, { key: 'ArrowRight' });
        fireEvent.keyDown(graph, { key: 'ArrowRight' });
        expect(graph).toHaveAttribute('aria-valuetext', expect.stringContaining('track 2: Rip 40.0 MB/s, Disc read – MB/s'));
    });

    it('says honestly when a rip has no measurements', () => {
        const empty = stats({ elapsed_s: [], rip_bps: [], read_bps: [], write_bps: [], net_rx_bps: [], net_tx_bps: [], progress: [], tracks: [], phases: [] });
        const { rerender } = render(<RipGraphView data={empty} live={false} />);
        expect(screen.getByText('No measurements for this rip.')).toBeInTheDocument();
        expect(screen.queryByRole('slider')).toBeNull();
        rerender(<RipGraphView data={empty} live />);
        expect(screen.getByText(/Measuring/)).toBeInTheDocument();
    });
});

describe('RipGraph', () => {
    it('draws from the cached figures at once', () => {
        const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
        queryClient.setQueryData(ripStatsKey(7), stats());
        render(
            <QueryClientProvider client={queryClient}>
                <RipGraph jobId={7} finished />
            </QueryClientProvider>,
        );
        expect(screen.getByRole('slider', { name: 'Rip speeds over time' })).toBeInTheDocument();
    });
});
