/**
 * The rip graph's data side: which series a rip has, the scale, the paths.
 * Kept apart from the component so it can be tested on its own.
 */
import type { RipStats } from '../api/stats';

export type SeriesKey = 'rip' | 'read' | 'write' | 'net';

export interface Series {
    key: SeriesKey;
    name: string;
    values: (number | null)[];
    average: number | null;
    peak: number | null;
}

export const MB = 1_000_000;

/** "32.4", "0.1", "118": MB/s with one decimal under 100. */
export function mbps(bytesPerSecond: number | null | undefined): string {
    if (bytesPerSecond == null) return '–';
    const mb = bytesPerSecond / MB;
    return mb >= 100 ? String(Math.round(mb)) : mb.toFixed(1);
}

function summaryOf(values: (number | null)[]): { average: number | null; peak: number | null } {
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

/** Each drawn point is the mean of the measurements within this many seconds either side of it. */
export const SMOOTH_S = 5;

/**
 * A rolling mean over time. A rip's files grow in bursts (most of all onto a
 * network share), so 2-second measurements alternate high and low around the
 * real speed and draw as a sawtooth. Averaging about ten seconds shows the
 * speed a person would call "the speed". Unknown values stay unknown and are
 * not counted in their neighbours' means.
 */
export function smooth(elapsed: readonly number[], values: readonly (number | null)[], halfWindow = SMOOTH_S): (number | null)[] {
    let lo = 0;
    let hi = 0;
    let sum = 0;
    let count = 0;
    const add = (v: number | null, sign: 1 | -1) => {
        if (v == null) return;
        sum += sign * v;
        count += sign;
    };
    return values.map((value, i) => {
        while (hi < values.length && elapsed[hi] <= elapsed[i] + halfWindow) add(values[hi++], 1);
        while (elapsed[lo] < elapsed[i] - halfWindow) add(values[lo++], -1);
        return value == null || count === 0 ? null : Math.max(0, sum / count);
    });
}

/**
 * The series this rip has figures for, in drawing order, smoothed (see `smooth`).
 * A series never measured is left out. The average is the server's, over every
 * measurement; the peak is the highest smoothed value, so it is a point on the line.
 */
export function seriesOf(data: RipStats): Series[] {
    const network = data.net_rx_bps.map((rx, i) => {
        const tx = data.net_tx_bps[i];
        return rx == null && tx == null ? null : (rx ?? 0) + (tx ?? 0);
    });
    const make = (key: SeriesKey, name: string, raw: (number | null)[], average: number | null): Series => {
        const values = smooth(data.elapsed_s, raw);
        return { key, name, values, average, peak: summaryOf(values).peak };
    };
    const all: Series[] = [
        make('rip', 'Rip', data.rip_bps, data.summary.rip_bps.average),
        make('read', 'Disc read', data.read_bps, data.summary.read_bps.average),
        make('write', 'Staging write', data.write_bps, data.summary.write_bps.average),
        make('net', 'Network', network, summaryOf(network).average),
    ];
    return all.filter((s) => s.values.some((v) => v != null));
}

/** A round top for the scale and the ticks under it (1, 2, 2.5 or 5 times a power of ten, in MB/s). */
export function niceScale(maxBytes: number, ticks: number): { top: number; step: number } {
    const max = Math.max(maxBytes / MB, 0.1);
    const raw = max / ticks;
    const power = 10 ** Math.floor(Math.log10(raw));
    const step = [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw) ?? 10 * power;
    return { top: Math.ceil(max / step - 1e-9) * step * MB, step: step * MB };
}

export const TIME_STEPS = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];

/** Positions in the plot's own units: x 0..1000, y 0..100 (0 at the top). */
export const W = 1000;
export const H = 100;

/** Paths for one series: a run of known values each, broken where a value is unknown. */
export function runs(xs: number[], values: (number | null)[], y: (v: number) => number): { x: number; y: number }[][] {
    const out: { x: number; y: number }[][] = [];
    let current: { x: number; y: number }[] = [];
    values.forEach((v, i) => {
        if (v == null) {
            if (current.length) out.push(current);
            current = [];
        } else current.push({ x: xs[i], y: y(v) });
    });
    if (current.length) out.push(current);
    return out;
}

export const linePath = (run: { x: number; y: number }[]) => run.map((p, i) => `${i ? 'L' : 'M'}${p.x.toFixed(1)} ${p.y.toFixed(2)}`).join('');
export const areaPath = (run: { x: number; y: number }[]) => `M${run[0].x.toFixed(1)} ${H}${run.map((p) => `L${p.x.toFixed(1)} ${p.y.toFixed(2)}`).join('')}L${run[run.length - 1].x.toFixed(1)} ${H}Z`;

export function nearest(xs: readonly number[], target: number): number {
    let lo = 0;
    let hi = xs.length - 1;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (xs[mid] < target) lo = mid + 1;
        else hi = mid;
    }
    return lo > 0 && Math.abs(xs[lo - 1] - target) <= Math.abs(xs[lo] - target) ? lo - 1 : lo;
}
