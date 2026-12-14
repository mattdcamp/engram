import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { playLinkQuery, type PlayLink } from '../api/player';
import { errorText } from '../api/queries';

const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';
const buttonClass = `rounded-md border border-line bg-surface px-3 py-1 text-xs font-medium text-ink hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50 ${focusRing}`;

/** The path and query of an absolute URL: the playlist downloads from this same site. */
function sameSitePath(url: string): string {
    const parsed = new URL(url, window.location.origin);
    return parsed.pathname + parsed.search;
}

/**
 * "Open in player" and "Copy stream URL" for one ripped track. Each asks the
 * server for fresh links on click: with sign-in on they carry a token for this
 * track alone that lasts 12 hours, so a media player needs no sign-in. With
 * sign-in on and Media player links off there are no links, and it says where
 * to turn them on instead of showing buttons that would fail in the player.
 */
export function PlayerLinks({ jobId, titleId }: { jobId: number; titleId: number }) {
    const queryClient = useQueryClient();
    const status = useQuery(playLinkQuery(jobId, titleId));
    const [busy, setBusy] = useState<'open' | 'copy' | null>(null);
    const [copied, setCopied] = useState(false);
    const [manualUrl, setManualUrl] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const manualRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (manualUrl) manualRef.current?.select();
    }, [manualUrl]);

    async function freshLink(): Promise<PlayLink | null> {
        setError(null);
        try {
            const link = await queryClient.fetchQuery({ ...playLinkQuery(jobId, titleId), staleTime: 0 });
            return link.available ? link : null;
        } catch (e) {
            setError(errorText(e));
            return null;
        }
    }

    async function open() {
        setBusy('open');
        const link = await freshLink();
        setBusy(null);
        if (!link?.playlist_url) return;
        // A download from this same site: the browser hands the .m3u to the video player.
        const a = document.createElement('a');
        a.href = sameSitePath(link.playlist_url);
        a.download = '';
        a.rel = 'noopener';
        document.body.append(a);
        a.click();
        a.remove();
    }

    /** writeText after the fetch; refused (plain http, no permission): show it to copy by hand. */
    async function writeOrShow(url: string) {
        try {
            await navigator.clipboard.writeText(url);
            setCopied(true);
        } catch {
            setManualUrl(url);
        }
    }

    // Not async: Safari (iPhone) takes a clipboard write only when it starts
    // inside the click itself, so the ClipboardItem is handed a promise of the
    // text and the fetch finishes behind it.
    function copy() {
        setBusy('copy');
        setCopied(false);
        setManualUrl(null);
        const url = freshLink().then((link) => {
            if (!link?.stream_url) throw new Error('no link');
            return link.stream_url;
        });
        url.catch(() => {}); // the error (or the "off" line) is shown by freshLink
        const Item = globalThis.ClipboardItem;
        if (Item && navigator.clipboard?.write) {
            const blob = url.then((text) => new Blob([text], { type: 'text/plain' }));
            navigator.clipboard
                .write([new Item({ 'text/plain': blob })])
                .then(
                    () => setCopied(true),
                    async () => {
                        // The link failed (already shown), or the write was refused.
                        const text = await url.catch(() => null);
                        if (text) await writeOrShow(text);
                    },
                )
                .finally(() => setBusy(null));
            return;
        }
        url.then(writeOrShow, () => {}).finally(() => setBusy(null));
    }

    if (status.isPending) return null;
    if (status.isError) {
        return (
            <p role="alert" className="text-sm text-bad" data-testid="player-links-error">
                Couldn't get player links. {errorText(status.error)}
            </p>
        );
    }
    if (!status.data.available) {
        return (
            <p className="text-sm text-muted text-pretty" data-testid="player-links-off">
                Media player links are off. An admin can turn them on in Settings, Sign-in.
            </p>
        );
    }

    const expires = status.data.expires_at != null;
    return (
        <div className="space-y-1.5" data-testid="player-links">
            <div className="flex flex-wrap items-center gap-2">
                <button
                    type="button"
                    className={buttonClass}
                    onClick={() => void open()}
                    disabled={busy !== null}
                    aria-label="Open in player (downloads a playlist file)"
                    data-testid="player-open"
                >
                    Open in player
                </button>
                <button
                    type="button"
                    className={buttonClass}
                    onClick={copy}
                    disabled={busy !== null}
                    data-testid="player-copy"
                >
                    Copy stream URL
                </button>
                {copied && (
                    <span role="status" className="text-xs text-good">
                        Copied
                    </span>
                )}
            </div>
            {manualUrl && (
                <div className="space-y-1">
                    <label className="block text-xs text-muted" htmlFor={`player-url-${titleId}`}>
                        Couldn't copy. Select the URL and copy it yourself:
                    </label>
                    <input
                        id={`player-url-${titleId}`}
                        ref={manualRef}
                        readOnly
                        value={manualUrl}
                        onFocus={(e) => e.currentTarget.select()}
                        className={`w-full min-w-0 rounded-md border border-line bg-raised px-2 py-1 font-mono text-xs text-ink ${focusRing}`}
                        data-testid="player-url"
                    />
                </div>
            )}
            <p className="text-xs text-faint text-pretty">
                Opens the track in your video player. Nothing happened? Copy the URL and use your player's Open Network
                Stream.{expires && ' A link works for 12 hours.'}
            </p>
            {error && (
                <p role="alert" className="text-sm text-bad">
                    {error}
                </p>
            )}
        </div>
    );
}
