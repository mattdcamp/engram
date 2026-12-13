"""Artwork files beside the media in the library, for Jellyfin and Plex to read.

Engram owns the library folders; Jellyfin and Plex mount them read-only and
pick up images placed beside the media as *local* art on their next scan. So
Engram never calls a media server: it writes a file with a name both servers
know, in the item's own folder.

Names, and who reads them (Jellyfin source: ``MediaBrowser.LocalMetadata/
Images/LocalImageProvider.cs``; Plex: "Local Media Assets" support articles,
"Use local assets" on):

============  ==================  =========================  ==================
Slot          File                Jellyfin reads as          Plex
============  ==================  =========================  ==================
poster        ``poster.jpg``      Primary                    poster
backdrop      ``fanart.jpg``      Backdrop                   background
logo          ``logo.png``        Logo                       clear logo
banner        ``banner.jpg``      Banner                     banner (TV shows)
thumb         ``landscape.jpg``   Thumb (before thumb.jpg)   not read
clearart      ``clearart.png``    Art                        not read
disc          ``disc.png``        Disc (movies only)         not read
season        ``Season NN/poster.jpg``  season Primary       not verified
============  ==================  =========================  ==================

The extension follows the image's real format (``.jpg`` for JPEG, ``.png`` for
PNG), whatever the slot. Jellyfin prefers ``.png`` over ``.jpg`` when both
exist under one name, so writing a slot removes the slot's other extensions:
an old ``poster.png`` must not outrank a new ``poster.jpg``.

Only those names are ever written or deleted, only inside an item folder that
is a direct child of a configured library root, never through a link.
"""

from __future__ import annotations

import os
import re
import struct
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Literal

Kind = Literal["movie", "show"]
SlotKey = Literal["poster", "backdrop", "logo", "banner", "thumb", "clearart", "disc"]

# Extensions a slot's file may carry. Only JPEG and PNG are written (Plex reads
# no WebP); the others are recognised so a slot's leftovers are cleared too.
ART_EXTENSIONS: tuple[str, ...] = (".jpg", ".jpeg", ".png", ".webp")
WRITE_EXTENSIONS = {"jpeg": ".jpg", "png": ".png"}

MAX_IMAGE_BYTES = 20 * 1024 * 1024
MIN_IMAGE_SIDE = 32


@dataclass(frozen=True)
class Slot:
    key: SlotKey
    label: str
    base: str  # file name without extension
    kinds: tuple[Kind, ...]
    # What TMDB / fanart.tv call it, for the candidate lists.
    prefers_png: bool = False


SLOTS: tuple[Slot, ...] = (
    Slot("poster", "Poster", "poster", ("movie", "show")),
    Slot("backdrop", "Backdrop", "fanart", ("movie", "show")),
    Slot("logo", "Logo", "logo", ("movie", "show"), prefers_png=True),
    Slot("banner", "Banner", "banner", ("movie", "show")),
    Slot("thumb", "Thumb", "landscape", ("movie", "show")),
    Slot("clearart", "Clear art", "clearart", ("movie", "show"), prefers_png=True),
    # Jellyfin reads disc art for videos and box sets only, not for a series.
    Slot("disc", "Disc", "disc", ("movie",), prefers_png=True),
)
SLOT_BY_KEY = {s.key: s for s in SLOTS}
SEASON_POSTER_BASE = "poster"

# Ids Engram's (and Jellyfin's) folder naming puts in a folder name.
_ID_PATTERNS = {
    "tmdb": re.compile(r"[\{\[]tmdb(?:id)?-(\d+)[\}\]]", re.IGNORECASE),
    "tvdb": re.compile(r"[\{\[]tvdb(?:id)?-(\d+)[\}\]]", re.IGNORECASE),
    "imdb": re.compile(r"[\{\[]imdb(?:id)?-(tt\d+)[\}\]]", re.IGNORECASE),
}
_YEAR_RE = re.compile(r"\((\d{4})\)")
_ID_TAG_RE = re.compile(r"\s*[\{\[](?:tmdb|tvdb|imdb)(?:id)?-[^\}\]]*[\}\]]", re.IGNORECASE)
_SEASON_DIR_RE = re.compile(r"^season\s*(\d{1,3})$", re.IGNORECASE)

