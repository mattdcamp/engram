"""Artwork and collections for the library (v2).

Engram writes art and a minimal collection ``.nfo`` beside the media; Jellyfin
and Plex read them as local metadata on their next scan. Nothing here calls a
media server. Items are addressed by kind and folder name, a direct child of
the configured library root; every path is derived from those and checked
(``app.core.library_art.item_dir``), never taken from the caller.

State-changing requests are covered by ``CrossSiteGuardMiddleware`` like the
other v2 routes that touch the library (History edits); image downloads follow
the SSRF rules in ``app.core.art_sources``.
"""

from __future__ import annotations

import asyncio
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.core import library_art
from app.core.collection_nfo import CollectionRef
from app.core.library_art import ArtError, Kind, LibraryItem
from app.database import get_session
from app.services import art_service

router = APIRouter(prefix="/api/art", tags=["v2"])

ArtSlot = Literal["poster", "backdrop", "logo", "banner", "thumb", "clearart", "disc", "season"]


async def _config():
    from app.services.config_service import get_config

    return await get_config()


def _http(exc: ArtError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail=str(exc))


# --- models ---------------------------------------------------------------------


class CollectionInfo(BaseModel):
    id: int
    name: str


class SeasonArt(BaseModel):
    number: int
    folder: str
    poster: str | None = Field(description="The season poster's file name, if there is one.")


class ArtItemSummary(BaseModel):
    """One movie or show folder in the library and the art it has."""

    kind: Kind
    folder: str
    title: str
    year: int | None
    tmdb_id: int | None
    art: dict[str, bool] = Field(description="Slot key -> whether its file is there.")
    poster_url: str | None
    seasons: list[SeasonArt]
    collection: CollectionInfo | None = Field(
        description="The movie's TMDB collection, when known (cached lookups only)."
    )
    collection_state: Literal["none", "engram", "foreign"] = Field(
        description="engram: Engram's collection .nfo is there; foreign: an .nfo Engram didn't write."
    )


class ArtSourceState(BaseModel):
    key: str
    label: str
    ok: bool
    count: int


class ArtLibraryResponse(BaseModel):
    items: list[ArtItemSummary]
    sources: list[str] = Field(description="Sources set up: tmdb, fanart.")
    movies_root_set: bool
    tv_root_set: bool


class SlotInfo(BaseModel):
    key: ArtSlot
    label: str
    file_name: str = Field(description="What Engram writes, e.g. poster.jpg (or .png).")


class CurrentArt(BaseModel):
    slot: ArtSlot
    season: int | None = None
    file: str
    url: str
    size_bytes: int


class ArtCandidate(BaseModel):
    source: Literal["tmdb", "fanart"]
    slot: ArtSlot
    url: str
    thumb_url: str
    width: int | None = None
    height: int | None = None
    language: str | None = None
    votes: float | None = None
    vote_count: int | None = None
    likes: int | None = None
    season: int | None = None


class ArtItemDetail(BaseModel):
    item: ArtItemSummary
    slots: list[SlotInfo]
    current: list[CurrentArt]
    candidates: list[ArtCandidate] = Field(description="Best first within each slot.")
    sources: list[ArtSourceState]
    notice: str | None = None


class SetArtRequest(BaseModel):
    """Set a slot from a candidate (``source`` + its ``url``) or a pasted link (no source)."""

    url: str = Field(max_length=2048)
    source: Literal["tmdb", "fanart"] | None = None
    season: int | None = Field(default=None, ge=0, le=999)


class ArtWriteResponse(BaseModel):
    path: str = Field(description="Written file, relative to the library root.")
    width: int
    height: int


class ArtRemoveResponse(BaseModel):
    removed: list[str] = Field(description="Deleted files, relative to the library root.")


class CollectionPart(BaseModel):
    tmdb_id: int
    title: str
    year: int | None
    poster_url: str | None
    folder: str | None = Field(description="The movie's library folder, null when missing.")
    state: Literal["missing", "none", "engram", "foreign"]


