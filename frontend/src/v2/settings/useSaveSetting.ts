import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import {
    SECRET_FIELDS,
    configBody,
    configKey,
    saveConfig,
    type Config,
    type ConfigUpdate,
} from '../api/settings';

const SECRETS = new Set<string>(SECRET_FIELDS);

/**
 * Saves one setting (or a few that change together) on its own.
 *
 * The new value shows at once; a refused save puts the old value back and
 * keeps the server's reason in `error`. Credentials are never written into
 * the cache, only "set". Each field has its own instance, so its "Saved" or
 * error belongs to it alone.
 */
export function useSaveSetting() {
    const queryClient = useQueryClient();
    const mutation = useMutation({
        mutationFn: async (changes: ConfigUpdate) => {
            const current = queryClient.getQueryData<Config>(configKey());
            if (!current) throw new Error('Settings are still loading.');
            return saveConfig(configBody(current, changes));
        },
        onMutate: async (changes) => {
            await queryClient.cancelQueries({ queryKey: configKey() });
            const before = queryClient.getQueryData<Config>(configKey());
            const visible = Object.fromEntries(Object.entries(changes).filter(([key]) => !SECRETS.has(key)));
            queryClient.setQueryData<Config>(configKey(), (current) => current && { ...current, ...visible });
            const previous = Object.fromEntries(
                Object.keys(visible).map((key) => [key, before?.[key as keyof Config]]),
            );
            return { previous };
        },
        onError: (_error, _changes, context) => {
            queryClient.setQueryData<Config>(configKey(), (current) => current && { ...current, ...context?.previous });
        },
        onSuccess: (_result, changes) => {
            const stored = Object.fromEntries(
                Object.entries(changes)
                    .filter(([key, value]) => SECRETS.has(key) && typeof value === 'string' && value.trim())
                    .map(([key]) => [key === 'discdb_api_key' ? 'discdb_api_key_set' : key, key === 'discdb_api_key' ? true : '***']),
            );
            queryClient.setQueryData<Config>(configKey(), (current) => current && { ...current, ...stored });
            // The server tidies paths and derives a few values (tmdb_configured, ...).
            void queryClient.invalidateQueries({ queryKey: configKey() });
        },
    });

    // "Saved" fades after a moment; a restart notice stays until the next save.
    const { isSuccess, data, reset } = mutation;
    const needsRestart = Boolean(data?.restart_required?.length);
    useEffect(() => {
        if (!isSuccess || needsRestart) return;
        const timer = setTimeout(reset, 3000);
        return () => clearTimeout(timer);
    }, [isSuccess, needsRestart, reset]);

    return mutation;
}
