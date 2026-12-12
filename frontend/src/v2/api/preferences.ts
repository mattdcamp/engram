/**
 * Interface preferences, stored on the server (`/api/preferences`) so every
 * device of the install shares them. v2 keeps nothing in localStorage.
 *
 * Defaults live with the code that reads a preference: an absent key means the
 * default, so a new preference needs no migration.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import './queries';
import {
    getPreferencesApiPreferencesGetOptions,
    getPreferencesApiPreferencesGetQueryKey,
    updatePreferencesApiPreferencesPutMutation,
} from './generated/@tanstack/react-query.gen';
import type { Preferences } from './generated/types.gen';

export type { Preferences };

/** Every stored preference. They change only when this device or another saves one. */
export const preferencesQuery = () => ({
    ...getPreferencesApiPreferencesGetOptions(),
    staleTime: 5 * 60_000,
});
export const preferencesKey = () => getPreferencesApiPreferencesGetQueryKey();

/**
 * One preference, like `useState` but saved on the server.
 *
 * The new value shows at once (written into the cache before the request), and
 * if the server refuses it the old value comes back. Only this key is touched
 * either way, so two preferences saved at the same moment don't undo each other.
 */
export function usePreference<T>(key: string, defaultValue: T): [T, (value: T) => void] {
    const queryClient = useQueryClient();
    const { data } = useQuery(preferencesQuery());
    const { mutate } = useMutation({
        ...updatePreferencesApiPreferencesPutMutation(),
        onMutate: async ({ body }) => {
            await queryClient.cancelQueries({ queryKey: preferencesKey() });
            const before = queryClient.getQueryData<Preferences>(preferencesKey());
            queryClient.setQueryData<Preferences>(preferencesKey(), (current) => ({ ...current, ...body }));
            return { had: before !== undefined && key in before, previous: before?.[key] };
        },
        onError: (_error, _variables, context) => {
            queryClient.setQueryData<Preferences>(preferencesKey(), (current) => {
                const next = { ...current };
                if (context?.had) next[key] = context.previous;
                else delete next[key];
                return next;
            });
        },
    });

    const value = data && key in data ? (data[key] as T) : defaultValue;
    const setValue = (next: T) => mutate({ body: { [key]: next } });
    return [value, setValue];
}