MEDIA_SUFFIXES = (".mkv", ".mp4", ".m4v", ".avi", ".ts", ".m2ts", ".mov", ".wmv")

# A library of tens of thousands of folders is not expected; stop well before
# a walk could tie up a worker thread for long on a slow network share.
MAX_ITEMS_PER_ROOT = 20000


class ArtError(Exception):
    """A refusal with a reason a person can read. ``status`` is the HTTP code."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


# --- folder names ---------------------------------------------------------


def parse_ids(folder_name: str) -> dict[str, str]:
    """The ids a folder name carries: ``{"tmdb": "603", "imdb": "tt0133093"}``."""
    out: dict[str, str] = {}
    for key, pattern in _ID_PATTERNS.items():
        m = pattern.search(folder_name)
        if m:
            out[key] = m.group(1)
    return out


def parse_title_year(folder_name: str) -> tuple[str, int | None]:
    """The display title and year of ``Name (Year) {tmdb-N}``."""
    name = _ID_TAG_RE.sub("", folder_name).strip()
    year = None
    m = _YEAR_RE.search(name)
    if m:
        year = int(m.group(1))
        name = (name[: m.start()] + name[m.end() :]).strip()
    return name.strip(" -") or folder_name, year


def season_number(dir_name: str) -> int | None:
    if dir_name.lower() == "specials":
        return 0
    m = _SEASON_DIR_RE.match(dir_name.strip())
    return int(m.group(1)) if m else None


# --- confinement ----------------------------------------------------------


def _is_link(path: Path) -> bool:
    try:
        return path.is_symlink() or bool(getattr(path, "is_junction", lambda: False)())
    except OSError:
        return True


def item_dir(root: str | Path | None, folder: str) -> Path:
    """The item folder ``folder`` under ``root``, refusing anything else.

    ``folder`` must be a single plain name (no separators, no ``..``), name an
    existing directory that is not a link, and resolve strictly inside the
    resolved root. The same rule the organizer's containment checks use:
    compare resolved paths by component, never by string prefix.
    """
    if not root or str(root).strip() in ("", "."):
        raise ArtError("That library folder is not set in Settings.", 404)
    if (
        not folder
        or folder in (".", "..")
        or "/" in folder
        or "\\" in folder
        or "\x00" in folder
        or ":" in folder
    ):
        raise ArtError("Not a library folder.", 400)
    root_path = Path(root)
    try:
        resolved_root = root_path.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise ArtError("The library folder can't be read.", 404) from exc
    candidate = root_path / folder
    if _is_link(candidate):
        raise ArtError("Not a library folder.", 400)
    try:
        resolved = candidate.resolve(strict=True)
    except (OSError, RuntimeError) as exc:
        raise ArtError("No such item in the library.", 404) from exc
    if resolved.parent != resolved_root or not resolved.is_dir():
        raise ArtError("Not a library folder.", 400)
    return resolved


def season_dir(show_dir: Path, season: int) -> Path:
    """The existing season folder for ``season`` inside ``show_dir`` (not a link)."""
    try:
        entries = list(os.scandir(show_dir))
    except OSError as exc:
        raise ArtError("The show folder can't be read.", 404) from exc
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False) and season_number(entry.name) == season:
                path = Path(entry.path)
                if path.resolve().parent == show_dir:
                    return path
        except OSError:
            continue
    raise ArtError(f"No season {season} folder.", 404)


def slot_paths(folder: Path, base: str) -> list[Path]:
    return [folder / f"{base}{ext}" for ext in ART_EXTENSIONS]


def current_file(folder: Path, base: str) -> Path | None:
    """The slot's file as Jellyfin would pick it (png before jpg), or None."""
    order = (".png", ".jpg", ".jpeg", ".webp")
    for ext in order:
        p = folder / f"{base}{ext}"
        try:
            if p.is_file() and not _is_link(p) and p.stat().st_size > 0:
                return p
        except OSError:
            continue
    return None


