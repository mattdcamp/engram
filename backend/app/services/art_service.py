"""Artwork and collections for the library: what is there, what could be, writing it.

The filesystem rules live in ``app.core.library_art`` and
``app.core.collection_nfo``; the sources in ``app.core.art_sources``. This
module ties them to the config, TMDB lookups (cached in the shared TMDB cache)
and the add-time hook. Blocking work (walks, HTTP, writes) runs in worker
threads, never on the event loop.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

from loguru import logger

from app.core import art_sources, collection_nfo, library_art
from app.core.art_sources import ArtIds, Candidate
from app.core.collection_nfo import CollectionRef
from app.core.library_art import ArtError, Kind, LibraryItem

TTL_MOVIE = 30 * 86400
TTL_COLLECTION = 7 * 86400


# --- config ------------------------------------------------------------------


def roots(config) -> dict[Kind, str]:
    return {
        "movie": str(getattr(config, "library_movies_path", "") or ""),
        "show": str(getattr(config, "library_tv_path", "") or ""),
    }


def root_for(config, kind: Kind) -> str:
    return roots(config)[kind]


def tmdb_key(config) -> str:
    return str(getattr(config, "tmdb_api_key", "") or "").strip()


def fanart_key(config) -> str:
    return str(getattr(config, "fanart_api_key", "") or "").strip()


# --- TMDB lookups (cached) -----------------------------------------------------


def _tmdb_json(path: str, api_key: str) -> dict | None:
    headers, params = art_sources._tmdb_auth(api_key)
    return art_sources._get_json(f"{art_sources.TMDB_API}{path}", params=params, headers=headers)


def movie_details(tmdb_id: int, api_key: str, *, cached_only: bool = False) -> dict | None:
    """``GET /movie/{id}``, through the same cache entry ``tmdb_client`` uses."""
    from app.matcher import tmdb_persistent_cache as cache

    key = f"movie_details:{int(tmdb_id)}"
    hit = cache.get(key)
    if isinstance(hit, dict):
        return hit
    if cached_only or not api_key:
        return None
    data = _tmdb_json(f"/movie/{int(tmdb_id)}", api_key)
    if data is not None:
        cache.put(key, data, TTL_MOVIE)
    return data


def show_details(tmdb_id: int, api_key: str) -> dict | None:
    from app.matcher import tmdb_persistent_cache as cache

    key = f"show_details:{int(tmdb_id)}"
    hit = cache.get(key)
    if isinstance(hit, dict):
        return hit
    if not api_key:
        return None
    data = _tmdb_json(f"/tv/{int(tmdb_id)}", api_key)
    if data is not None:
        cache.put(key, data, 7 * 86400)
    return data


def collection_of(details: dict | None) -> CollectionRef | None:
    col = (details or {}).get("belongs_to_collection")
    if not isinstance(col, dict) or not col.get("id") or not col.get("name"):
        return None
    return CollectionRef(int(col["id"]), str(col["name"]))


def collection_details(collection_id: int, api_key: str) -> dict | None:
    """``GET /collection/{id}``: name, parts, images."""
    from app.matcher import tmdb_persistent_cache as cache

    key = f"art_collection:{int(collection_id)}"
    hit = cache.get(key)
    if isinstance(hit, dict):
        return hit
    if not api_key:
        return None
    data = _tmdb_json(f"/collection/{int(collection_id)}", api_key)
    if data is not None:
        cache.put(key, data, TTL_COLLECTION)
    return data


def tvdb_id_for(tmdb_id: int, api_key: str) -> int | None:
    from app.matcher import tmdb_persistent_cache as cache

    key = f"tvdb_id:{int(tmdb_id)}"
    hit = cache.get(key)
    if hit is not None:
        try:
            return int(hit)
        except (TypeError, ValueError):
            return None
    data = _tmdb_json(f"/tv/{int(tmdb_id)}/external_ids", api_key) if api_key else None
    try:
        tvdb = int((data or {}).get("tvdb_id") or 0)
    except (TypeError, ValueError):
        tvdb = 0
    if tvdb:
        cache.put(key, tvdb, 90 * 86400)
    return tvdb or None


# --- the library ----------------------------------------------------------------


async def library_items(config) -> list[LibraryItem]:
    r = roots(config)
    return await asyncio.to_thread(library_art.library_index.get, r["movie"], r["show"])


async def job_tmdb_ids(session, config) -> dict[tuple[str, str], int]:
    """``(kind, folder) -> tmdb id`` from finished jobs, for folders named without ids."""
    from sqlmodel import select

    from app.models.disc_job import DiscJob, DiscTitle

    rows = (
        await session.execute(
            select(DiscTitle.organized_to, DiscJob.tmdb_id, DiscJob.content_type)
            .join(DiscJob, DiscJob.id == DiscTitle.job_id)
            .where(DiscTitle.organized_to.is_not(None), DiscJob.tmdb_id.is_not(None))
        )
    ).all()
    out: dict[tuple[str, str], int] = {}
    r = roots(config)
    for organized_to, tmdb_id, content_type in rows:
        kind: Kind = (
            "movie" if str(getattr(content_type, "value", content_type)) == "movie" else "show"
        )
        folder = folder_under_root(organized_to, r[kind])
        if folder:
            out.setdefault((kind, folder), int(tmdb_id))
    return out


def folder_under_root(path: str | None, root: str) -> str | None:
    """The item folder (first component under ``root``) a library path is in."""
    if not path or not root:
        return None
    try:
        rel = Path(path).relative_to(Path(root))
    except ValueError:
        try:
            rel = Path(path).resolve().relative_to(Path(root).resolve())
        except (OSError, ValueError):
            return None
    return rel.parts[0] if len(rel.parts) > 1 else None


def find_item(items: Iterable[LibraryItem], kind: Kind, folder: str) -> LibraryItem | None:
    return next((i for i in items if i.kind == kind and i.folder == folder), None)


def item_tmdb_id(item: LibraryItem, fallback: dict[tuple[str, str], int]) -> int | None:
    raw = item.ids.get("tmdb")
    if raw and raw.isdigit():
        return int(raw)
    return fallback.get((item.kind, item.folder))


def art_ids(item: LibraryItem, tmdb_id: int | None, config) -> ArtIds:
    key = tmdb_key(config)
    ids = ArtIds(tmdb=tmdb_id, imdb=item.ids.get("imdb"))
    raw_tvdb = item.ids.get("tvdb")
    if raw_tvdb and raw_tvdb.isdigit():
        ids.tvdb = int(raw_tvdb)
    if item.kind == "show":
        ids.seasons = [s.number for s in item.seasons]
        if ids.tvdb is None and tmdb_id and fanart_key(config):
            ids.tvdb = tvdb_id_for(tmdb_id, key)
    if tmdb_id and key:
        details = (
            movie_details(tmdb_id, key) if item.kind == "movie" else show_details(tmdb_id, key)
        )
        lang = (details or {}).get("original_language")
        if isinstance(lang, str) and lang.isalpha() and len(lang) <= 3:
            ids.language = lang.lower()
    return ids


def candidates_for(item: LibraryItem, ids: ArtIds, config) -> tuple[list[Candidate], list[dict]]:
    """Every source's candidates, ranked, and which sources ran (with their state)."""
    out: list[Candidate] = []
    sources_state = []
    for source in art_sources.build_sources(tmdb_key(config), fanart_key(config)):
        try:
            found = source.list_images(item.kind, ids)
            sources_state.append(
                {"key": source.key, "label": source.label, "ok": True, "count": len(found)}
            )
            out.extend(found)
        except Exception as exc:  # noqa: BLE001 - one source failing never hides the others
            logger.warning(f"Art source {source.key} failed ({type(exc).__name__})")
            sources_state.append(
                {"key": source.key, "label": source.label, "ok": False, "count": 0}
            )
    return art_sources.rank(out, ids.language), sources_state


