import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preferencesKey, usePreference } from './preferences';

const puts: unknown[] = [];

/** A server whose PUT answers `status`, after `gate` resolves (so the test can look in between). */
function stubServer(status = 200, gate: Promise<void> = Promise.resolve()) {
    vi.stubGlobal('fetch', async (request: Request) => {
        if (request.method === 'PUT') {
            puts.push(await request.json());
            await gate;
            const body = status === 200 ? { theme: 'x' } : { detail: 'No.' };
            return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
}

afterEach(() => {
    vi.unstubAllGlobals();
    puts.length = 0;
});

function setup(stored: Record<string, unknown> | undefined) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
    if (stored) queryClient.setQueryData(preferencesKey(), stored);
    const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
    return { queryClient, wrapper };
}

describe('usePreference', () => {
    it('reads the stored value, or the default when the key is absent', () => {
        stubServer();
        const { wrapper } = setup({ 'settings.last_section': 'ai' });
        const stored = renderHook(() => usePreference('settings.last_section', 'ripping'), { wrapper });
        expect(stored.result.current[0]).toBe('ai');
        const absent = renderHook(() => usePreference('display.track_details', false), { wrapper });
        expect(absent.result.current[0]).toBe(false);
    });

    it('shows a new value at once and saves only that key', async () => {
        let release!: () => void;
        stubServer(200, new Promise((resolve) => (release = resolve)));
        const { wrapper, queryClient } = setup({ other: 1 });
        const { result } = renderHook(() => usePreference('display.track_details', false), { wrapper });

        act(() => result.current[1](true));
        await waitFor(() => expect(result.current[0]).toBe(true));
        expect(puts).toEqual([{ 'display.track_details': true }]);
        release();
        await waitFor(() => expect(queryClient.isMutating()).toBe(0));
        expect(result.current[0]).toBe(true);
        expect(queryClient.getQueryData(preferencesKey())).toEqual({ other: 1, 'display.track_details': true });
    });

    it('puts the old value back when the server refuses', async () => {
        stubServer(422);
        const { wrapper, queryClient } = setup({ 'settings.last_section': 'ai', other: 1 });
        const { result } = renderHook(() => usePreference('settings.last_section', 'ripping'), { wrapper });

        act(() => result.current[1]('tools'));
        await waitFor(() => expect(puts).toHaveLength(1));
        await waitFor(() => expect(queryClient.isMutating()).toBe(0));
        expect(result.current[0]).toBe('ai');
        expect(queryClient.getQueryData(preferencesKey())).toEqual({ 'settings.last_section': 'ai', other: 1 });
    });

    it('a refused first save goes back to the default', async () => {
        stubServer(422);
        const { wrapper, queryClient } = setup({});
        const { result } = renderHook(() => usePreference('settings.last_section', 'ripping'), { wrapper });

        act(() => result.current[1]('tools'));
        await waitFor(() => expect(puts).toHaveLength(1));
        await waitFor(() => expect(queryClient.isMutating()).toBe(0));
        expect(result.current[0]).toBe('ripping');
        expect(queryClient.getQueryData(preferencesKey())).toEqual({});
    });
});
