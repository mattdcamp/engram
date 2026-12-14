/**
 * Links for a media player (VLC, mpv) to one ripped track: its stream URL and
 * a one-entry playlist. With Engram's sign-in on they carry a token for that
 * track alone that lasts 12 hours (when an admin has turned Media player links
 * on); with sign-in off they are the plain addresses. Never kept in the local
 * copy: the URLs may carry a token.
 */
import './queries'; // sets the client's base URL
import { titlePlayLinkApiJobsJobIdTitlesTitleIdPlayLinkGetOptions } from './generated/@tanstack/react-query.gen';

export type { PlayLinkResponse as PlayLink } from './generated/types.gen';

/** Whether links can be had for this track, and a fresh pair of them. */
export const playLinkQuery = (jobId: number, titleId: number) => ({
    ...titlePlayLinkApiJobsJobIdTitlesTitleIdPlayLinkGetOptions({ path: { job_id: jobId, title_id: titleId } }),
    staleTime: 60_000,
    retry: false,
    meta: { localCopy: false },
});
