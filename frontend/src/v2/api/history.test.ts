import { describe, expect, it } from 'vitest';
import { historyExportUrl, parseHistoryFilters } from './history';

describe('historyExportUrl', () => {
    it('is the plain export with no filters', () => {
        expect(historyExportUrl({})).toBe('/api/history/export.csv');
    });

    it('carries the list’s search and filters, under the names the server uses', () => {
        const url = new URL(
            historyExportUrl({ q: 'blade runner', type: 'movie', outcome: 'filed', from: '2026-11-01', to: '2026-11-30' }),
            'http://engram',
        );
        expect(url.pathname).toBe('/api/history/export.csv');
        expect(Object.fromEntries(url.searchParams)).toEqual({
            q: 'blade runner',
            content_type: 'movie',
            outcome: 'filed',
            date_from: '2026-11-01',
            date_to: '2026-11-30',
        });
    });
});

describe('parseHistoryFilters', () => {
    it('keeps the "Needs review" filter and drops an unknown outcome', () => {
        expect(parseHistoryFilters({ outcome: 'review' })).toEqual({ outcome: 'review' });
        expect(parseHistoryFilters({ outcome: 'lost' })).toEqual({});
    });
});