# --- writing ---------------------------------------------------------------------


@dataclass
class WriteResult:
    path: str  # relative to the library root
    width: int
    height: int


def target_folder(
    config, kind: Kind, folder: str, slot: str, season: int | None
) -> tuple[Path, str]:
    """The folder and file base a slot is written to, confined to the library."""
    base_dir = library_art.item_dir(root_for(config, kind), folder)
    if slot == "season":
        if kind != "show" or season is None:
            raise ArtError("Season posters are for shows, with a season number.")
        return library_art.season_dir(base_dir, season), library_art.SEASON_POSTER_BASE
    spec = library_art.SLOT_BY_KEY.get(slot)  # type: ignore[arg-type]
    if spec is None or kind not in spec.kinds:
        raise ArtError("That kind of art isn't used for this item.")
    return base_dir, spec.base


def write_art(
    config, kind: Kind, folder: str, slot: str, season: int | None, data: bytes
) -> WriteResult:
    target_dir, base = target_folder(config, kind, folder, slot, season)
    path, info = library_art.write_slot(target_dir, base, data)
    library_art.library_index.invalidate()
    return WriteResult(
        library_art.relative_to_root(path, root_for(config, kind)), info.width, info.height
    )


def clear_art(config, kind: Kind, folder: str, slot: str, season: int | None) -> list[str]:
    target_dir, base = target_folder(config, kind, folder, slot, season)
    removed = library_art.clear_slot(target_dir, base)
    library_art.library_index.invalidate()
    root = root_for(config, kind)
    return [library_art.relative_to_root(p, root) for p in removed]


