"""Box-set mode: start, follow and finish a set ripped disc after disc.

One set is active at a time; finished ones stay listed as history. While a set
is active, ``app.services.box_sets.identity_for_disc`` checks every new disc
against it. These routes start and finish sets, report their progress against
the library, and apply the set to a disc it held back ("Not part of <set>?").

Mutating routes are covered by the app-wide cross-site guard
(``app.api.cross_site``), as every other v2 route is.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.api.library_routes import MissingEpisodeResponse
from app.database import get_session
from app.models.box_set import BoxSet
from app.models.disc_job import DiscJob, JobState
from app.services import box_sets, library_gaps

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["v2"])

MAX_MOVIES = 50


# --- shapes --------------------------------------------------------------------------


class SetDiscResponse(BaseModel):
    """A disc ripped under the set."""

    job_id: int
    label: str = Field(description="The disc's volume label.")
    season: int | None
    disc_number: int | None
    outcome: box_sets.Outcome = Field(
        description="added: in the library. failed. review: waiting for you. working: still going."
    )
    episodes: int = Field(description="Tracks matched to an episode.")


class SetSeasonResponse(BaseModel):
    """One season of a TV set. ``status`` as in the library gaps view."""

    season_number: int
    status: str
    aired: int | None = Field(description="Episodes aired so far; null when unknown.")
    in_library: int
    missing: list[MissingEpisodeResponse] = Field(
        description="Aired episodes not in the library, with the discs known to hold them."
    )
    pending: list[int] = Field(
        description="Episodes on discs ripped under the set that aren't in the library yet."
    )
    discs: list[SetDiscResponse]
    reason: str | None


class SetMovieResponse(BaseModel):
    """One film of a movie set."""

    tmdb_id: int
    title: str
    year: int | None
    runtime: int | None = Field(description="TMDB runtime in minutes.")
    in_library: bool
    library_name: str | None = Field(description="The folder or file found in the movie library.")
    added_by_job: int | None = Field(description="The newest finished rip of this film.")
    discs: list[SetDiscResponse]


class NextDiscResponse(BaseModel):
    season: int
    disc_number: int


class BoxSetResponse(BaseModel):
    """A set, without its progress."""

    id: int
    kind: Literal["tv", "movie"]
    name: str
    tmdb_id: int | None = Field(
        description="tv: the show's TMDB id. movie: the collection's, null for a hand-picked list."
    )
    year: int | None
    poster_path: str | None
    season_first: int | None
    season_last: int | None
    movie_count: int
    started_at: datetime
    finished_at: datetime | None
    active: bool
    disc_count: int


class BoxSetDetailResponse(BoxSetResponse):
    """A set and how far through it the library is."""

    in_library: int = Field(description="Episodes (tv) or films (movie) in the library.")
    total: int | None = Field(description="Episodes aired in the range, or films in the set.")
    complete: bool = Field(description="Everything in the set is in the library.")
    next: NextDiscResponse | None = Field(description="tv: the disc most likely to come next.")
    seasons: list[SetSeasonResponse]
    movies: list[SetMovieResponse]
    library_folder: str | None = Field(description="tv: the show's folder in the TV library.")
    reason: str | None = Field(description="Why progress is partial, in words.")


class ActiveSetResponse(BaseModel):
    box_set: BoxSetDetailResponse | None = Field(description="Null when no set is active.")


class BoxSetListResponse(BaseModel):
    sets: list[BoxSetResponse] = Field(
        description="The active set first, then the rest, newest first."
    )


class StartSetMovie(BaseModel):
    tmdb_id: int
    title: str | None = None
    year: int | None = None


class StartSetRequest(BaseModel):
    """Start a set. tv: ``tmdb_id`` is the show, seasons optional. movie: ``tmdb_id``
    is a TMDB collection, or leave it out and list ``movies``."""

    kind: Literal["tv", "movie"]
    tmdb_id: int | None = None
    name: str | None = Field(default=None, max_length=200)
    season_first: int | None = Field(default=None, ge=0, le=200)
    season_last: int | None = Field(default=None, ge=0, le=200)
    movies: list[StartSetMovie] | None = Field(default=None, max_length=MAX_MOVIES)


class CollectionSearchResult(BaseModel):
    collection_id: int
    name: str
    poster_path: str | None


class CollectionSearchResponse(BaseModel):
    results: list[CollectionSearchResult]


class ApplySetResponse(BaseModel):
    job_id: int
    season: int | None


# --- helpers -------------------------------------------------------------------------


def _summary(box_set: BoxSet, disc_count: int) -> dict:
    return {
        "id": box_set.id,
        "kind": box_set.kind,
        "name": box_set.name,
        "tmdb_id": box_set.tmdb_id,
        "year": box_set.year,
        "poster_path": box_set.poster_path,
        "season_first": box_set.season_first,
        "season_last": box_set.season_last,
        "movie_count": len(box_sets.set_movies(box_set)),
        "started_at": box_set.started_at,
        "finished_at": box_set.finished_at,
        "active": box_set.finished_at is None,
        "disc_count": disc_count,
    }


def _disc(disc: box_sets.SetDisc) -> SetDiscResponse:
    return SetDiscResponse(
        job_id=disc.job_id,
        label=disc.label,
        season=disc.season,
        disc_number=disc.disc_number,
        outcome=disc.outcome,
        episodes=sum(len(v) for v in disc.episodes.values()),
    )


async def _hints(session: AsyncSession, box_set: BoxSet) -> library_gaps.HintMap:
    from app.api.library_routes import _history_rows

    if box_set.tmdb_id is None:
        return {}
    # The set's show is compared in TMDB numbering unless its ordering says TheTVDB.
    from app.services.config_service import get_config

    config = await get_config()
    namespace = await box_sets._show_namespace(
        session, box_set.tmdb_id, getattr(config, "episode_ordering_preference", "aired")
    )
    return library_gaps.disc_hints_from_titles(
        await _history_rows(session, {box_set.tmdb_id}), lambda _tmdb_id: namespace
    )


async def _detail(session: AsyncSession, box_set: BoxSet) -> BoxSetDetailResponse:
    discs = await box_sets.set_discs(session, box_set)
    base = _summary(box_set, len(discs))
    if box_set.kind == "tv":
        progress = await box_sets.tv_progress(
            session, box_set, discs, await _hints(session, box_set)
        )
        return BoxSetDetailResponse(
            **base,
            in_library=progress.in_library,
            total=progress.aired,
            complete=progress.complete,
            next=(
                NextDiscResponse(season=progress.upcoming[0], disc_number=progress.upcoming[1])
                if progress.upcoming
                else None
            ),
            seasons=[
                SetSeasonResponse(
                    season_number=s.season_number,
                    status=s.status,
                    aired=s.aired,
                    in_library=s.in_library,
                    missing=[
                        MissingEpisodeResponse.model_validate(
                            {
                                "episode_number": m.episode_number,
                                "name": m.name,
                                "discs": [
                                    {
                                        "job_id": d.job_id,
                                        "volume_label": d.volume_label,
                                        "disc_number": d.disc_number,
                                        "source": d.source,
                                    }
                                    for d in m.discs
                                ],
                            }
                        )
                        for m in s.missing
                    ],
                    pending=s.pending,
                    discs=[_disc(d) for d in s.discs],
                    reason=s.reason,
                )
                for s in progress.seasons
            ],
            movies=[],
            library_folder=progress.folder,
            reason=progress.reason,
        )
    progress = await box_sets.movie_progress(session, box_set, discs)
    return BoxSetDetailResponse(
        **base,
        in_library=progress.in_library,
        total=len(progress.parts),
        complete=progress.complete,
        next=None,
        seasons=[],
        movies=[
            SetMovieResponse(
                tmdb_id=p.tmdb_id,
                title=p.title,
                year=p.year,
                runtime=p.runtime,
                in_library=p.in_library,
                library_name=p.library_name,
                added_by_job=p.added_by_job,
                discs=[_disc(d) for d in p.discs],
            )
            for p in progress.parts
        ],
        library_folder=None,
        reason=progress.reason,
    )


async def _set_or_404(session: AsyncSession, set_id: int) -> BoxSet:
    box_set = await session.get(BoxSet, set_id)
    if box_set is None:
        raise HTTPException(status_code=404, detail="Set not found")
    return box_set


def _year(value: object) -> int | None:
    text = str(value or "")[:4]
    return int(text) if text.isdigit() else None


def _movie_details(tmdb_id: int) -> dict | None:
    from app.matcher.tmdb_client import fetch_movie_details

    try:
        return fetch_movie_details(tmdb_id)
    except Exception:  # noqa: BLE001 - details only add a runtime
        return None


async def _with_details(movies: list[dict]) -> list[dict]:
    """Fill each film's runtime (and a missing title or year) from TMDB, best effort."""
    details = await asyncio.gather(
        *(asyncio.to_thread(_movie_details, m["tmdb_id"]) for m in movies)
    )
    out: list[dict] = []
    for movie, found in zip(movies, details, strict=True):
        found = found or {}
        runtime = found.get("runtime")
        out.append(
            {
                "tmdb_id": movie["tmdb_id"],
                "title": movie.get("title") or found.get("title") or "",
                "year": movie.get("year") or _year(found.get("release_date")),
                "runtime": runtime if isinstance(runtime, int) and runtime > 0 else None,
            }
        )
    return out


