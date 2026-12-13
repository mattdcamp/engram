/**
 * The local copy: what the server last told us, kept in the browser.
 *
 * v2 always draws from this copy. It is there the moment the page opens
 * (also after a reload), and a screen changes only when the server answers:
 * new data replaces the copy, an error is shown beside it. Nothing is blanked
 * or reset to zero while a request is on its way.
 *
 * This is a cache of server data, not a place for settings (those live on
 * the server). It is dropped when the app version changes or after a week.
 */
import { dehydrate, hydrate, type Query, type QueryClient } from '@tanstack/react-query';

const STORAGE_KEY = 'engram:v2:local-copy';
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SAVE_EVERY_MS = 1000;

interface Saved {
    version: string;
    savedAt: number;
    state: ReturnType<typeof dehydrate>;
}

/** Queries that opt out with `meta: { localCopy: false }` (e.g. settings with masked keys) are not kept. */
const kept = (query: Query): boolean => query.state.status === 'success' && query.meta?.localCopy !== false;

/**
 * Load the saved copy into the cache, before anything renders. Everything
 * loaded is marked out of date, so each screen shows it at once and asks the
 * server for the current state in the background.
 */
export function restoreLocalCopy(queryClient: QueryClient, storage: Storage, version: string): void {
    try {
        const raw = storage.getItem(STORAGE_KEY);
        if (!raw) return;
        const saved = JSON.parse(raw) as Saved;
        if (saved.version !== version || Date.now() - saved.savedAt > MAX_AGE_MS) {
            storage.removeItem(STORAGE_KEY);
            return;
        }
        hydrate(queryClient, saved.state);
        void queryClient.invalidateQueries({
            refetchType: 'none',
            // Data marked permanent (a poster's address) needs no second look.
            predicate: (query) => query.meta?.permanent !== true,
        });
    } catch {
        // An unreadable copy is no copy.
        try {
            storage.removeItem(STORAGE_KEY);
        } catch {
            /* storage unavailable */
        }
    }
}

/** Drop the saved copy (on the signed-out page, so nothing stays behind in the browser). */
export function forgetLocalCopy(storage: Storage): void {
    try {
        storage.removeItem(STORAGE_KEY);
    } catch {
        /* storage unavailable */
    }
}

/** Keep the saved copy current as the cache changes. Returns a function that stops. */
export function keepLocalCopy(queryClient: QueryClient, storage: Storage, version: string): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const save = () => {
        timer = null;
        try {
            const saved: Saved = {
                version,
                savedAt: Date.now(),
                state: dehydrate(queryClient, { shouldDehydrateQuery: kept }),
            };
            storage.setItem(STORAGE_KEY, JSON.stringify(saved));
        } catch {
            // Full or unavailable storage: carry on without a saved copy.
        }
    };
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
        if (event.type !== 'updated' && event.type !== 'removed' && event.type !== 'added') return;
        timer ??= setTimeout(save, SAVE_EVERY_MS);
    });
    const flush = () => {
        if (timer) clearTimeout(timer);
        save();
    };
    window.addEventListener('pagehide', flush);
    return () => {
        unsubscribe();
        window.removeEventListener('pagehide', flush);
        if (timer) clearTimeout(timer);
    };
}