class CollectionSummary(BaseModel):
    id: int
    name: str
    poster_url: str | None
    parts: list[CollectionPart]
    in_library: int
    written: int


class CollectionsResponse(BaseModel):
    collections: list[CollectionSummary]
    unidentified: int = Field(description="Movies with no TMDB id to look up.")
    tmdb: bool = Field(
        default=True,
        description="Whether a TMDB token is set. Without one no collection can be looked up.",
    )


class CollectionWriteResponse(BaseModel):
    written: list[str]
    refused: list[str] = Field(description="Reasons, one per movie that was left alone.")


class JobArtTarget(BaseModel):
    kind: Kind
    folder: str


class FanartCheckRequest(BaseModel):
    api_key: str = Field(default="", description="Blank: test the saved key.")


class FanartCheckResponse(BaseModel):
    valid: bool
    error: str | None = None


# --- helpers ------------------------------------------------------------------------


def _file_url(kind: str, folder: str, slot: str, season: int | None, mtime: float) -> str:
    from urllib.parse import quote

    q = f"?v={int(mtime)}" + (f"&season={season}" if season is not None else "")
    return f"/api/art/items/{kind}/{quote(folder, safe='')}/file/{slot}{q}"


def _poster_url(item: LibraryItem, config) -> str | None:
    if not item.art.get("poster"):
        return None
    try:
        d = library_art.item_dir(art_service.root_for(config, item.kind), item.folder)
        mtime = (d / item.art["poster"]).stat().st_mtime
    except (ArtError, OSError):
        return None
    return _file_url(item.kind, item.folder, "poster", None, mtime)


def _summary(
    item: LibraryItem, config, tmdb_id: int | None, collection, state: str
) -> ArtItemSummary:
    return ArtItemSummary(
        kind=item.kind,
        folder=item.folder,
        title=item.title,
        year=item.year,
        tmdb_id=tmdb_id,
        art={k: bool(v) for k, v in item.art.items()},
        poster_url=_poster_url(item, config),
        seasons=[
            SeasonArt(number=s.number, folder=s.folder, poster=s.poster) for s in item.seasons
        ],
        collection=CollectionInfo(id=collection.tmdb_collection_id, name=collection.name)
        if collection
        else None,
        collection_state=state,  # type: ignore[arg-type]
    )


def _sources(config) -> list[str]:
    out = []
    if art_service.tmdb_key(config):
        out.append("tmdb")
    if art_service.fanart_key(config):
        out.append("fanart")
    return out


async def _item(config, kind: Kind, folder: str) -> LibraryItem:
    def load():
        root = art_service.root_for(config, kind)
        d = library_art.item_dir(root, folder)
        return library_art.describe_item(d.parent, d, kind)

    try:
        return await asyncio.to_thread(load)
    except ArtError as exc:
        raise _http(exc) from exc


def _current(item: LibraryItem, config) -> list[CurrentArt]:
    out: list[CurrentArt] = []
    try:
        d = library_art.item_dir(art_service.root_for(config, item.kind), item.folder)
    except ArtError:
        return out
    for slot, name in item.art.items():
        if name:
            try:
                st = (d / name).stat()
            except OSError:
                continue
            out.append(
                CurrentArt(
                    slot=slot,  # type: ignore[arg-type]
                    file=name,
                    url=_file_url(item.kind, item.folder, slot, None, st.st_mtime),
                    size_bytes=st.st_size,
                )
            )
    for s in item.seasons:
        if s.poster:
            try:
                st = (d / s.folder / s.poster).stat()
            except OSError:
                continue
            out.append(
                CurrentArt(
                    slot="season",
                    season=s.number,
                    file=f"{s.folder}/{s.poster}",
                    url=_file_url(item.kind, item.folder, "season", s.number, st.st_mtime),
                    size_bytes=st.st_size,
                )
            )
    return out


