"""Preview a ripped track in the page: probe, stills for scrubbing, a muted low-res stream.

Same file resolution and the same gate as the external-player endpoint
(``GET /api/jobs/{job_id}/titles/{title_id}/media`` in ``routes.py``): paths come
from the database only, must sit inside the configured roots, and the caller
must be on the host or (when the owner allowed it) the LAN.

Every FFmpeg run is an argument list through ``asyncio.create_subprocess_exec``
(no shell, no blocking), bounded in number and time. See
``app.core.track_preview`` for the arguments and limits.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.guards import require_localhost_or_lan
from app.api.routes import _resolve_title_media_path, get_job_or_404
from app.core import track_preview as tp
from app.database import get_session
from app.models.disc_job import DiscJob

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/api",
    tags=["v2"],
    dependencies=[Depends(require_localhost_or_lan)],
)

NO_FFMPEG = (
    "FFmpeg is not installed or could not be found. Set its path in Settings to preview tracks."
)


class PreviewChapter(BaseModel):
    index: int
    start_seconds: float
    title: str | None = None


class PreviewInfoResponse(BaseModel):
    duration_seconds: float
    chapters: list[PreviewChapter]
    width: int | None
    height: int | None
    can_preview: bool
    #: Why the track can't be previewed, in words (None when it can).
    reason: str | None = None
    #: Changes when the file does; frame URLs carry it so a re-rip is not served stale stills.
    version: str


# Module state: the limits are per process, which is the whole app.
_info_cache = tp.InfoCache()
_frame_cache = tp.FrameCache(tp.default_frame_cache_dir())
_frame_slots = asyncio.Semaphore(tp.MAX_FRAME_JOBS)
_stream_slots = tp.StreamSlots(tp.MAX_STREAMS)


def reset_state_for_tests(frame_cache_dir: Path | None = None) -> None:
    """Fresh caches and limits (tests run each case on its own event loop)."""
    global _frame_cache, _frame_slots, _stream_slots
    _info_cache.clear()
    _frame_cache = tp.FrameCache(frame_cache_dir or tp.default_frame_cache_dir())
    _frame_slots = asyncio.Semaphore(tp.MAX_FRAME_JOBS)
    _stream_slots = tp.StreamSlots(tp.MAX_STREAMS)


async def _tools() -> tp.Tools:
    from app.services.config_service import get_config

    try:
        config = await get_config()
        configured = getattr(config, "ffmpeg_path", None)
    except Exception:  # noqa: BLE001 — a config read failure just means "use PATH"
        configured = None
    return await asyncio.to_thread(tp.locate_tools, configured)


async def _resolve(job: DiscJob, title_id: int, session: AsyncSession) -> tuple[Path, str]:
    path = await _resolve_title_media_path(job, title_id, session)
    try:
        version = await asyncio.to_thread(tp.file_version, path)
    except OSError:
        raise HTTPException(
            status_code=404, detail="The file for this track is no longer on disk"
        ) from None
    return path, version


async def _probe(path: Path, version: str, tools: tp.Tools) -> tp.PreviewInfo:
    """The file's duration, chapters and size: from the cache, ffprobe, or ``ffmpeg -i``."""
    cached = _info_cache.get(path, version)
    if cached is not None:
        return cached
    if tools.ffmpeg is None and tools.ffprobe is None:
        return tp.PreviewInfo(0.0, None, None, can_preview=False, reason=NO_FFMPEG)
    try:
        if tools.ffprobe:
            code, out, err = await tp.run_capture(
                tp.build_ffprobe_args(tools.ffprobe, path), tp.PROBE_TIMEOUT
            )
            if code != 0:
                logger.info(
                    "ffprobe failed for %s: %s", path.name, err.decode(errors="replace")[-300:]
                )
                info = tp.PreviewInfo(
                    0.0, None, None, can_preview=False, reason="FFmpeg could not read this file."
                )
            else:
                info = tp.parse_ffprobe_json(out.decode("utf-8", errors="replace"))
        else:
            # `ffmpeg -i` with no output exits 1 by design; the details are on stderr.
            assert tools.ffmpeg is not None
            _code, _out, err = await tp.run_capture(
                tp.build_ffmpeg_probe_args(tools.ffmpeg, path), tp.PROBE_TIMEOUT
            )
            info = tp.parse_ffmpeg_banner(err.decode("utf-8", errors="replace"))
    except TimeoutError:
        # Not cached: a slow disk may answer next time.
        return tp.PreviewInfo(
            0.0, None, None, can_preview=False, reason="Reading this file took too long."
        )
    except (OSError, ValueError) as e:
        logger.warning("Could not probe %s: %s", path.name, e)
        return tp.PreviewInfo(
            0.0, None, None, can_preview=False, reason="FFmpeg could not read this file."
        )
    if info.can_preview and tools.ffmpeg is None:
        info = tp.PreviewInfo(
            info.duration_seconds,
            info.width,
            info.height,
            info.chapters,
            can_preview=False,
            reason=NO_FFMPEG,
        )
    _info_cache.put(path, version, info)
    return info


