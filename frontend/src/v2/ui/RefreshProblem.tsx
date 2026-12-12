import { useQueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { errorText } from '../api/queries';

/**
 * Says so when the server couldn't be asked for the current state. The screen
 * keeps showing its last copy; this line is the only thing that changes.
 */
export function RefreshProblem() {
    const queryClient = useQueryClient();
    const cache = queryClient.getQueryCache();
    const reason = useSyncExternalStore(
        (onChange) => cache.subscribe(onChange),
        () => {
            const failed = cache
                .getAll()
                .find((query) => query.state.status === 'error' && query.state.data !== undefined && query.getObserversCount() > 0);
            return failed ? errorText(failed.state.error) : null;
        },
    );
    if (!reason) return null;
    return (
        <p role="status" className="mx-auto mb-4 max-w-3xl rounded-md bg-warn/10 px-3 py-1.5 text-sm break-words text-warn border border-warn/40">
            Showing the last copy. Engram couldn&apos;t be reached for an update: {reason}
        </p>
    );
}
