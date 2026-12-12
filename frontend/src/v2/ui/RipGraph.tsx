/**
 * A disc's rip over time: how fast the ripper produced, how fast the drive was
 * read, how fast staging was written, and the network, in MB/s.
 *
 * Self-contained: give it a disc and it fetches and keeps its own figures (the
 * WebSocket appends live samples to the same cache). Hand-drawn SVG: the plot
 * stretches to its box, lines keep their width (`non-scaling-stroke`), and
 * every text (axis labels, figures, readout) is HTML positioned in percent, so
 * nothing is measured in JavaScript. Colours come only from the chart tokens
 * in `v2.css`; there is no animation, so reduced motion needs nothing.
 */
import { useQuery } from '@tanstack/react-query';
import { useId, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { RATE_FIELDS, ripStatsQuery, type RipStats } from '../api/stats';
import { clock } from '../format';
import { H, MB, TIME_STEPS, W, areaPath, linePath, mbps, nearest, niceScale, runs, seriesOf, type Series, type SeriesKey } from './ripGraphData';

/** How each series is drawn. Classes are literal so Tailwind sees them. */
const LOOK: Record<SeriesKey, { stroke: string; swatch: string; dashed?: boolean }> = {
    rip: { stroke: 'stroke-chart-rip', swatch: 'bg-chart-rip' },
    read: { stroke: 'stroke-chart-disk', swatch: 'bg-chart-disk' },
    write: { stroke: 'stroke-chart-disk', swatch: 'bg-chart-disk', dashed: true },
    net: { stroke: 'stroke-chart-net', swatch: 'bg-chart-net' },
};

/** An axis figure: "40", "2.5", "0.5". */
const tick = (bytesPerSecond: number) => String(Math.round((bytesPerSecond / MB) * 100) / 100);

/** A box in place of the graph. `short`: nothing will be drawn in it (no measurements). */
function Frame({ compact, short = false, children }: { compact: boolean; short?: boolean; children: ReactNode }) {
    return (
        <div
            className={`flex items-center justify-center rounded-md border border-dashed border-line px-3 text-center text-sm text-muted ${compact ? 'h-16' : short ? 'h-20' : 'h-44 sm:h-56'}`}
        >
            {children}
        </div>
    );
}

function Key({ series }: { series: SeriesKey }) {
    const look = LOOK[series];
    if (series === 'rip') return <span aria-hidden className={`inline-block size-2.5 shrink-0 rounded-[3px] ${look.swatch}`} />;
    return (
        <span
            aria-hidden
            className={`inline-block h-0.5 w-3 shrink-0 rounded-full ${look.swatch} ${look.dashed ? '[mask-image:repeating-linear-gradient(90deg,#000_0_3px,transparent_3px_5px)]' : ''}`}
        />
    );
}

/** The figures as text: now (while live), average and peak of each series. */
function Figures({ series, live, compact }: { series: Series[]; live: boolean; compact: boolean }) {
    const now = (s: Series) => s.values[s.values.length - 1];
    if (compact) {
        return (
            <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted tabular-nums">
                {series.map((s) => (
                    <span key={s.key} className="inline-flex items-center gap-1.5">
                        <Key series={s.key} />
                        {s.name} <span className="font-medium text-ink">{mbps(live ? now(s) : s.average)}</span>
                    </span>
                ))}
                <span className="text-faint">MB/s{live ? '' : ', average'}</span>
            </p>
        );
    }
    return (
        <table className="self-start text-xs tabular-nums">
            <caption className="sr-only">Speeds in MB/s</caption>
            <thead className="text-faint">
                <tr>
                    <th scope="col" className="py-0.5 pr-4 text-left font-normal">
                        MB/s
                    </th>
                    {live && (
                        <th scope="col" className="px-2 text-right font-normal">
                            Now
                        </th>
                    )}
                    <th scope="col" className="px-2 text-right font-normal">
                        Average
                    </th>
                    <th scope="col" className="pl-2 text-right font-normal">
                        Peak
                    </th>
                </tr>
            </thead>
            <tbody>
                {series.map((s) => (
                    <tr key={s.key}>
                        <th scope="row" className="py-0.5 pr-4 text-left font-normal text-muted">
                            <span className="inline-flex items-center gap-1.5">
                                <Key series={s.key} />
                                {s.name}
                            </span>
                        </th>
                        {live && <td className="px-2 text-right font-medium text-ink">{mbps(now(s))}</td>}
                        <td className="px-2 text-right text-ink">{mbps(s.average)}</td>
                        <td className="pl-2 text-right text-ink">{mbps(s.peak)}</td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

/** Every measurement (or an even selection of a long rip) as a table: the chart's text form. */
function MeasurementTable({ data, series }: { data: RipStats; series: Series[] }) {
    const n = data.elapsed_s.length;
    const every = Math.max(1, Math.ceil(n / 120));
    const rows = [];
    for (let i = 0; i < n; i += every) rows.push(i);
    if (rows[rows.length - 1] !== n - 1) rows.push(n - 1);
    return (
        <details className="text-xs">
            <summary className="cursor-pointer rounded text-muted hover:text-ink focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none">
                Show the measurements as a table
            </summary>
            <div className="mt-2 max-h-64 overflow-auto rounded-md border border-line">
                <table className="w-full tabular-nums">
                    <caption className="sr-only">
                        Measurements in MB/s{every > 1 ? `, every ${every}th of ${n}` : ''}
                    </caption>
                    <thead className="sticky top-0 bg-surface text-faint">
                        <tr>
                            <th scope="col" className="px-2 py-1 text-left font-normal">
                                Time
                            </th>
                            {series.map((s) => (
                                <th key={s.key} scope="col" className="px-2 py-1 text-right font-normal">
                                    {s.name}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                        {rows.map((i) => (
                            <tr key={i}>
                                <th scope="row" className="px-2 py-0.5 text-left font-normal text-muted">
                                    {clock(data.elapsed_s[i])}
                                </th>
                                {series.map((s) => (
                                    <td key={s.key} className="px-2 py-0.5 text-right">
                                        {mbps(s.values[i])}
                                    </td>
                                ))}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
            {every > 1 && <p className="mt-1 text-faint">Every {every}th of {n} measurements.</p>}
        </details>
    );
}

/** The graph for figures already in hand (tests draw this directly). */
export function RipGraphView({ data, live, compact = false }: { data: RipStats; live: boolean; compact?: boolean }) {
    const [active, setActive] = useState<number | null>(null);
    const describedBy = useId();
    const series = seriesOf(data);
    const n = data.elapsed_s.length;

    if (!n || !series.length) {
        return (
            <Frame compact={compact} short={!live}>
                {live ? 'Measuring: the first figures appear within a few seconds.' : 'No measurements for this rip.'}
            </Frame>
        );
    }

    const end = Math.max(data.elapsed_s[n - 1], data.interval_s);
    const xs = data.elapsed_s.map((t) => (t / end) * W);
    const max = Math.max(...series.flatMap((s) => s.values.filter((v): v is number => v != null)));
    const { top, step } = niceScale(max, compact ? 2 : 4);
    const y = (v: number) => H - (Math.min(v, top) / top) * H;
    const yTicks: number[] = [];
    for (let v = step; v <= top + 1; v += step) yTicks.push(v);
    const timeStep = TIME_STEPS.find((s) => end / s <= 5) ?? 14400;
    const xTicks: number[] = [];
    for (let t = 0; t <= end; t += timeStep) xTicks.push(t);
    const filing = data.phases.filter((p) => p.phase === 'organize');
    const at = active === null ? null : Math.min(active, n - 1);
    const trackAt = (i: number) => data.tracks.find((t) => data.elapsed_s[i] > t.start_s - 1e-6 && data.elapsed_s[i] <= t.end_s + 1e-6);
    const describe = (i: number) => {
        const where = data.phases.find((p) => p.phase === 'organize' && data.elapsed_s[i] > p.start_s && data.elapsed_s[i] <= p.end_s)
            ? 'adding to the library'
            : trackAt(i)?.title_index != null
              ? `track ${trackAt(i)!.title_index! + 1}`
              : null;
        return [clock(data.elapsed_s[i]), where].filter(Boolean).join(', ');
    };
    const valueText =
        at === null
            ? undefined
            : `${describe(at)}: ${series.map((s) => `${s.name} ${mbps(s.values[at])} MB/s`).join(', ')}`;
    const rip = series.find((s) => s.key === 'rip');

    const pick = (event: PointerEvent<HTMLDivElement>) => {
        const box = event.currentTarget.getBoundingClientRect();
        if (box.width <= 0) return;
        setActive(nearest(xs, ((event.clientX - box.left) / box.width) * W));
    };
    const keys = (event: KeyboardEvent<HTMLDivElement>) => {
        const from = at ?? n - 1;
        const jump = Math.max(1, Math.round(n / 10));
        const moves: Record<string, number> = {
            ArrowLeft: from - 1,
            ArrowDown: from - 1,
            ArrowRight: from + 1,
            ArrowUp: from + 1,
            PageDown: from - jump,
            PageUp: from + jump,
            Home: 0,
            End: n - 1,
        };
        if (!(event.key in moves)) return;
        event.preventDefault();
        setActive(Math.max(0, Math.min(n - 1, moves[event.key])));
    };
    const pct = (x: number) => `${(x / W) * 100}%`;
    const flip = at !== null && xs[at] > W * 0.6;

    return (
        <div className="flex flex-col gap-2">
            <p id={describedBy} className="sr-only">
                {`Speeds over ${clock(end)}${rip ? `: rip ${mbps(rip.average)} MB/s on average, peak ${mbps(rip.peak)} MB/s` : ''}. ${data.tracks.length ? `${data.tracks.length} tracks. ` : ''}Use the arrow keys to read each moment.`}
            </p>
            <Figures series={series} live={live} compact={compact} />
            <div
                role="slider"
                tabIndex={0}
                aria-label="Rip speeds over time"
                aria-describedby={describedBy}
                aria-valuemin={0}
                aria-valuemax={n - 1}
                aria-valuenow={at ?? n - 1}
                aria-valuetext={valueText ?? `${clock(end)}, the end`}
                onPointerMove={pick}
                onPointerDown={pick}
                onPointerLeave={() => setActive(null)}
                onKeyDown={keys}
                onFocus={() => setActive((current) => current ?? n - 1)}
                onBlur={() => setActive(null)}
                className={`relative mt-2 touch-pan-y rounded-sm select-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-4 focus-visible:ring-offset-surface focus-visible:outline-none ${compact ? 'h-16' : 'h-44 sm:h-56'}`}
            >
                <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 h-full w-full overflow-visible" aria-hidden>
                    {filing.map((p) => (
                        <rect key={p.start_s} x={(p.start_s / end) * W} width={((p.end_s - p.start_s) / end) * W} y={0} height={H} className="fill-raised" />
                    ))}
                    {yTicks.map((v) => (
                        <line key={v} x1={0} x2={W} y1={y(v)} y2={y(v)} className="stroke-line" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                    ))}
                    <line x1={0} x2={W} y1={H} y2={H} className="stroke-line" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                    {data.tracks.slice(1).map((t) => (
                        <line
                            key={`${t.title_id}-${t.start_s}`}
                            x1={(t.start_s / end) * W}
                            x2={(t.start_s / end) * W}
                            y1={0}
                            y2={H}
                            className="stroke-faint/50"
                            strokeWidth={1}
                            strokeDasharray="2 3"
                            vectorEffect="non-scaling-stroke"
                            data-track-start
                        />
                    ))}
                    {rip &&
                        runs(xs, rip.values, y).map((run) => (
                            <path key={`area-${run[0].x}`} d={areaPath(run)} className="fill-chart-rip/12" data-series="rip-area" />
                        ))}
                    {/* The rip, the main series, is drawn last so it stays on top. */}
                    {[...series.filter((s) => s.key !== 'rip'), ...series.filter((s) => s.key === 'rip')].map((s) =>
                        runs(xs, s.values, y).map((run) => (
                            <path
                                key={`${s.key}-${run[0].x}`}
                                d={linePath(run)}
                                fill="none"
                                className={LOOK[s.key].stroke}
                                strokeWidth={s.key === 'rip' ? 2 : 1.5}
                                strokeDasharray={LOOK[s.key].dashed ? '4 3' : undefined}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                vectorEffect="non-scaling-stroke"
                                data-series={s.key}
                            />
                        )),
                    )}
                    {at !== null && (
                        <line x1={xs[at]} x2={xs[at]} y1={0} y2={H} className="stroke-muted" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                    )}
                </svg>

                {yTicks.map((v, i) => (
                    <span
                        key={v}
                        aria-hidden
                        className="pointer-events-none absolute left-0 -translate-y-full pb-px text-[10px] leading-none text-faint tabular-nums"
                        style={{ top: `${(y(v) / H) * 100}%` }}
                    >
                        {tick(v)}
                        {i === yTicks.length - 1 ? ' MB/s' : ''}
                    </span>
                ))}
                {!compact &&
                    data.tracks.map((t) => {
                        const width = (t.end_s - t.start_s) / end;
                        if (t.title_index == null || width < 0.03) return null;
                        return (
                            <span
                                key={`${t.title_id}-${t.start_s}`}
                                aria-hidden
                                className="pointer-events-none absolute top-1 pl-1 text-[10px] leading-none text-faint tabular-nums"
                                style={{ left: pct((t.start_s / end) * W) }}
                            >
                                {width >= 0.1 ? `Track ${t.title_index + 1}` : t.title_index + 1}
                            </span>
                        );
                    })}
                {!compact &&
                    filing.map((p) => (
                        <span
                            key={p.start_s}
                            aria-hidden
                            className="pointer-events-none absolute bottom-1 pl-1 text-[10px] leading-none text-muted"
                            style={{ left: pct((p.start_s / end) * W) }}
                        >
                            Adding
                        </span>
                    ))}

                {at !== null &&
                    series.map((s) =>
                        s.values[at] == null ? null : (
                            <span
                                key={s.key}
                                aria-hidden
                                className={`pointer-events-none absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-surface ${LOOK[s.key].swatch}`}
                                style={{ left: pct(xs[at]), top: `${(y(s.values[at]!) / H) * 100}%` }}
                            />
                        ),
                    )}
                {at !== null && (
                    <div
                        aria-hidden
                        className={`pointer-events-none absolute top-0 z-10 min-w-36 rounded-md border border-line bg-surface px-2 py-1.5 text-xs shadow-sm tabular-nums ${flip ? '-translate-x-full -ml-2' : 'ml-2'}`}
                        style={{ left: pct(xs[at]) }}
                    >
                        <p className="text-faint">{describe(at)}</p>
                        {series.map((s) => (
                            <p key={s.key} className="mt-0.5 flex items-center gap-1.5">
                                <Key series={s.key} />
                                <span className="font-medium text-ink">{mbps(s.values[at])}</span>
                                <span className="text-muted">{s.name}</span>
                            </p>
                        ))}
                    </div>
                )}
            </div>
            {!compact && (
                <div aria-hidden className="relative h-3 text-[10px] leading-none text-faint tabular-nums">
                    {xTicks.map((t) => (
                        <span
                            key={t}
                            className={`absolute ${t === 0 ? '' : t / end > 0.92 ? '-translate-x-full' : '-translate-x-1/2'}`}
                            style={{ left: pct((t / end) * W) }}
                        >
                            {clock(t)}
                        </span>
                    ))}
                </div>
            )}
            {!compact && <MeasurementTable data={data} series={series} />}
        </div>
    );
}

/**
 * A disc's rip graph. `finished` discs are fetched once and kept; a disc
 * still going is refreshed by the WebSocket. `compact` is the dashboard size.
 */
export function RipGraph({ jobId, finished, compact = false }: { jobId: number; finished: boolean; compact?: boolean }) {
    const { data, isError } = useQuery(ripStatsQuery(jobId, finished));
    if (!data) {
        return <Frame compact={compact}>{isError ? "Couldn't fetch the measurements." : 'Fetching the measurements…'}</Frame>;
    }
    // A copy in an older shape (or from an older server) is no measurements, not a crash.
    if (![data.elapsed_s, ...RATE_FIELDS.map((f) => data[f])].every(Array.isArray) || !data.summary) return (
            <Frame compact={compact} short>
                No measurements for this rip.
            </Frame>
        );
    return <RipGraphView data={data} live={!finished && data.live} compact={compact} />;
}
