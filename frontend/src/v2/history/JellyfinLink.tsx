import { useQuery } from '@tanstack/react-query';
import { jellyfinLinkQuery } from '../api/jellyfin';
import { configQuery } from '../api/settings';
import { FOCUS } from './styles';

/**
 * "Play in Jellyfin" for a disc that is in the library. Nothing at all when
 * Jellyfin isn't set up or the disc isn't in the library. While Jellyfin has
 * not scanned it in yet, `quiet` shows nothing and the full form says so in
 * muted text; never an error.
 */
export function JellyfinLink({
    jobId,
    inLibrary,
    quiet = false,
    className = '',
}: {
    jobId: number;
    /** Added to the library and identified (has a TMDB id). */
    inLibrary: boolean;
    quiet?: boolean;
    className?: string;
}) {
    const { data: config } = useQuery(configQuery());
    const ready = inLibrary && Boolean(config?.jellyfin_configured);
    const { data } = useQuery({ ...jellyfinLinkQuery(jobId), enabled: ready });
    if (!ready || !data?.configured) return null;
    if (data.found && data.url) {
        return (
            <a
                href={data.url}
                target="_blank"
                rel="noreferrer"
                className={`rounded text-accent underline-offset-2 hover:underline ${FOCUS} ${className}`}
            >
                Play in Jellyfin
            </a>
        );
    }
    if (quiet) return null;
    return <span className={`text-faint ${className}`}>Not in Jellyfin yet</span>;
}