def _slots(kind: Kind, has_seasons: bool) -> list[SlotInfo]:
    out = [
        SlotInfo(
            key=s.key, label=s.label, file_name=f"{s.base}{'.png' if s.prefers_png else '.jpg'}"
        )
        for s in library_art.SLOTS
        if kind in s.kinds
    ]
    if kind == "show" and has_seasons:
        out.append(SlotInfo(key="season", label="Season posters", file_name="Season NN/poster.jpg"))
    return out


# --- the library -----------------------------------------------------------------------


@router.get("/items", response_model=ArtLibraryResponse)
async def list_art_items(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> ArtLibraryResponse:
    """Every movie and show folder in the library, with which art it has."""
    config = await _config()
    items = await art_service.library_items(config)
    fallback = await art_service.job_tmdb_ids(session, config)

    def build():
        collections = art_service.movie_collections(items, fallback, config, fetch=False)
        out = []
        for item in items:
            tmdb_id = art_service.item_tmdb_id(item, fallback)
            collection = (
                collections.get(item.folder, (None, None))[1] if item.kind == "movie" else None
            )
            state = art_service.nfo_state_for(item, config) if item.kind == "movie" else "none"
            out.append(_summary(item, config, tmdb_id, collection, state))
        return out

    summaries = await asyncio.to_thread(build)
    r = art_service.roots(config)
    return ArtLibraryResponse(
        items=summaries,
        sources=_sources(config),
        movies_root_set=bool(r["movie"]),
        tv_root_set=bool(r["show"]),
    )


@router.get("/items/{kind}/{folder}", response_model=ArtItemDetail)
async def get_art_item(
    kind: Kind, folder: str, session: Annotated[AsyncSession, Depends(get_session)]
) -> ArtItemDetail:
    """One item's current art and the candidates from every source, per slot."""
    config = await _config()
    item = await _item(config, kind, folder)
    fallback = await art_service.job_tmdb_ids(session, config)
    tmdb_id = art_service.item_tmdb_id(item, fallback)

    def build():
        ids = art_service.art_ids(item, tmdb_id, config)
        candidates, sources = art_service.candidates_for(item, ids, config)
        collection = None
        state = "none"
        if kind == "movie" and tmdb_id:
            collection = art_service.collection_of(
                art_service.movie_details(tmdb_id, art_service.tmdb_key(config))
            )
            state = art_service.nfo_state_for(item, config)
        return ids, candidates, sources, collection, state

    ids, candidates, sources, collection, state = await asyncio.to_thread(build)
    notice = None
    if not tmdb_id:
        notice = "No TMDB id for this folder, so there is nothing to offer from TMDB or fanart.tv. Paste a link or upload."
    elif kind == "show" and "fanart" in _sources(config) and not ids.tvdb:
        notice = "fanart.tv needs a TheTVDB id, and TMDB has none for this show."
    return ArtItemDetail(
        item=_summary(item, config, tmdb_id, collection, state),
        slots=_slots(kind, bool(item.seasons)),
        current=_current(item, config),
        candidates=[ArtCandidate(**c.to_dict()) for c in candidates],
        sources=[ArtSourceState(**s) for s in sources],
        notice=notice,
    )


@router.put("/items/{kind}/{folder}/slots/{slot}", response_model=ArtWriteResponse)
async def set_art_from_url(
    kind: Kind, folder: str, slot: ArtSlot, body: SetArtRequest
) -> ArtWriteResponse:
    """Set a slot from a candidate or a pasted link. Replaces the file; no backup is kept."""
    config = await _config()

    def run():
        art_service.target_folder(config, kind, folder, slot, body.season)  # refuse early
        data = art_service.download(config, body.source, body.url.strip())
        return art_service.write_art(config, kind, folder, slot, body.season, data)

    try:
        result = await asyncio.to_thread(run)
    except ArtError as exc:
        raise _http(exc) from exc
    return ArtWriteResponse(path=result.path, width=result.width, height=result.height)


@router.put(
    "/items/{kind}/{folder}/slots/{slot}/upload",
    response_model=ArtWriteResponse,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
                "image/png": {"schema": {"type": "string", "format": "binary"}},
            },
        }
    },
)
async def upload_art(
    kind: Kind,
    folder: str,
    slot: ArtSlot,
    request: Request,
    season: Annotated[int | None, Query(ge=0, le=999)] = None,
) -> ArtWriteResponse:
    """Set a slot from an uploaded JPEG or PNG (the request body, at most 20 MB)."""
    content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    if content_type not in ("image/jpeg", "image/png"):
        raise HTTPException(status_code=415, detail="Upload a JPEG or PNG image.")
    declared = request.headers.get("content-length", "")
    if declared.isascii() and declared.isdigit() and int(declared) > library_art.MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="The image is over 20 MB.")
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > library_art.MAX_IMAGE_BYTES:
            raise HTTPException(status_code=413, detail="The image is over 20 MB.")
        chunks.append(chunk)
    data = b"".join(chunks)
    config = await _config()
    try:
        info = library_art.inspect_image(data)
        if info.content_type != content_type:
            raise ArtError("The file isn't the kind of image it says it is.", 415)
        result = await asyncio.to_thread(
            art_service.write_art, config, kind, folder, slot, season, data
        )
    except ArtError as exc:
        raise _http(exc) from exc
    return ArtWriteResponse(path=result.path, width=result.width, height=result.height)


