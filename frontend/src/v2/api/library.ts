/**
 * The library gaps view: per TV show in the library, the episodes present, the
 * ones missing, and the discs Engram has seen holding them. The server walks
 * the library (a network share, so it can be slow) and keeps the answer for a
 * few minutes; `refreshLibraryGaps` asks it to walk again.
 */
// Sets the client's base URL, which is part of every query key.
import './queries';
import type { QueryClient } from '@tanstack/react-query';
import {
    getLibraryGapsApiLibraryGapsGetOptions,
    getLibraryGapsApiLibraryGapsGetQueryKey,
} from './generated/@tanstack/react-query.gen';
import { getLibraryGapsApiLibraryGapsGet } from './generated/sdk.gen';

export type {
    DiscHintResponse as DiscHint,
    LibraryGapsResponse as LibraryGaps,
    MissingEpisodeResponse as MissingEpisode,
    SeasonGapsResponse as SeasonGaps,
    ShowGapsResponse as ShowGaps,
} from './generated/types.gen';

export const libraryGapsQuery = () => getLibraryGapsApiLibraryGapsGetOptions();
export const libraryGapsKey = () => getLibraryGapsApiLibraryGapsGetQueryKey();

/** Walk the library again now (not the server's kept answer) and show the result. */
export async function refreshLibraryGaps(queryClient: QueryClient): Promise<void> {
    const { data } = await getLibraryGapsApiLibraryGapsGet({ query: { refresh: true }, throwOnError: true });
    queryClient.setQueryData(libraryGapsKey(), data);
}
