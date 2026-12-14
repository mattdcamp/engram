import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { errorText } from '../api/queries';
import { previewFrameUrl, previewInfoQuery, previewStreamUrl, type PreviewChapter } from '../api/preview';
import { clock } from '../format';
import { PlayerLinks } from './PlayerLinks';

/** Stills are asked for at most this often while dragging. */
const FRAME_THROTTLE_MS = 150;
/** After a scrub during playback, the stream restarts once the bar has been still this long. */
const RESTART_DELAY_MS = 350;
/** Arrow keys move this far; with Shift (or Page Up/Down), a minute. */
const KEY_STEP_SECONDS = 10;
const BIG_STEP_SECONDS = 60;
/** Still width asked of the server (it snaps to 160..1280). Sharp enough for a row on desktop and phone. */
const FRAME_WIDTH = 640;

const focusRing = 'focus:outline-none focus-visible:ring-2 focus-visible:ring-accent';

/** `value`, but changing at most once every `ms` (the last change always lands). */
function useThrottled<T>(value: T, ms: number): T {
    const [throttled, setThrottled] = useState(value);
    const lastRun = useRef(0);
    useEffect(() => {
        const wait = Math.max(0, lastRun.current + ms - Date.now());
        const id = setTimeout(() => {
            lastRun.current = Date.now();
            setThrottled(value);
        }, wait);
        return () => clearTimeout(id);
    }, [value, ms]);
    return throttled;
}

/** The chapter to jump to from `position`: the next one, or the previous one (or this one's start, if well into it). */
function chapterTarget(chapters: PreviewChapter[], position: number, direction: 1 | -1): number | null {
    if (direction === 1) return chapters.find((c) => c.start_seconds > position + 0.5)?.start_seconds ?? null;
    const before = chapters.filter((c) => c.start_seconds < position - 2);
    return before.length ? before[before.length - 1].start_seconds : null;
}

function Icon({ path }: { path: string }) {
    return (
        <svg viewBox="0 0 24 24" className="size-5" fill="currentColor" aria-hidden>
            <path d={path} />
        </svg>
    );
}

const ICONS = {
    play: 'M8 5.14v13.72a1 1 0 0 0 1.5.86l11-6.86a1 1 0 0 0 0-1.72l-11-6.86A1 1 0 0 0 8 5.14Z',
    pause: 'M7 5h3.5v14H7zM13.5 5H17v14h-3.5z',
    prev: 'M6 5h2v14H6zM20 6.2v11.6a.8.8 0 0 1-1.25.66L10.5 12.66a.8.8 0 0 1 0-1.32l8.25-5.8A.8.8 0 0 1 20 6.2Z',
    next: 'M16 5h2v14h-2zM4 6.2v11.6a.8.8 0 0 0 1.25.66l8.25-5.8a.8.8 0 0 0 0-1.32L5.25 5.54A.8.8 0 0 0 4 6.2Z',
    muted: 'M4 9v6h4l5 5V4L8 9H4Zm12.6 3 2.7-2.7-1.4-1.4-2.7 2.7-2.7-2.7-1.4 1.4 2.7 2.7-2.7 2.7 1.4 1.4 2.7-2.7 2.7 2.7 1.4-1.4-2.7-2.7Z',
    sound: 'M4 9v6h4l5 5V4L8 9H4Zm11.5 3A4.5 4.5 0 0 0 13 8v8a4.5 4.5 0 0 0 2.5-4Zm-2.5-9v2.06a7 7 0 0 1 0 13.88V21a9 9 0 0 0 0-18Z',
};

function ControlButton({
    label,
    icon,
    onClick,
    disabled,
}: {
    label: string;
    icon: keyof typeof ICONS;
    onClick: () => void;
    disabled?: boolean;
}) {
    return (
        <button
            type="button"
            aria-label={label}
            title={label}
            onClick={onClick}
            disabled={disabled}
            className={`grid size-9 shrink-0 place-items-center rounded-md text-ink hover:bg-raised disabled:cursor-not-allowed disabled:opacity-40 ${focusRing}`}
        >
            <Icon path={ICONS[icon]} />
        </button>
    );
}

/**
 * The playing stream. A <video> taken out of the page can keep downloading,
 * which would keep the server's transcode (and one of its two stream slots)
 * busy, so on unmount it drops its source: the request is aborted and FFmpeg stops.
 */
function StreamVideo({
    videoRef,
    ...props
}: { videoRef: RefObject<HTMLVideoElement | null> } & ComponentProps<'video'>) {
    useEffect(() => {
        const el = videoRef.current;
        return () => {
            if (!el) return;
            el.pause();
            el.removeAttribute('src');
            el.load();
        };
    }, [videoRef]);
    return <video ref={videoRef} {...props} />;
}

