/**
 * A disc's rip statistics: rip speed, drive read, staging write and network
 * over time. One query per disc; while it rips the WebSocket appends each new
 * sample (`appendRipSample`, from `live/applyLiveMessage.ts`), and a finished
 * disc's figures never change, so they are fetched once.
 */
// Sets the client's base URL, which is part of every query key.
import './queries';
import {
    getRipStatsApiJobsJobIdStatsGetOptions,
    getRipStatsApiJobsJobIdStatsGetQueryKey,
} from './generated/@tanstack/react-query.gen';
import type { RipStatsResponse, RipStatsSummary, SeriesSummary } from './generated/types.gen';

export type RipStats = RipStatsResponse;

export const ripStatsKey = (jobId: number) => getRipStatsApiJobsJobIdStatsGetQueryKey({ path: { job_id: jobId } });

/**
 * The figures of one disc. A finished disc's never change: fetched once, never
 * looked at again (`permanent`), and dropped from the cache a while after the
 * page closes, so many visited History pages don't fill the local copy.
 */
export const ripStatsQuery = (jobId: number, finished: boolean) => ({
    ...getRipStatsApiJobsJobIdStatsGetOptions({ path: { job_id: jobId } }),
    ...(finished ? { staleTime: Infinity, gcTime: 10 * 60_000, meta: { permanent: true } } : {}),
});

/** One new measurement, as the server pushes it (`rip_sample`). */
export interface RipSampleMessage {
    type: 'rip_sample';
    job_id: number;
    interval_s: number;
    elapsed_s: number;
    phase: string;
    title_id: number | null;
    title_index: number | null;
    progress: number | null;
    rip_bps: number | null;
    read_bps: number | null;
    write_bps: number | null;
    net_rx_bps: number | null;
    net_tx_bps: number | null;
}

export const RATE_FIELDS = ['rip_bps', 'read_bps', 'write_bps', 'net_rx_bps', 'net_tx_bps'] as const;
export type RateField = (typeof RATE_FIELDS)[number];

export function summarizeSeries(values: readonly (number | null)[]): SeriesSummary {
    let sum = 0;
    let count = 0;
    let peak: number | null = null;
    for (const v of values) {
        if (v == null) continue;
        sum += v;
        count += 1;
        if (peak === null || v > peak) peak = v;
    }
    return { average: count ? sum / count : null, peak };
}

function summarize(stats: RipStats): RipStatsSummary {
    const summary = { duration_s: stats.elapsed_s[stats.elapsed_s.length - 1] ?? 0 } as RipStatsSummary;
    for (const field of RATE_FIELDS) summary[field] = summarizeSeries(stats[field]);
    return summary;
}

/** Extend the last span when it carries on, else start a new one where the previous sample ended. */
function extend<T extends { start_s: number; end_s: number }>(
    spans: T[],
    same: (span: T) => boolean,
    make: (start: number) => T,
    previousEnd: number | undefined,
    elapsed: number,
): T[] {
    const last = spans[spans.length - 1];
    if (last && same(last) && last.end_s === previousEnd) return [...spans.slice(0, -1), { ...last, end_s: elapsed }];
    return [...spans, make(previousEnd ?? elapsed)];
}

/**
 * The cached figures with one more sample at the end. A sample the copy
 * already has (a refetch raced the WebSocket) is ignored.
 */
export function appendRipSample(stats: RipStats, sample: RipSampleMessage): RipStats {
    const previousEnd: number | undefined = stats.elapsed_s[stats.elapsed_s.length - 1];
    if (previousEnd !== undefined && sample.elapsed_s <= previousEnd) return stats;
    const next: RipStats = {
        ...stats,
        interval_s: sample.interval_s,
        elapsed_s: [...stats.elapsed_s, sample.elapsed_s],
        progress: [...stats.progress, sample.progress],
        tracks:
            sample.title_id == null
                ? stats.tracks
                : extend(
                      stats.tracks,
                      (t) => t.title_id === sample.title_id,
                      (start) => ({ title_id: sample.title_id!, title_index: sample.title_index, start_s: start, end_s: sample.elapsed_s }),
                      previousEnd,
                      sample.elapsed_s,
                  ),
        phases: extend(
            stats.phases,
            (p) => p.phase === sample.phase,
            (start) => ({ phase: sample.phase, start_s: start, end_s: sample.elapsed_s }),
            previousEnd,
            sample.elapsed_s,
        ),
    };
    for (const field of RATE_FIELDS) {
        const value = sample[field];
        next[field] = [...stats[field], value == null ? null : Math.round(value)];
    }
    next.summary = summarize(next);
    return next;
}