@router.delete("/items/{kind}/{folder}/slots/{slot}", response_model=ArtRemoveResponse)
async def clear_art(
    kind: Kind,
    folder: str,
    slot: ArtSlot,
    season: Annotated[int | None, Query(ge=0, le=999)] = None,
) -> ArtRemoveResponse:
    """Delete the slot's file (only that slot's known names, in that folder)."""
    config = await _config()
    try:
        removed = await asyncio.to_thread(art_service.clear_art, config, kind, folder, slot, season)
    except ArtError as exc:
        raise _http(exc) from exc
    return ArtRemoveResponse(removed=removed)


@router.get("/items/{kind}/{folder}/file/{slot}", response_class=FileResponse)
async def get_art_file(
    kind: Kind,
    folder: str,
    slot: ArtSlot,
    season: Annotated[int | None, Query(ge=0, le=999)] = None,
):
    """The slot's current file, for preview. Read-only; the path comes from the ids."""
    config = await _config()

    def find():
        target_dir, base = art_service.target_folder(config, kind, folder, slot, season)
        return library_art.current_file(target_dir, base)

    try:
        path = await asyncio.to_thread(find)
    except ArtError as exc:
        raise _http(exc) from exc
    if path is None:
        raise HTTPException(status_code=404, detail="No such art file.")
    media = {".png": "image/png", ".webp": "image/webp"}.get(path.suffix.lower(), "image/jpeg")
    return FileResponse(path, media_type=media, headers={"Cache-Control": "private, max-age=86400"})


# --- collections ---------------------------------------------------------------------------


def _year(date: str | None) -> int | None:
    return int(date[:4]) if date and len(date) >= 4 and date[:4].isdigit() else None


