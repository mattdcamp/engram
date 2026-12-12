import { QueryClient } from '@tanstack/react-query';

/**
 * One cache for the whole v2 app. The WebSocket patches it as the server
 * reports changes, so data is treated as fresh for a while instead of
 * refetched on every mount; a reconnect or a return to the tab refetches.
 */
export function createQueryClient(): QueryClient {
    return new QueryClient({
        defaultOptions: {
            queries: {
                staleTime: 30_000,
                // Kept for a day unused, so going back to a screen (or
                // reloading) shows its last copy at once; see localCopy.ts.
                gcTime: 24 * 60 * 60 * 1000,
                retry: 1,
            },
        },
    });
}