# --- routes --------------------------------------------------------------------------


@router.get("/sets/collections/search", response_model=CollectionSearchResponse)
async def search_set_collections(
    query: Annotated[str, Query(min_length=1, max_length=200)],
) -> CollectionSearchResponse:
    """TMDB collections (film series) matching ``query``, for starting a movie set."""
    from app.matcher.tmdb_client import search_collections
    from app.services.config_service import get_config

    config = await get_config()
    if not config.tmdb_api_key:
        raise HTTPException(status_code=400, detail="TMDB API key not configured")
    found = await asyncio.to_thread(search_collections, query, config.tmdb_api_key)
    return CollectionSearchResponse(results=[CollectionSearchResult(**c) for c in found])


@router.get("/sets", response_model=BoxSetListResponse)
async def list_sets(session: Annotated[AsyncSession, Depends(get_session)]) -> BoxSetListResponse:
    """Every set: the active one first, then finished ones, newest first."""
    result = await session.execute(select(BoxSet).order_by(BoxSet.id.desc()))
    sets = list(result.scalars().all())
    counts: dict[int, int] = {}
    if sets:
        rows = await session.execute(
            select(DiscJob.box_set_id, func.count(DiscJob.id))
            .where(DiscJob.box_set_id.in_([s.id for s in sets]))
            .group_by(DiscJob.box_set_id)
        )
        counts = {set_id: n for set_id, n in rows.all()}
    sets.sort(key=lambda s: (s.finished_at is not None, -(s.id or 0)))
    return BoxSetListResponse(
        sets=[BoxSetResponse(**_summary(s, counts.get(s.id or 0, 0))) for s in sets]
    )