# --- image checks ---------------------------------------------------------


@dataclass(frozen=True)
class ImageInfo:
    format: Literal["jpeg", "png"]
    width: int
    height: int

    @property
    def extension(self) -> str:
        return WRITE_EXTENSIONS[self.format]

    @property
    def content_type(self) -> str:
        return f"image/{self.format}"


def _png_size(data: bytes) -> tuple[int, int]:
    if len(data) < 24 or data[12:16] != b"IHDR":
        raise ArtError("Not a readable PNG image.")
    return struct.unpack(">II", data[16:24])


_SOF_MARKERS = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}


def _jpeg_size(data: bytes) -> tuple[int, int]:
    i = 2
    n = len(data)
    while i + 4 <= n:
        if data[i] != 0xFF:
            i += 1
            continue
        marker = data[i + 1]
        if marker == 0xFF:
            i += 1
            continue
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        if marker == 0xD9:
            break
        seg_len = struct.unpack(">H", data[i + 2 : i + 4])[0]
        if seg_len < 2:
            break
        if marker in _SOF_MARKERS and i + 9 <= n:
            height, width = struct.unpack(">HH", data[i + 5 : i + 9])
            return width, height
        i += 2 + seg_len
    raise ArtError("Not a readable JPEG image.")


def inspect_image(data: bytes) -> ImageInfo:
    """JPEG or PNG with sane dimensions, by its bytes (never by name or header).

    No image library is bundled, so this checks the magic bytes and reads the
    size from the PNG ``IHDR`` chunk or the JPEG start-of-frame segment. A JPEG
    must also end with its end-of-image marker, so a truncated download is
    refused rather than written as half a poster.
    """
    if not data:
        raise ArtError("The image is empty.")
    if len(data) > MAX_IMAGE_BYTES:
        raise ArtError("The image is over 20 MB.")
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        fmt: Literal["jpeg", "png"] = "png"
        width, height = _png_size(data)
        if b"IEND" not in data[-16:]:
            raise ArtError("The PNG image is incomplete.")
    elif data.startswith(b"\xff\xd8\xff"):
        fmt = "jpeg"
        width, height = _jpeg_size(data)
        if not data.rstrip(b"\x00").endswith(b"\xff\xd9"):
            raise ArtError("The JPEG image is incomplete.")
    else:
        raise ArtError("Only JPEG and PNG images can be used.")
    if width < MIN_IMAGE_SIDE or height < MIN_IMAGE_SIDE or width > 20000 or height > 20000:
        raise ArtError("The image's size is not usable.")
    return ImageInfo(fmt, width, height)


# --- writing --------------------------------------------------------------


