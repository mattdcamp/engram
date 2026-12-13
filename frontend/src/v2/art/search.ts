import type { ArtItemSummary } from '../api/art';

/** The Art page's search and filters, as kept in the page address. */
export type ArtFilter = 'no-poster' | 'no-logo' | 'collection';

export interface ArtSearch {
    q?: string;
    filter?: ArtFilter;
    kind?: 'movie' | 'show';
}

export function parseArtSearch(search: Record<string, unknown>): ArtSearch {
    const out: ArtSearch = {};
    if (typeof search.q === 'string' && search.q.trim()) out.q = search.q.slice(0, 200);
    if (search.filter === 'no-poster' || search.filter === 'no-logo' || search.filter === 'collection') out.filter = search.filter;
    if (search.kind === 'movie' || search.kind === 'show') out.kind = search.kind;
    return out;
}

export function matches(item: ArtItemSummary, search: ArtSearch): boolean {
    if (search.kind && item.kind !== search.kind) return false;
    if (search.q && !item.title.toLowerCase().includes(search.q.toLowerCase())) return false;
    if (search.filter === 'no-poster' && item.art.poster) return false;
    if (search.filter === 'no-logo' && item.art.logo) return false;
    if (search.filter === 'collection' && !item.collection) return false;
    return true;
}