@router.get("/sets/active", response_model=ActiveSetResponse)
async def get_active_set(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ActiveSetResponse:
    """The active set and its progress, or null when no set is active."""
    box_set = await box_sets.active_set(session)
    return ActiveSetResponse(box_set=await _detail(session, box_set) if box_set else None)


@router.get("/sets/{set_id}", response_model=BoxSetDetailResponse)
async def get_set(
    set_id: int, session: Annotated[AsyncSession, Depends(get_session)]
) -> BoxSetDetailResponse:
    """One set (active or finished) and its progress."""
    return await _detail(session, await _set_or_404(session, set_id))


@router.post("/sets", response_model=BoxSetResponse, status_code=201)
async def start_set(
    req: StartSetRequest, session: Annotated[AsyncSession, Depends(get_session)]
) -> BoxSetResponse:
    """Start a set. Only one can be active: finish it first."""
    from app.services.config_service import get_config

    if await box_sets.active_set(session) is not None:
        raise HTTPException(status_code=409, detail="A set is already active. Finish it first.")
    config = await get_config()
    api_key = config.tmdb_api_key or ""
    name = (req.name or "").strip()

    if req.kind == "tv":
        if req.tmdb_id is None:
            raise HTTPException(status_code=422, detail="A TV set needs the show's TMDB id")
        if (
            req.season_first is not None
            and req.season_last is not None
            and req.season_first > req.season_last
        ):
            raise HTTPException(status_code=422, detail="The first season comes after the last")
        from app.matcher.tmdb_client import fetch_show_details

        details = await asyncio.to_thread(fetch_show_details, req.tmdb_id) if api_key else None
        if not details and not name:
            raise HTTPException(status_code=502, detail="Couldn't load the show from TMDB")
        details = details or {}
        box_set = BoxSet(
            kind="tv",
            name=details.get("name") or name,
            tmdb_id=req.tmdb_id,
            year=_year(details.get("first_air_date")),
            poster_path=details.get("poster_path"),
            season_first=req.season_first,
            season_last=req.season_last
            if req.season_last is not None or req.season_first is None
            else req.season_first,
        )
    else:
        if req.tmdb_id is not None:
            from app.matcher.tmdb_client import fetch_collection

            if not api_key:
                raise HTTPException(status_code=400, detail="TMDB API key not configured")
            collection = await asyncio.to_thread(fetch_collection, req.tmdb_id, api_key)
            if not collection or not collection["parts"]:
                raise HTTPException(
                    status_code=502, detail="Couldn't load the collection from TMDB"
                )
            picked = collection["parts"][:MAX_MOVIES]
            name = collection["name"] or name
            poster = collection.get("poster_path")
        else:
            if not req.movies:
                raise HTTPException(status_code=422, detail="Pick a collection or some films")
            seen: set[int] = set()
            picked = []
            for movie in req.movies:
                if movie.tmdb_id not in seen:
                    seen.add(movie.tmdb_id)
                    picked.append(movie.model_dump())
            poster = None
        movies = await _with_details(picked) if api_key else picked
        if not name:
            titles = [m.get("title") or "" for m in movies]
            name = titles[0] if len(titles) == 1 else f"{titles[0]} and {len(titles) - 1} more"
        box_set = BoxSet(
            kind="movie",
            name=name,
            tmdb_id=req.tmdb_id,
            poster_path=poster,
            movies_json=json.dumps(
                [
                    {
                        "tmdb_id": m["tmdb_id"],
                        "title": m.get("title") or "",
                        "year": m.get("year"),
                        "runtime": m.get("runtime"),
                    }
                    for m in movies
                ]
            ),
        )
    session.add(box_set)
    await session.commit()
    await session.refresh(box_set)
    logger.info("Started box set %s (%s)", box_set.id, box_set.kind)
    return BoxSetResponse(**_summary(box_set, 0))


@router.post("/sets/{set_id}/finish", response_model=BoxSetResponse)
async def finish_set(
    set_id: int, session: Annotated[AsyncSession, Depends(get_session)]
) -> BoxSetResponse:
    """Finish a set: new discs are identified on their own again. The set stays listed."""
    box_set = await _set_or_404(session, set_id)
    if box_set.finished_at is not None:
        raise HTTPException(status_code=409, detail="The set is already finished")
    box_set.finished_at = datetime.now(UTC)
    session.add(box_set)
    await session.commit()
    await session.refresh(box_set)
    discs = await box_sets.set_discs(session, box_set)
    return BoxSetResponse(**_summary(box_set, len(discs)))


@router.post("/sets/{set_id}/apply/{job_id}", response_model=ApplySetResponse)
async def apply_set_to_disc(
    set_id: int, job_id: int, session: Annotated[AsyncSession, Depends(get_session)]
) -> ApplySetResponse:
    """Take a disc the set held back as part of it anyway ("Not part of <set>?").

    TV sets only: the disc is re-identified as the set's show, in the season
    the set worked out for it, through the same re-identify path as any answer
    you give. The disc must be waiting for you or still ripping.
    """
    from app.api.websocket import manager as ws_manager
    from app.services.job_manager import job_manager

    box_set = await _set_or_404(session, set_id)
    if box_set.finished_at is not None:
        raise HTTPException(status_code=409, detail="The set is finished")
    if box_set.kind != "tv":
        raise HTTPException(status_code=400, detail="Only a TV set can be applied to a disc")
    job = await session.get(DiscJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    if job.state not in (JobState.REVIEW_NEEDED, JobState.RIPPING):
        raise HTTPException(status_code=409, detail="The disc is not waiting for an answer")

    note: dict = {}
    try:
        loaded = json.loads(job.box_set_json or "{}")
        note = loaded if isinstance(loaded, dict) and loaded.get("set_id") == set_id else {}
    except ValueError:
        note = {}
    season = note.get("season") if isinstance(note.get("season"), int) else None
    if season is None:
        discs = await box_sets.set_discs(session, box_set, exclude_job=job_id)
        upcoming = (await box_sets.tv_progress(session, box_set, discs)).upcoming
        season = upcoming[0] if upcoming else None

    try:
        await job_manager.re_identify_job(job_id, box_set.name, "tv", season, box_set.tmdb_id)
    except ValueError as e:
        raise HTTPException(status_code=409, detail=str(e)) from e

    await session.refresh(job)
    job.box_set_id = box_set.id
    job.box_set_json = json.dumps(
        {
            "set_id": box_set.id,
            "set_name": box_set.name,
            "outcome": "applied",
            "season": season,
            "season_source": note.get("season_source"),
            "disc_number": note.get("disc_number"),
            "reason": None,
            "by": "you",
        }
    )
    session.add(job)
    await session.commit()
    await ws_manager.broadcast(
        {"type": "job_update", "job_id": job_id, "box_set_json": job.box_set_json}
    )
    return ApplySetResponse(job_id=job_id, season=season)
