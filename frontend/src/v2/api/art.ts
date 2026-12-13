/**
 * Artwork and collections for the library (`/api/art`), under readable names.
 * Engram writes the files beside the media; Jellyfin and Plex read them on their
 * next scan (see docs/art-and-collections.md).
 */
import './queries';
import {
    artTargetForJobApiArtForJobJobIdGetOptions,
    getArtItemApiArtItemsKindFolderGetOptions,
    getArtItemApiArtItemsKindFolderGetQueryKey,
    listArtItemsApiArtItemsGetOptions,
    listArtItemsApiArtItemsGetQueryKey,
    listCollectionsApiArtCollectionsGetOptions,
    listCollectionsApiArtCollectionsGetQueryKey,
} from './generated/@tanstack/react-query.gen';
import {
    clearArtApiArtItemsKindFolderSlotsSlotDelete,
    removeCollectionApiArtCollectionsCollectionIdDelete,
    removeMovieCollectionApiArtItemsMovieFolderCollectionDelete,
    writeMovieCollectionApiArtItemsMovieFolderCollectionPut,
    setArtFromUrlApiArtItemsKindFolderSlotsSlotPut,
    uploadArtApiArtItemsKindFolderSlotsSlotUploadPut,
    validateFanartApiArtValidateFanartPost,
    writeCollectionApiArtCollectionsCollectionIdPut,
} from './generated/sdk.gen';
import type { ArtCandidate, ArtItemSummary } from './generated/types.gen';

export type {
    ArtCandidate,
    ArtItemDetail,
    ArtItemSummary,
    ArtLibraryResponse,
    CollectionPart,
    CollectionSummary,
    CollectionsResponse,
    CurrentArt,
    SlotInfo,
} from './generated/types.gen';

export type ArtKind = ArtItemSummary['kind'];
export type ArtSlot = ArtCandidate['slot'];

/** Every movie and show folder with which art it has. Kept a minute: walking a network share is not free. */
export const artLibraryQuery = () => ({ ...listArtItemsApiArtItemsGetOptions(), staleTime: 60_000 });
export const artLibraryKey = () => listArtItemsApiArtItemsGetQueryKey();

/** One item's current art and every source's candidates. */
export const artItemQuery = (kind: ArtKind, folder: string) => ({
    ...getArtItemApiArtItemsKindFolderGetOptions({ path: { kind, folder } }),
    staleTime: 60_000,
});
export const artItemKey = (kind: ArtKind, folder: string) =>
    getArtItemApiArtItemsKindFolderGetQueryKey({ path: { kind, folder } });

/** Collections with a movie in the library. The first load looks every movie up on TMDB. */
export const collectionsQuery = () => ({ ...listCollectionsApiArtCollectionsGetOptions(), staleTime: 5 * 60_000 });
export const collectionsKey = () => listCollectionsApiArtCollectionsGetQueryKey();

/** The library item a finished disc added to; a 404 means none. */
export const artTargetQuery = (jobId: number) => ({
    ...artTargetForJobApiArtForJobJobIdGetOptions({ path: { job_id: jobId } }),
    retry: false,
    staleTime: 5 * 60_000,
});

interface SlotTarget {
    kind: ArtKind;
    folder: string;
    slot: ArtSlot;
    season?: number | null;
}

/** Set a slot from a candidate (with its source) or a pasted link (no source). */
export async function setArtFromUrl(target: SlotTarget, url: string, source?: 'tmdb' | 'fanart') {
    const { kind, folder, slot, season } = target;
    const { data } = await setArtFromUrlApiArtItemsKindFolderSlotsSlotPut({
        path: { kind, folder, slot },
        body: { url, source: source ?? null, season: season ?? null },
        throwOnError: true,
    });
    return data;
}

/** Set a slot from a JPEG or PNG file the user picked. */
export async function uploadArt(target: SlotTarget, file: File) {
    const { kind, folder, slot, season } = target;
    const type = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
    const { data } = await uploadArtApiArtItemsKindFolderSlotsSlotUploadPut({
        path: { kind, folder, slot },
        query: season != null ? { season } : undefined,
        body: file,
        headers: { 'Content-Type': type },
        throwOnError: true,
    });
    return data;
}

export async function clearArt(target: SlotTarget) {
    const { kind, folder, slot, season } = target;
    const { data } = await clearArtApiArtItemsKindFolderSlotsSlotDelete({
        path: { kind, folder, slot },
        query: season != null ? { season } : undefined,
        throwOnError: true,
    });
    return data;
}

export async function writeCollection(collectionId: number) {
    const { data } = await writeCollectionApiArtCollectionsCollectionIdPut({
        path: { collection_id: collectionId },
        throwOnError: true,
    });
    return data;
}

export async function removeCollection(collectionId: number) {
    const { data } = await removeCollectionApiArtCollectionsCollectionIdDelete({
        path: { collection_id: collectionId },
        throwOnError: true,
    });
    return data;
}

export async function writeMovieCollection(folder: string) {
    const { data } = await writeMovieCollectionApiArtItemsMovieFolderCollectionPut({
        path: { folder },
        throwOnError: true,
    });
    return data;
}

export async function removeMovieCollection(folder: string) {
    const { data } = await removeMovieCollectionApiArtItemsMovieFolderCollectionDelete({
        path: { folder },
        throwOnError: true,
    });
    return data;
}

/** Blank key: the server tests the saved one. */
export const checkFanart = async (apiKey: string) =>
    (await validateFanartApiArtValidateFanartPost({ body: { api_key: apiKey }, throwOnError: true })).data;

export const SLOT_LABELS: Record<ArtSlot, string> = {
    poster: 'Poster',
    backdrop: 'Backdrop',
    logo: 'Logo',
    banner: 'Banner',
    thumb: 'Thumb',
    clearart: 'Clear art',
    disc: 'Disc',
    season: 'Season poster',
};

export const SOURCE_LABELS: Record<string, string> = { tmdb: 'TMDB', fanart: 'fanart.tv' };
