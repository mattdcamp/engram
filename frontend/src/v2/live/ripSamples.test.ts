import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { ripStatsKey, type RipSampleMessage, type RipStats } from '../api/stats';
import { applyLiveMessage } from './applyLiveMessage';

const none = { average: null, peak: null };

const cached = (): RipStats => ({
    job_id: 7,
    live: true,
    interval_s: 2,
    elapsed_s: [2, 4],
    rip_bps: [10e6, 20e6],
    read_bps: [null, null],
    write_bps: [null, null],
    net_rx_bps: [null, null],
    net_tx_bps: [null, null],
    progress: [1, 2],
    tracks: [{ title_id: 1, title_index: 0, start_s: 2, end_s: 4 }],
    phases: [{ phase: 'rip', start_s: 2, end_s: 4 }],
    summary: { duration_s: 4, rip_bps: { average: 15e6, peak: 20e6 }, read_bps: none, write_bps: none, net_rx_bps: none, net_tx_bps: none },
});

const sample = (extra: Partial<RipSampleMessage> = {}): RipSampleMessage => ({
    type: 'rip_sample',
    job_id: 7,
    interval_s: 2,
    elapsed_s: 6,
    phase: 'rip',
    title_id: 2,
    title_index: 1,
    progress: 3,
    rip_bps: 45_000_000.4,
    read_bps: 46e6,
    write_bps: null,
    net_rx_bps: null,
    net_tx_bps: null,
    ...extra,
});

function client() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    queryClient.setQueryData(ripStatsKey(7), cached());
    return queryClient;
}

const deliver = (queryClient: QueryClient, message: object) => applyLiveMessage(queryClient, message as never);

describe('rip samples over the WebSocket', () => {
    it('appends a sample to the cached figures, with its track and summary', () => {
        const queryClient = client();
        deliver(queryClient, sample());
        const stats = queryClient.getQueryData<RipStats>(ripStatsKey(7))!;
        expect(stats.elapsed_s).toEqual([2, 4, 6]);
        expect(stats.rip_bps).toEqual([10e6, 20e6, 45e6]);
        expect(stats.read_bps).toEqual([null, null, 46e6]);
        expect(stats.tracks).toEqual([
            { title_id: 1, title_index: 0, start_s: 2, end_s: 4 },
            { title_id: 2, title_index: 1, start_s: 4, end_s: 6 },
        ]);
        expect(stats.phases).toEqual([{ phase: 'rip', start_s: 2, end_s: 6 }]);
        expect(stats.summary.rip_bps).toEqual({ average: 25e6, peak: 45e6 });
        expect(stats.summary.duration_s).toBe(6);
        // Nothing refetched: the sample was enough.
        expect(queryClient.getQueryState(ripStatsKey(7))?.isInvalidated).toBe(false);
    });

    it('continues the current track, and ignores a sample it already has', () => {
        const queryClient = client();
        deliver(queryClient, sample({ title_id: 1, title_index: 0 }));
        deliver(queryClient, sample({ elapsed_s: 6 }));
        deliver(queryClient, sample({ elapsed_s: 3 }));
        const stats = queryClient.getQueryData<RipStats>(ripStatsKey(7))!;
        expect(stats.elapsed_s).toEqual([2, 4, 6]);
        expect(stats.tracks).toEqual([{ title_id: 1, title_index: 0, start_s: 2, end_s: 6 }]);
    });

    it('starts a filing stretch after the rip', () => {
        const queryClient = client();
        deliver(queryClient, sample({ phase: 'organize', title_id: null, title_index: null, rip_bps: null }));
        const stats = queryClient.getQueryData<RipStats>(ripStatsKey(7))!;
        expect(stats.phases).toEqual([
            { phase: 'rip', start_s: 2, end_s: 4 },
            { phase: 'organize', start_s: 4, end_s: 6 },
        ]);
        expect(stats.tracks).toHaveLength(1);
    });

    it('leaves a disc whose figures are not cached alone', () => {
        const queryClient = client();
        deliver(queryClient, sample({ job_id: 8 }));
        expect(queryClient.getQueryData(ripStatsKey(8))).toBeUndefined();
    });

    it('refetches after the server thinned the samples', () => {
        const queryClient = client();
        deliver(queryClient, { type: 'rip_stats_reset', job_id: 7 });
        expect(queryClient.getQueryState(ripStatsKey(7))?.isInvalidated).toBe(true);
    });
});