@router.get(
    "/jobs/{job_id}/titles/{title_id}/preview/info",
    response_model=PreviewInfoResponse,
)
async def get_track_preview_info(
    title_id: int,
    job: Annotated[DiscJob, Depends(get_job_or_404)],
    session: Annotated[AsyncSession, Depends(get_session)],
) -> PreviewInfoResponse:
    """How long the track is, where its chapters start, its shown size, and if it can be previewed."""
    path, version = await _resolve(job, title_id, session)
    info = await _probe(path, version, await _tools())
    return PreviewInfoResponse(
        duration_seconds=info.duration_seconds,
        chapters=[
            PreviewChapter(index=c.index, start_seconds=c.start_seconds, title=c.title)
            for c in info.chapters
        ],
        width=info.width,
        height=info.height,
        can_preview=info.can_preview,
        reason=info.reason,
        version=version,
    )


async def _require_previewable(job: DiscJob, title_id: int, session: AsyncSession):
    path, version = await _resolve(job, title_id, session)
    tools = await _tools()
    if tools.ffmpeg is None:
        raise HTTPException(status_code=503, detail=NO_FFMPEG)
    info = await _probe(path, version, tools)
    if not info.can_preview:
        raise HTTPException(status_code=422, detail=info.reason or "This track can't be previewed.")
    return path, version, tools.ffmpeg, info


FRAME_CACHE_CONTROL = "private, max-age=31536000, immutable"