@router.get("/collections", response_model=CollectionsResponse)
async def list_collections(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> CollectionsResponse:
    """TMDB collections with at least one movie in the library: which parts are in, which missing.

    The first call looks up every movie on TMDB (cached for a month after).
    """
    config = await _config()
    items = await art_service.library_items(config)
    fallback = await art_service.job_tmdb_ids(session, config)
    key = art_service.tmdb_key(config)

    def build():
        found = art_service.movie_collections(items, fallback, config, fetch=bool(key))
        by_folder = {i.folder: i for i in items if i.kind == "movie"}
        groups: dict[int, list[tuple[str, int]]] = {}
        names: dict[int, str] = {}
        unidentified = 0
        for folder, (tmdb_id, collection) in found.items():
            if not tmdb_id:
                unidentified += 1
                continue
            if collection:
                groups.setdefault(collection.tmdb_collection_id, []).append((folder, tmdb_id))
                names[collection.tmdb_collection_id] = collection.name
        out = []
        for cid, members in groups.items():
            details = art_service.collection_details(cid, key) or {}
            in_lib = {tmdb_id: folder for folder, tmdb_id in members}
            parts: list[CollectionPart] = []
            seen = set()
            raw_parts = sorted(
                details.get("parts") or [], key=lambda p: p.get("release_date") or "9999"
            )
            for p in raw_parts:
                try:
                    pid = int(p.get("id"))
                except (TypeError, ValueError):
                    continue
                seen.add(pid)
                folder = in_lib.get(pid)
                state = "missing"
                if folder:
                    state = art_service.nfo_state_for(by_folder[folder], config)
                poster = p.get("poster_path")
                parts.append(
                    CollectionPart(
                        tmdb_id=pid,
                        title=str(p.get("title") or p.get("name") or pid),
                        year=_year(p.get("release_date")),
                        poster_url=f"https://image.tmdb.org/t/p/w185{poster}" if poster else None,
                        folder=folder,
                        state=state,  # type: ignore[arg-type]
                    )
                )
            for tmdb_id, folder in in_lib.items():
                if tmdb_id not in seen:  # TMDB's parts list didn't load or lags
                    item = by_folder[folder]
                    parts.append(
                        CollectionPart(
                            tmdb_id=tmdb_id,
                            title=item.title,
                            year=item.year,
                            poster_url=None,
                            folder=folder,
                            state=art_service.nfo_state_for(item, config),  # type: ignore[arg-type]
                        )
                    )
            poster = details.get("poster_path")
            out.append(
                CollectionSummary(
                    id=cid,
                    name=str(details.get("name") or names[cid]),
                    poster_url=f"https://image.tmdb.org/t/p/w342{poster}" if poster else None,
                    parts=parts,
                    in_library=sum(1 for p in parts if p.folder),
                    written=sum(1 for p in parts if p.state == "engram"),
                )
            )
        out.sort(key=lambda c: c.name.lower())
        return out, unidentified

    collections, unidentified = await asyncio.to_thread(build)
    return CollectionsResponse(collections=collections, unidentified=unidentified, tmdb=bool(key))


async def _collection_members(
    session, config, collection_id: int
) -> tuple[CollectionRef, list[tuple[str, int]]]:
    items = await art_service.library_items(config)
    fallback = await art_service.job_tmdb_ids(session, config)

    def run():
        found = art_service.movie_collections(items, fallback, config, fetch=True)
        members = [
            (folder, tmdb_id)
            for folder, (tmdb_id, col) in found.items()
            if tmdb_id and col and col.tmdb_collection_id == collection_id
        ]
        ref = next(
            (
                col
                for _, (_, col) in found.items()
                if col and col.tmdb_collection_id == collection_id
            ),
            None,
        )
        return ref, members

    ref, members = await asyncio.to_thread(run)
    if ref is None or not members:
        raise HTTPException(
            status_code=404, detail="No movie of that collection is in the library."
        )
    return ref, members


@router.put("/collections/{collection_id}", response_model=CollectionWriteResponse)
async def write_collection(
    collection_id: int, session: Annotated[AsyncSession, Depends(get_session)]
) -> CollectionWriteResponse:
    """Write the collection .nfo for every movie of the collection in the library."""
    config = await _config()
    ref, members = await _collection_members(session, config, collection_id)

    def run():
        written, refused = [], []
        for folder, tmdb_id in members:
            try:
                written += art_service.write_movie_collection(config, folder, tmdb_id, ref)
            except ArtError as exc:
                refused.append(f"{folder}: {exc}")
        return written, refused

    written, refused = await asyncio.to_thread(run)
    return CollectionWriteResponse(written=written, refused=refused)


@router.delete("/collections/{collection_id}", response_model=ArtRemoveResponse)
async def remove_collection(
    collection_id: int, session: Annotated[AsyncSession, Depends(get_session)]
) -> ArtRemoveResponse:
    """Delete Engram's collection .nfo files for the collection's movies (others are kept)."""
    config = await _config()
    _, members = await _collection_members(session, config, collection_id)

    def run():
        removed = []
        for folder, _ in members:
            try:
                removed += art_service.remove_movie_collection(config, folder)
            except ArtError:
                continue
        return removed

    return ArtRemoveResponse(removed=await asyncio.to_thread(run))


@router.put("/items/movie/{folder}/collection", response_model=CollectionWriteResponse)
async def write_movie_collection(
    folder: str, session: Annotated[AsyncSession, Depends(get_session)]
) -> CollectionWriteResponse:
    """Write one movie's TMDB collection beside it."""
    config = await _config()
    item = await _item(config, "movie", folder)
    fallback = await art_service.job_tmdb_ids(session, config)
    tmdb_id = art_service.item_tmdb_id(item, fallback)
    if not tmdb_id:
        raise HTTPException(status_code=404, detail="No TMDB id for this movie.")

    def run():
        ref = art_service.collection_of(
            art_service.movie_details(tmdb_id, art_service.tmdb_key(config))
        )
        if ref is None:
            raise ArtError("TMDB lists no collection for this movie.", 404)
        return art_service.write_movie_collection(config, folder, tmdb_id, ref)

    try:
        written = await asyncio.to_thread(run)
    except ArtError as exc:
        raise _http(exc) from exc
    return CollectionWriteResponse(written=written, refused=[])


@router.delete("/items/movie/{folder}/collection", response_model=ArtRemoveResponse)
async def remove_movie_collection(folder: str) -> ArtRemoveResponse:
    """Delete Engram's collection .nfo beside one movie."""
    config = await _config()
    try:
        removed = await asyncio.to_thread(art_service.remove_movie_collection, config, folder)
    except ArtError as exc:
        raise _http(exc) from exc
    return ArtRemoveResponse(removed=removed)


# --- odds and ends ---------------------------------------------------------------------------


@router.get("/for-job/{job_id}", response_model=JobArtTarget)
async def art_target_for_job(
    job_id: int, session: Annotated[AsyncSession, Depends(get_session)]
) -> JobArtTarget:
    """The library item a finished disc added to, for "Choose art" on History."""
    from app.models.disc_job import DiscJob, DiscTitle

    job = await session.get(DiscJob, job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="Job not found")
    kind: Kind = (
        "movie" if str(getattr(job.content_type, "value", job.content_type)) == "movie" else "show"
    )
    paths = (
        (await session.execute(select(DiscTitle.organized_to).where(DiscTitle.job_id == job_id)))
        .scalars()
        .all()
    )
    config = await _config()
    root = art_service.root_for(config, kind)
    for p in paths:
        folder = art_service.folder_under_root(p, root)
        if folder:
            return JobArtTarget(kind=kind, folder=folder)
    raise HTTPException(status_code=404, detail="Nothing from this disc is in the library.")


@router.post("/validate-fanart", response_model=FanartCheckResponse)
async def validate_fanart(body: FanartCheckRequest) -> FanartCheckResponse:
    """Test a fanart.tv key (or the saved one) with one request to fanart.tv."""
    from app.core.art_sources import check_fanart_key

    key = body.api_key.strip()
    if not key:
        key = art_service.fanart_key(await _config())
    ok, message = await asyncio.to_thread(check_fanart_key, key)
    return FanartCheckResponse(valid=ok, error=None if ok else message)
