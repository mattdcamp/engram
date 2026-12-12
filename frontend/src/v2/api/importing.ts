/**
 * Manual import: bring in videos and disc backups already on the server's
 * disks. Browse and preview only read the disk; start creates one job per
 * (show, season) unit and per disc backup.
 *
 * All three endpoints are refused (403, with a sentence saying why) unless the
 * request comes from the machine running Engram or LAN access is on, which is
 * the normal answer behind the gateway. Screens show that sentence as is.
 */
import { queryOptions } from '@tanstack/react-query';
import { getConfigApiConfigGet, importPreviewApiImportPreviewPost, importStartApiImportStartPost } from './generated/sdk.gen';
import {
    importBrowseApiImportBrowseGetOptions,
    importBrowseApiImportBrowseGetQueryKey,
} from './generated/@tanstack/react-query.gen';
import type { ImportStartResponse } from './generated/types.gen';
import { errorText } from './queries';

export type {
    BlockedImportUnit as BlockedUnit,
    ImportBrowseEntry as BrowseEntry,
    ImportBrowseResponse as BrowseListing,
    ImportPreviewDiscImage as PreviewDiscImage,
    ImportPreviewResponse as Preview,
    ImportPreviewUnit as PreviewUnit,
} from './generated/types.gen';

export type DestinationMode = 'library' | 'in_place';

/** Where the last import was browsed from, and where it filed to: the next defaults. */
export interface ImportDefaults {
    path: string | null;
    destination: DestinationMode;
}

/** Only the two import fields of the config are kept (the rest holds masked keys). */
export const importDefaultsQuery = () =>
    queryOptions({
        queryKey: ['import', 'defaults'] as const,
        queryFn: async ({ signal }): Promise<ImportDefaults> => {
            const { data } = await getConfigApiConfigGet({ signal, throwOnError: true });
            return {
                path: data.import_watch_path || null,
                destination: data.import_destination_mode === 'in_place' ? 'in_place' : 'library',
            };
        },
    });

/**
 * One folder's listing ('' lists the drives). Always asked again when shown,
 * so an opened folder appears at once from the copy and refreshes behind it.
 * A refusal or a bad path is final: no retry.
 */
export const browseQuery = (path: string) => ({
    ...importBrowseApiImportBrowseGetOptions({ query: { path } }),
    staleTime: 0,
    retry: false,
});
export const browseKey = (path: string) => importBrowseApiImportBrowseGetQueryKey({ query: { path } });

/** What Engram found under a path: units by show and season, disc backups, warnings. Creates nothing. */
export const previewQuery = (path: string) =>
    queryOptions({
        queryKey: ['import', 'preview', path] as const,
        queryFn: async ({ signal }) => {
            const { data } = await importPreviewApiImportPreviewPost({ body: { path }, signal, throwOnError: true });
            return data;
        },
        staleTime: 0,
        retry: false,
    });

export interface StartRequest {
    paths: string[];
    destination: DestinationMode;
    /** Per path: the already-imported unit keys the user chose to import again. */
    forceKeys?: Record<string, string[]>;
}

/** What one selected path's start call came back with. */
export interface StartOutcome {
    path: string;
    jobIds: number[];
    blocked: ImportStartResponse['blocked'];
    error: string | null;
}

/**
 * Start every path in turn (one request each, so one refused path doesn't hide
 * the others' results). Never throws: a failed path carries its reason.
 */
export async function startImports({ paths, destination, forceKeys = {} }: StartRequest): Promise<StartOutcome[]> {
    const outcomes: StartOutcome[] = [];
    for (const path of paths) {
        try {
            const { data } = await importStartApiImportStartPost({
                body: { path, destination_mode: destination, force_keys: forceKeys[path] ?? [] },
                throwOnError: true,
            });
            outcomes.push({ path, jobIds: data.job_ids, blocked: data.blocked, error: null });
        } catch (error) {
            outcomes.push({ path, jobIds: [], blocked: [], error: importErrorText(error) });
        }
    }
    return outcomes;
}

/** The server's reason; a plain-text answer (e.g. from the gateway) is shown if it's short. */
export function importErrorText(error: unknown): string {
    if (typeof error === 'string' && error.trim() && error.length < 300 && !error.includes('<')) return error.trim();
    return errorText(error);
}
