import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { errorText } from '../api/queries';
import { activeSetKey, finishSetMutation, setKey, setsKey, type BoxSet } from '../api/sets';
import type { Command } from '../commands/types';

/** After a set starts, finishes or takes a disc: refetch what shows sets. */
export function refreshSets(queryClient: QueryClient, setId?: number): void {
    void queryClient.invalidateQueries({ queryKey: activeSetKey() });
    void queryClient.invalidateQueries({ queryKey: setsKey() });
    if (setId != null) void queryClient.invalidateQueries({ queryKey: setKey(setId) });
}

/** "Finish the set" as a command, for the Home panel and the set's page. */
export function useFinishSet(set: Pick<BoxSet, 'id' | 'active'> | null | undefined): {
    command: Command;
    error: string | null;
} {
    const queryClient = useQueryClient();
    const finish = useMutation({ ...finishSetMutation(), onSuccess: () => refreshSets(queryClient, set?.id) });
    return {
        command: {
            id: 'set.finish',
            name: 'Finish the set',
            section: 'Set',
            keywords: 'box set done end stop',
            enabled: !!set?.active,
            busy: finish.isPending,
            perform: () => {
                if (set) finish.mutate({ path: { set_id: set.id } });
            },
        },
        error: finish.error ? errorText(finish.error) : null,
    };
}
