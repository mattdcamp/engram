/**
 * A show's disc numbering: the episode numbers its discs print, where they
 * differ from the aired numbering (see `discNumbers.ts`). Read from TMDB's
 * disc order for the show by the server; unchanged for a long time, so it is
 * asked for once and kept.
 */
// Sets the client's base URL, which is part of every query key.
import './queries';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { NO_DISC_NUMBERS, type DiscNumbers } from '../discNumbers';
import { getShowDiscNumberingApiShowsTmdbIdDiscNumberingGetOptions } from './generated/@tanstack/react-query.gen';

export const discNumberingQuery = (tmdbId: number) => ({
    ...getShowDiscNumberingApiShowsTmdbIdDiscNumberingGetOptions({ path: { tmdb_id: tmdbId } }),
    staleTime: 60 * 60_000,
});

/** The show's disc numbers; empty (so nothing is said) while loading, for no show, or when the discs agree. */
export function useDiscNumbers(tmdbId: number | null | undefined): DiscNumbers {
    const { data } = useQuery({ ...discNumberingQuery(tmdbId ?? 0), enabled: tmdbId != null });
    return useMemo(() => (data?.available ? new Map(Object.entries(data.episodes)) : NO_DISC_NUMBERS), [data]);
}
