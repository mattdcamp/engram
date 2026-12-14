import { useQuery } from '@tanstack/react-query';
import { historyStatsQuery, type HistoryFilters } from '../api/history';
import { plural } from '../format';

const DAY = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });

/** "3 Dec" for the day `daysAgo` days before today. */
function dayLabel(daysAgo: number): string {
    const date = new Date();
    date.setDate(date.getDate() - daysAgo);
    return DAY.format(date);
}

/**
 * A small summary above the list: discs added per day over the last 14 days,
 * and totals for the discs the list shows (it follows the search and filters).
 * Nothing until the server answers, and nothing at all for an empty History.
 */
export function HistoryStats({ filters, filtered }: { filters: HistoryFilters; filtered: boolean }) {
    const { data } = useQuery(historyStatsQuery(filters));
    if (!data || !data.total_jobs) return null;
    const days = data.daily_throughput ?? [];
    const added = days.reduce((sum, n) => sum + n, 0);
    const peak = Math.max(1, ...days);
    const totals = [
        plural(data.total_jobs, 'disc'),
        data.completed_jobs ? `${data.completed_jobs} in library` : null,
        data.failed_jobs ? `${data.failed_jobs} failed` : null,
        data.total_titles_ripped ? plural(data.total_titles_ripped, 'track') : null,
        data.movie_count ? plural(data.movie_count, 'movie') : null,
        data.tv_count ? plural(data.tv_count, 'TV season') : null,
    ].filter(Boolean);
    const spoken = days.map((n, i) => `${dayLabel(days.length - 1 - i)}: ${n}`).join(', ');

    return (
        <section aria-label="History in numbers" className="rounded-lg border border-line bg-surface p-2.5" data-testid="history-stats">
            {days.length > 0 && (
                <div className="flex items-end gap-3">
                    <div className="shrink-0">
                        <p className="text-xs text-muted">Last 14 days</p>
                        <p className="text-sm font-medium tabular-nums" data-testid="history-stats-added">
                            {plural(added, 'disc')} added
                        </p>
                    </div>
                    <div
                        role="img"
                        aria-label={`Discs added per day, last 14 days: ${spoken}`}
                        className="flex h-8 min-w-0 flex-1 items-end gap-0.5"
                        data-testid="history-stats-days"
                    >
                        {days.map((n, i) => (
                            <span
                                key={i}
                                title={`${dayLabel(days.length - 1 - i)}: ${plural(n, 'disc')}`}
                                className={`flex-1 rounded-t-sm ${n > 0 ? 'bg-accent' : 'bg-line'}`}
                                style={{ height: n > 0 ? `${Math.max(12, (n / peak) * 100)}%` : '2px' }}
                            />
                        ))}
                    </div>
                </div>
            )}
            <p className="mt-2 text-xs break-words text-muted tabular-nums" data-testid="history-stats-totals">
                <span className="text-faint">{filtered ? 'In this list: ' : 'All of History: '}</span>
                {totals.join(' · ')}
            </p>
        </section>
    );
}