@router.get(
    "/jobs/{job_id}/titles/{title_id}/preview/frame",
    response_class=Response,
    responses={200: {"content": {"image/jpeg": {}}, "description": "One JPEG still"}},
)
async def get_track_preview_frame(
    request: Request,
    title_id: int,
    job: Annotated[DiscJob, Depends(get_job_or_404)],
    session: Annotated[AsyncSession, Depends(get_session)],
    t: Annotated[float, Query(description="Seconds into the track (snapped to 2 s)")] = 0.0,
    w: Annotated[
        int, Query(description="Width in pixels (snapped to 160..1280)")
    ] = tp.FRAME_WIDTH_DEFAULT,
    v: Annotated[
        str | None, Query(max_length=64, description="The info's version (cache-buster)")
    ] = None,
) -> Response:
    """One still at ``t``, ``w`` wide. Cached on disk and in the browser."""
    path, version, ffmpeg, info = await _require_previewable(job, title_id, session)
    await session.close()  # hand the DB connection back while FFmpeg works
    seconds = tp.quantize_seconds(t, info.duration_seconds)
    width = tp.clamp_width(w)
    key = tp.frame_cache_key(path, version, seconds, width)
    etag = f'"{key[:32]}"'
    headers = {"Cache-Control": FRAME_CACHE_CONTROL, "ETag": etag}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)

    cache = _frame_cache
    data = await asyncio.to_thread(cache.read, key)
    if data is None:
        try:
            await asyncio.wait_for(_frame_slots.acquire(), timeout=tp.FRAME_QUEUE_TIMEOUT)
        except TimeoutError:
            raise HTTPException(
                status_code=503, detail="Busy making other stills; try again"
            ) from None
        try:
            # Another request may have made this very still while we waited.
            data = await asyncio.to_thread(cache.read, key)
            if data is None:
                try:
                    code, data, err = await tp.run_capture(
                        tp.build_frame_args(ffmpeg, path, seconds, width), tp.FRAME_TIMEOUT
                    )
                except TimeoutError:
                    raise HTTPException(
                        status_code=504, detail="Making this still took too long"
                    ) from None
                except OSError as e:
                    logger.warning("Could not run FFmpeg for a still: %s", e)
                    raise HTTPException(status_code=503, detail=NO_FFMPEG) from None
                if code != 0 or not data:
                    logger.info(
                        "No still at %.1fs of %s: %s",
                        seconds,
                        path.name,
                        err.decode(errors="replace")[-300:],
                    )
                    raise HTTPException(status_code=404, detail="There is no picture at that time")
                try:
                    await asyncio.to_thread(cache.write, key, data)
                except OSError as e:  # a full temp disk must not break previews
                    logger.warning("Could not cache a preview still: %s", e)
        finally:
            _frame_slots.release()
    return Response(content=data, media_type="image/jpeg", headers=headers)


class _TranscodeResponse(StreamingResponse):
    """A StreamingResponse that always ends its transcode.

    The body generator's ``finally`` covers a normal end and a disconnect while
    streaming; this covers the response being torn down before the body ever
    started (e.g. the client went away right after the request).
    """

    def __init__(self, stream: tp.StreamSession, **kwargs) -> None:
        super().__init__(stream.chunks(), **kwargs)
        self._stream = stream

    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            with contextlib.suppress(Exception):
                await self._stream.close()


@router.get(
    "/jobs/{job_id}/titles/{title_id}/preview/stream",
    response_class=StreamingResponse,
    responses={
        200: {
            "content": {"video/mp4": {}},
            "description": "Fragmented MP4, H.264 480p + AAC stereo",
        },
        429: {"description": "Too many previews playing"},
    },
)
async def get_track_preview_stream(
    title_id: int,
    job: Annotated[DiscJob, Depends(get_job_or_404)],
    session: Annotated[AsyncSession, Depends(get_session)],
    start: Annotated[float, Query(description="Seconds into the track to start from")] = 0.0,
) -> StreamingResponse:
    """Play the track from ``start`` as a low-res MP4 made on the fly. Its clock starts at 0."""
    path, _version, ffmpeg, info = await _require_previewable(job, title_id, session)
    await session.close()  # a stream can run for an hour; don't hold a DB connection
    begin = tp.clamp_seconds(start, info.duration_seconds)

    slots = _stream_slots
    if not slots.try_acquire():
        raise HTTPException(
            status_code=429,
            detail=f"{slots.limit} previews are already playing. Stop one and try again.",
        )
    try:
        proc = await asyncio.create_subprocess_exec(
            *tp.build_stream_args(ffmpeg, path, begin),
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            **tp.spawn_kwargs(),
        )
    except OSError as e:
        slots.release()
        logger.warning("Could not start FFmpeg for a preview stream: %s", e)
        raise HTTPException(status_code=503, detail=NO_FFMPEG) from None
    except BaseException:
        slots.release()
        raise

    return _TranscodeResponse(
        tp.StreamSession(proc, slots),
        media_type="video/mp4",
        headers={"Cache-Control": "no-store", "X-Preview-Start": f"{begin:.3f}"},
    )
