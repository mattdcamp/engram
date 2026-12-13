/**
 * Where a finished disc is in Jellyfin. The server looks it up (so the
 * Jellyfin key never reaches the browser) and answers `configured`, `found`
 * and the link.
 */
// Sets the client's base URL, which is part of every query key.
import './queries';
import { getJobJellyfinLinkApiJobsJobIdJellyfinGetOptions } from './generated/@tanstack/react-query.gen';

export type { JellyfinLinkResponse as JellyfinLink } from './generated/types.gen';

/** Kept a few minutes: a disc just added shows up once Jellyfin has scanned it. */
export const jellyfinLinkQuery = (jobId: number) => ({
    ...getJobJellyfinLinkApiJobsJobIdJellyfinGetOptions({ path: { job_id: jobId } }),
    staleTime: 2 * 60_000,
    retry: false,
});