def source_for_url(config, source: str, url: str):
    for s in art_sources.build_sources(tmdb_key(config), fanart_key(config)):
        if s.key == source:
            if not s.allows(url):
                raise ArtError("That image isn't one of this source's.")
            return s
    raise ArtError("That source isn't set up.")


def download(config, source: str | None, url: str) -> bytes:
    """Fetch a candidate (checked against its source) or a pasted link."""
    if source:
        source_for_url(config, source, url)
    return art_sources.fetch_image(url)


# --- collections -------------------------------------------------------------------


def movie_media_files(config, folder: str) -> tuple[Path, list[Path]]:
    d = library_art.item_dir(root_for(config, "movie"), folder)
    return d, [d / name for name in library_art._media_files(d)]


def nfo_state_for(item: LibraryItem, config) -> str:
    if not item.media_files:
        return "none"
    try:
        d = library_art.item_dir(root_for(config, "movie"), item.folder)
    except ArtError:
        return "none"
    states = {
        collection_nfo.nfo_state(collection_nfo.nfo_path_for(d / f)) for f in item.media_files
    }
    if "foreign" in states:
        return "foreign"
    return "engram" if states == {"engram"} else "none"


def write_movie_collection(
    config, folder: str, tmdb_id: int, collection: CollectionRef
) -> list[str]:
    _, files = movie_media_files(config, folder)
    written = collection_nfo.write_collection(files, tmdb_id, collection)
    library_art.library_index.invalidate()
    root = root_for(config, "movie")
    return [library_art.relative_to_root(p.resolve(), root) for p in written]


def remove_movie_collection(config, folder: str) -> list[str]:
    _, files = movie_media_files(config, folder)
    removed = collection_nfo.remove_collection(files)
    library_art.library_index.invalidate()
    root = root_for(config, "movie")
    return [library_art.relative_to_root(p.resolve(), root) for p in removed]


