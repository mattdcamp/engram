import { createContext, useContext } from 'react';

export const LiveContext = createContext({ connected: false });

/** Whether the live connection to the server is up. */
export function useLiveConnection(): { connected: boolean } {
    return useContext(LiveContext);
}