def atomic_write(path: Path, data: bytes) -> None:
    """Write ``data`` to ``path`` through a temp file in the same folder + replace.

    No backup is kept: a replaced image is gone (the user chose not to spend
    disk on undo). The temp file is removed if anything fails.
    """
    fd, tmp = tempfile.mkstemp(prefix=".engram-art-", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write_slot(folder: Path, base: str, data: bytes) -> tuple[Path, ImageInfo]:
    """Write ``data`` as ``folder/<base>.<ext>`` and drop the slot's other extensions."""
    info = inspect_image(data)
    target = folder / f"{base}{info.extension}"
    if _is_link(target):
        raise ArtError("The art file is a link; not replacing it.")
    atomic_write(target, data)
    for other in slot_paths(folder, base):
        if other.name.lower() == target.name.lower():
            continue
        _remove_plain_file(other)
    return target, info


def clear_slot(folder: Path, base: str) -> list[Path]:
    """Delete the slot's files (``<base>.jpg|.jpeg|.png|.webp``) in ``folder`` only."""
    removed = []
    for p in slot_paths(folder, base):
        if _remove_plain_file(p):
            removed.append(p)
    return removed


def _remove_plain_file(p: Path) -> bool:
    try:
        if _is_link(p) or not p.is_file():
            return False
        if p.suffix.lower() not in ART_EXTENSIONS:
            return False
        p.unlink()
        return True
    except FileNotFoundError:
        return False


def relative_to_root(path: Path, root: str | Path) -> str:
    try:
        return path.relative_to(Path(root).resolve()).as_posix()
    except ValueError:
        return path.name


# --- the library walk -----------------------------------------------------


@dataclass
class SeasonEntry:
    number: int
    folder: str
    poster: str | None  # file name of the current poster, if any


@dataclass
class LibraryItem:
    kind: Kind
    folder: str
    title: str
    year: int | None
    ids: dict[str, str]
    art: dict[str, str | None]  # slot -> current file name
    media_files: list[str] = field(default_factory=list)  # movies: feature file names
    seasons: list[SeasonEntry] = field(default_factory=list)
    nfo: str | None = None  # movies: the feature's .nfo file name, if present


def _media_files(folder: Path) -> list[str]:
    out = []
    try:
        for entry in os.scandir(folder):
            if (
                entry.is_file(follow_symlinks=False)
                and entry.name.lower().endswith(MEDIA_SUFFIXES)
                and not entry.name.startswith(".")
            ):
                out.append(entry.name)
    except OSError:
        pass
    return sorted(out)


def _art_state(folder: Path, kind: Kind) -> dict[str, str | None]:
    state: dict[str, str | None] = {}
    for slot in SLOTS:
        if kind in slot.kinds:
            p = current_file(folder, slot.base)
            state[slot.key] = p.name if p else None
    return state


def describe_item(root: Path, folder: Path, kind: Kind) -> LibraryItem:
    title, year = parse_title_year(folder.name)
    item = LibraryItem(
        kind=kind,
        folder=folder.name,
        title=title,
        year=year,
        ids=parse_ids(folder.name),
        art=_art_state(folder, kind),
    )
    if kind == "movie":
        item.media_files = _media_files(folder)
        if item.media_files:
            nfo = folder / f"{Path(item.media_files[0]).stem}.nfo"
            if nfo.is_file() and not _is_link(nfo):
                item.nfo = nfo.name
    else:
        seasons = []
        try:
            for entry in os.scandir(folder):
                if not entry.is_dir(follow_symlinks=False):
                    continue
                n = season_number(entry.name)
                if n is None:
                    continue
                p = current_file(Path(entry.path), SEASON_POSTER_BASE)
                seasons.append(SeasonEntry(n, entry.name, p.name if p else None))
        except OSError:
            pass
        item.seasons = sorted(seasons, key=lambda s: s.number)
    return item


def walk_root(root: str | Path | None, kind: Kind) -> list[LibraryItem]:
    """Every item folder directly under ``root``. Links are not followed."""
    if not root or str(root).strip() in ("", "."):
        return []
    try:
        resolved_root = Path(root).resolve(strict=True)
    except (OSError, RuntimeError):
        return []
    items: list[LibraryItem] = []
    try:
        entries = sorted(os.scandir(resolved_root), key=lambda e: e.name.lower())
    except OSError:
        return []
    for entry in entries:
        if len(items) >= MAX_ITEMS_PER_ROOT:
            break
        try:
            if not entry.is_dir(follow_symlinks=False) or entry.name.startswith("."):
                continue
            items.append(describe_item(resolved_root, Path(entry.path), kind))
        except OSError:
            continue
    return items


class LibraryIndex:
    """The walk of both roots, cached for a short while and dropped on any write."""

    TTL_SECONDS = 120.0

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cached: tuple[float, tuple[str, str], list[LibraryItem]] | None = None

    def get(self, movies_root: str | None, tv_root: str | None) -> list[LibraryItem]:
        key = (str(movies_root or ""), str(tv_root or ""))
        with self._lock:
            cached = self._cached
            if cached and cached[1] == key and time.monotonic() - cached[0] < self.TTL_SECONDS:
                return cached[2]
        items = walk_root(movies_root, "movie") + walk_root(tv_root, "show")
        with self._lock:
            self._cached = (time.monotonic(), key, items)
        return items

    def invalidate(self) -> None:
        with self._lock:
            self._cached = None


library_index = LibraryIndex()