def movie_collections(
    items: list[LibraryItem], fallback: dict[tuple[str, str], int], config, *, fetch: bool
) -> dict[str, tuple[int | None, CollectionRef | None]]:
    """folder -> (tmdb id, collection) for every movie, fetching misses when ``fetch``."""
    key = tmdb_key(config)
    movies = [i for i in items if i.kind == "movie"]

    def one(item: LibraryItem):
        tmdb_id = item_tmdb_id(item, fallback)
        if not tmdb_id:
            return item.folder, (None, None)
        details = movie_details(tmdb_id, key, cached_only=not fetch)
        return item.folder, (tmdb_id, collection_of(details))

    if not fetch:
        return dict(one(i) for i in movies)
    with ThreadPoolExecutor(max_workers=6) as pool:
        return dict(pool.map(one, movies))


# --- the add-time hook -----------------------------------------------------------------

_background: set[asyncio.Task] = set()
HOOK_TIMEOUT_SECONDS = 60


def schedule_on_added(job_id: int) -> None:
    """Fire-and-forget: never raises, never delays the add."""
    try:
        loop = asyncio.get_running_loop()
        task = loop.create_task(_on_added_guarded(job_id))
        _background.add(task)
        task.add_done_callback(_background.discard)
    except Exception as exc:  # noqa: BLE001
        logger.warning(f"Job {job_id}: art/collection hook not started ({type(exc).__name__})")


async def _on_added_guarded(job_id: int) -> None:
    try:
        await asyncio.wait_for(on_added(job_id), timeout=HOOK_TIMEOUT_SECONDS)
    except Exception as exc:  # noqa: BLE001 - one log line, never a failed add
        logger.warning(
            f"Job {job_id}: art/collection for the new title skipped ({type(exc).__name__}: {exc})"
        )


async def on_added(job_id: int) -> None:
    """Write the collection and/or top art for the title a finished job added."""
    from sqlmodel import select

    from app.database import async_session
    from app.models.disc_job import DiscJob, DiscTitle
    from app.services.config_service import get_config

    config = await get_config()
    want_collection = bool(getattr(config, "art_write_collection_on_add", False))
    want_art = bool(getattr(config, "art_fetch_on_add", False))
    if not (want_collection or want_art):
        return
    async with async_session() as session:
        job = await session.get(DiscJob, job_id)
        if job is None or not job.tmdb_id:
            return
        kind: Kind = (
            "movie"
            if str(getattr(job.content_type, "value", job.content_type)) == "movie"
            else "show"
        )
        paths = (
            (
                await session.execute(
                    select(DiscTitle.organized_to).where(DiscTitle.job_id == job_id)
                )
            )
            .scalars()
            .all()
        )
    root = root_for(config, kind)
    folder = next((f for f in (folder_under_root(p, root) for p in paths) if f), None)
    if not folder:
        return
    await asyncio.to_thread(
        _apply_on_added, config, kind, folder, int(job.tmdb_id), want_collection, want_art
    )


def _apply_on_added(
    config, kind: Kind, folder: str, tmdb_id: int, want_collection: bool, want_art: bool
) -> None:
    key = tmdb_key(config)
    if want_collection and kind == "movie":
        collection = collection_of(movie_details(tmdb_id, key))
        if collection:
            try:
                write_movie_collection(config, folder, tmdb_id, collection)
            except ArtError as exc:
                logger.info(f"Collection for {folder} not written: {exc}")
    if want_art:
        item = library_art.describe_item(
            Path(root_for(config, kind)), library_art.item_dir(root_for(config, kind), folder), kind
        )
        ids = art_ids(item, tmdb_id, config)
        candidates, _ = candidates_for(item, ids, config)
        for slot in ("poster", "backdrop", "logo"):
            if item.art.get(slot):
                continue  # never replace art that is already there
            best = next((c for c in candidates if c.slot == slot), None)
            if best is None:
                continue
            try:
                write_art(config, kind, folder, slot, None, download(config, best.source, best.url))
            except ArtError as exc:
                logger.info(f"{slot} for {folder} not written: {exc}")