function Panel({ children, tone = 'text-muted' }: { children: ReactNode; tone?: string }) {
    return (
        <div className={`grid aspect-video w-full place-items-center rounded-md bg-raised p-3 text-center text-sm border border-line ${tone}`}>
            <div>{children}</div>
        </div>
    );
}

/**
 * Look at a ripped track in the page: scrub through stills, jump between
 * chapters, play a muted low-res copy. Everything is made by the server's
 * FFmpeg, so it works for the disc codecs browsers can't play.
 */
export function TrackPreview({
    jobId,
    titleId,
    durationSeconds,
}: {
    jobId: number;
    titleId: number;
    durationSeconds: number;
}) {
    const info = useQuery(previewInfoQuery(jobId, titleId));
    const [position, setPosition] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [streamStart, setStreamStart] = useState(0);
    // Bumped on every (re)start, so even a restart at the same time gets a fresh stream.
    const [streamRun, setStreamRun] = useState(0);
    const [seekTarget, setSeekTarget] = useState<number | null>(null);
    const [muted, setMuted] = useState(true);
    const [shownFrame, setShownFrame] = useState<string | null>(null);
    const [failedFrame, setFailedFrame] = useState<string | null>(null);
    const [playError, setPlayError] = useState<string | null>(null);
    const videoRef = useRef<HTMLVideoElement>(null);

    const requestedTime = useThrottled(position, FRAME_THROTTLE_MS);

    // A scrub while playing restarts the stream there once the bar settles, so
    // a drag across the track starts one transcode, not one per pixel.
    useEffect(() => {
        if (seekTarget === null) return;
        const id = setTimeout(() => {
            setStreamStart(seekTarget);
            setStreamRun((n) => n + 1);
            setSeekTarget(null);
        }, RESTART_DELAY_MS);
        return () => clearTimeout(id);
    }, [seekTarget]);

    if (info.isPending) {
        return (
            <div role="status" className="w-full">
                <Panel>Loading preview…</Panel>
            </div>
        );
    }
    if (info.isError) {
        return (
            <div role="alert" className="w-full">
                <Panel tone="text-bad">
                    <p>Couldn't load the preview. {errorText(info.error)}</p>
                    <button
                        type="button"
                        onClick={() => void info.refetch()}
                        className={`mt-2 rounded-md border border-line bg-surface px-3 py-1 text-xs font-medium text-ink hover:bg-raised ${focusRing}`}
                    >
                        Try again
                    </button>
                </Panel>
            </div>
        );
    }
    const data = info.data;
    if (!data.can_preview) {
        // The file is there (the info answered), so a media player may still play it.
        return (
            <div className="w-full space-y-2">
                <div role="status">
                    <Panel tone="text-warn">
                        <p className="font-medium">Can't preview this track</p>
                        {data.reason && <p className="mt-1 text-muted">{data.reason}</p>}
                    </Panel>
                </div>
                <PlayerLinks jobId={jobId} titleId={titleId} />
            </div>
        );
    }

    const duration = data.duration_seconds > 0 ? data.duration_seconds : durationSeconds;
    const lastSecond = Math.max(0, Math.floor(duration) - 1);
    const chapters = data.chapters;
    const aspect = data.width && data.height ? `${data.width} / ${data.height}` : '16 / 9';
    const wantedFrame = previewFrameUrl(jobId, titleId, requestedTime, { width: FRAME_WIDTH, version: data.version });
    const showVideo = playing && seekTarget === null;
    const prevChapter = chapterTarget(chapters, position, -1);
    const nextChapter = chapterTarget(chapters, position, 1);

    function moveTo(seconds: number, { restartNow = false } = {}) {
        const t = Math.min(lastSecond, Math.max(0, seconds));
        setPosition(t);
        if (!playing) return;
        if (restartNow) {
            setSeekTarget(null);
            setStreamStart(t);
            setStreamRun((n) => n + 1);
        } else {
            setSeekTarget(t);
        }
    }

    function play() {
        setPlayError(null);
        setMuted(true); // every play starts muted
        setSeekTarget(null);
        setStreamStart(position);
        setStreamRun((n) => n + 1);
        setPlaying(true);
    }

    function pause() {
        const video = videoRef.current;
        if (video && seekTarget === null) setPosition(Math.min(lastSecond, streamStart + video.currentTime));
        setSeekTarget(null);
        setPlaying(false);
    }

    function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
        const big = e.shiftKey ? BIG_STEP_SECONDS : KEY_STEP_SECONDS;
        const moves: Record<string, number> = {
            ArrowRight: position + big,
            ArrowUp: position + big,
            ArrowLeft: position - big,
            ArrowDown: position - big,
            PageUp: position + BIG_STEP_SECONDS,
            PageDown: position - BIG_STEP_SECONDS,
            Home: 0,
            End: lastSecond,
        };
        if (!(e.key in moves)) return;
        e.preventDefault();
        moveTo(moves[e.key]);
    }

    return (
        <div className="w-full min-w-0 space-y-2">
            <div
                className="relative w-full overflow-hidden rounded-md bg-black border border-line"
                style={{ aspectRatio: aspect }}
            >
                {showVideo ? (
                    <StreamVideo
                        key={streamRun}
                        videoRef={videoRef}
                        src={previewStreamUrl(jobId, titleId, streamStart)}
                        muted={muted}
                        playsInline
                        autoPlay
                        onTimeUpdate={(e) => setPosition(Math.min(lastSecond, streamStart + e.currentTarget.currentTime))}
                        onEnded={() => setPlaying(false)}
                        onError={() => {
                            setPlaying(false);
                            setPlayError(
                                "Couldn't play this track. Two previews may already be playing; stop one and try again.",
                            );
                        }}
                        className="size-full object-contain"
                        aria-label={`Track playing from ${clock(streamStart)}`}
                    />
                ) : (
                    <>
                        {shownFrame && (
                            <img
                                src={shownFrame}
                                alt={`Still at ${clock(requestedTime)}`}
                                className="size-full object-contain"
                                data-frame="shown"
                            />
                        )}
                        {/* Loads the wanted still off screen; the shown one stays until it arrives. */}
                        <img
                            src={wantedFrame}
                            alt=""
                            hidden
                            data-frame="pending"
                            onLoad={() => {
                                setShownFrame(wantedFrame);
                                setFailedFrame(null);
                            }}
                            onError={() => setFailedFrame(wantedFrame)}
                        />
                        {!shownFrame && failedFrame !== wantedFrame && (
                            <span role="status" className="absolute inset-0 grid place-items-center text-sm text-faint">
                                Loading still…
                            </span>
                        )}
                        {failedFrame === wantedFrame && (
                            <span className="absolute inset-x-0 bottom-0 bg-black/60 px-3 py-1.5 text-center text-xs text-white">
                                No picture at {clock(requestedTime)}
                            </span>
                        )}
                    </>
                )}
            </div>

            <div className="relative h-6">
                {/* Chapter ticks sit under the bar's track, so they never take a tap. */}
                <div className="pointer-events-none absolute inset-x-2 top-1/2 h-3 -translate-y-1/2" aria-hidden>
                    {chapters
                        .filter((c) => c.start_seconds > 0)
                        .map((c) => (
                            <span
                                key={c.index}
                                data-chapter={c.index}
                                className="absolute top-0 h-full w-px bg-faint"
                                style={{ left: `${(c.start_seconds / duration) * 100}%` }}
                            />
                        ))}
                </div>
                <input
                    type="range"
                    min={0}
                    max={lastSecond}
                    step={1}
                    value={Math.round(position)}
                    onChange={(e) => moveTo(Number(e.currentTarget.value))}
                    onKeyDown={onKeyDown}
                    aria-label="Position in track"
                    aria-valuetext={`${clock(position)} of ${clock(duration)}`}
                    className={`relative h-6 w-full cursor-pointer rounded-full bg-transparent accent-[var(--color-accent)] ${focusRing}`}
                />
            </div>

            <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
                {playing ? (
                    <ControlButton label="Pause" icon="pause" onClick={pause} />
                ) : (
                    <ControlButton label="Play" icon="play" onClick={play} />
                )}
                {playing && (
                    <ControlButton
                        label={muted ? 'Unmute' : 'Mute'}
                        icon={muted ? 'muted' : 'sound'}
                        onClick={() => setMuted(!muted)}
                    />
                )}
                {chapters.length > 1 && (
                    <>
                        <ControlButton
                            label="Previous chapter"
                            icon="prev"
                            disabled={prevChapter === null}
                            onClick={() => prevChapter !== null && moveTo(prevChapter, { restartNow: true })}
                        />
                        <ControlButton
                            label="Next chapter"
                            icon="next"
                            disabled={nextChapter === null}
                            onClick={() => nextChapter !== null && moveTo(nextChapter, { restartNow: true })}
                        />
                    </>
                )}
                <span className="ml-auto text-sm text-muted tabular-nums" aria-live="off">
                    <span className="text-ink">{clock(position)}</span> / {clock(duration)}
                </span>
            </div>
            {playError && (
                <p role="alert" className="text-sm text-bad">
                    {playError}
                </p>
            )}
            <PlayerLinks jobId={jobId} titleId={titleId} />
        </div>
    );
}
