import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepLocalCopy, restoreLocalCopy } from './localCopy';

function memoryStorage(): Storage {
    const items = new Map<string, string>();
    return {
        getItem: (key) => items.get(key) ?? null,
        setItem: (key, value) => void items.set(key, value),
        removeItem: (key) => void items.delete(key),
        clear: () => items.clear(),
        key: () => null,
        get length() {
            return items.size;
        },
    };
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });

describe('the local copy', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => {
        vi.runOnlyPendingTimers();
        vi.useRealTimers();
    });

    it('is there after a reload, and is marked for a refresh', () => {
        const storage = memoryStorage();
        const before = client();
        const stop = keepLocalCopy(before, storage, '1.0');
        before.setQueryData(['jobs'], [{ id: 1, progress_percent: 52 }]);
        vi.advanceTimersByTime(1500);
        stop();

        const after = client();
        restoreLocalCopy(after, storage, '1.0');
        expect(after.getQueryData(['jobs'])).toEqual([{ id: 1, progress_percent: 52 }]);
        expect(after.getQueryState(['jobs'])!.isInvalidated).toBe(true);
    });

    it('is dropped when the app version changes', () => {
        const storage = memoryStorage();
        const before = client();
        const stop = keepLocalCopy(before, storage, '1.0');
        before.setQueryData(['jobs'], [{ id: 1 }]);
        vi.advanceTimersByTime(1500);
        stop();

        const after = client();
        restoreLocalCopy(after, storage, '1.1');
        expect(after.getQueryData(['jobs'])).toBeUndefined();
    });

    it('leaves out what opts out, and anything that failed', async () => {
        const storage = memoryStorage();
        const before = client();
        const stop = keepLocalCopy(before, storage, '1.0');
        await before.fetchQuery({ queryKey: ['config'], queryFn: () => ({ key: '***' }), meta: { localCopy: false } });
        await before.fetchQuery({ queryKey: ['broken'], queryFn: () => Promise.reject(new Error('no')) }).catch(() => {});
        before.setQueryData(['jobs'], []);
        vi.advanceTimersByTime(1500);
        stop();

        const after = client();
        restoreLocalCopy(after, storage, '1.0');
        expect(after.getQueryData(['jobs'])).toEqual([]);
        expect(after.getQueryData(['config'])).toBeUndefined();
        expect(after.getQueryData(['broken'])).toBeUndefined();
    });

    it('survives an unreadable saved copy', () => {
        const storage = memoryStorage();
        storage.setItem('engram:v2:local-copy', '{not json');
        const after = client();
        expect(() => restoreLocalCopy(after, storage, '1.0')).not.toThrow();
        expect(storage.getItem('engram:v2:local-copy')).toBeNull();
    });
});
