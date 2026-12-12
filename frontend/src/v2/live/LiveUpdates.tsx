import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';
import { useWebSocket } from '../../hooks/useWebSocket';
import { applyLiveMessage } from './applyLiveMessage';
import { LiveContext } from './liveConnection';

function socketUrl(): string {
    const { protocol, host } = window.location;
    return `${protocol === 'https:' ? 'wss:' : 'ws:'}//${host}/ws`;
}

/**
 * The one WebSocket the v2 app opens. Every message is folded into the query
 * cache; after a reconnect (a phone waking up) the whole cache is refetched,
 * since anything sent while it was down is gone.
 */
export function LiveUpdates({ children }: { children: ReactNode }) {
    const queryClient = useQueryClient();
    const openedBefore = useRef(false);
    const { isConnected, addMessageListener } = useWebSocket(socketUrl(), {
        onOpen: () => {
            if (openedBefore.current) void queryClient.invalidateQueries();
            openedBefore.current = true;
        },
    });

    useEffect(
        () => addMessageListener((message) => applyLiveMessage(queryClient, message)),
        [addMessageListener, queryClient],
    );

    return <LiveContext.Provider value={{ connected: isConnected }}>{children}</LiveContext.Provider>;
}
