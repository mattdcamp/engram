"""A movie's TMDB collection, written as a minimal ``.nfo`` beside the movie.

Jellyfin (``MediaBrowser.XbmcMetadata/Parsers/MovieNfoParser.cs``) reads
``<set tmdbcolid="N"><name>X</name></set>`` from ``<video file name>.nfo`` into
the movie's collection name and TMDB collection id. With the library option
"Automatically add to collection" on, its post-scan task
(``CollectionPostScanTask``) groups movies by that exact name into a box set
(two movies or more), kept in Jellyfin's own data folder, so the media folder
needn't be writable by Jellyfin.

Why the file holds nothing else: a local NFO doesn't stop Jellyfin's remote
providers (``MetadataService`` runs TMDB after the local readers unless the
item is locked), and remote data only fills fields the NFO left empty. Every
field written here therefore wins over TMDB for good, so the file carries only
the TMDB id (which also pins the lookup) and the set, and never ``<lockdata>``.
Plex doesn't read ``.nfo`` files.

Engram marks the files it writes with a comment and only ever replaces or
deletes those. A movie with an ``.nfo`` from anywhere else is left alone: the
write is refused with the reason.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from typing import Literal
from xml.sax.saxutils import escape, quoteattr

from app.core.library_art import ArtError, _is_link, atomic_write

ENGRAM_MARKER = "Written by Engram"
MAX_NFO_BYTES = 256 * 1024

NfoState = Literal["none", "engram", "foreign"]


@dataclass(frozen=True)
class CollectionRef:
    tmdb_collection_id: int
    name: str


def build_nfo(tmdb_id: int, collection: CollectionRef) -> str:
    """The exact text written: ids and the set, nothing Jellyfin would keep over TMDB."""
    return (
        '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n'
        f"<!-- {ENGRAM_MARKER}: the TMDB id and collection only."
        " Jellyfin fills in the rest from TMDB. -->\n"
        "<movie>\n"
        f'  <uniqueid type="tmdb" default="true">{int(tmdb_id)}</uniqueid>\n'
        f"  <set tmdbcolid={quoteattr(str(int(collection.tmdb_collection_id)))}>\n"
        f"    <name>{escape(collection.name)}</name>\n"
        "  </set>\n"
        "</movie>\n"
    )


def nfo_path_for(media_file: Path) -> Path:
    return media_file.with_suffix(".nfo")


def nfo_state(path: Path) -> NfoState:
    """Whether ``path`` is absent, Engram's own, or someone else's."""
    try:
        if not path.exists() and not path.is_symlink():
            return "none"
        if _is_link(path) or not path.is_file():
            return "foreign"
        if path.stat().st_size > MAX_NFO_BYTES:
            return "foreign"
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return "foreign"
    return "engram" if ENGRAM_MARKER in text[:400] else "foreign"


def read_set(path: Path) -> CollectionRef | None:
    """The set an Engram-written (or any parseable) NFO names, or None."""
    try:
        if path.stat().st_size > MAX_NFO_BYTES:
            return None
        root = ET.fromstring(path.read_bytes())
    except (OSError, ET.ParseError):
        return None
    node = root.find("set")
    if node is None:
        return None
    name = (node.findtext("name") or node.text or "").strip()
    try:
        cid = int(node.get("tmdbcolid") or 0)
    except ValueError:
        cid = 0
    if not name:
        return None
    return CollectionRef(cid, name)


def write_collection(
    media_files: list[Path], tmdb_id: int, collection: CollectionRef
) -> list[Path]:
    """Write the collection NFO beside every feature file in the folder.

    All or nothing: if any of them already has an NFO Engram didn't write,
    nothing is written and the reason is raised.
    """
    if not media_files:
        raise ArtError("No movie file in that folder.", 404)
    targets = [nfo_path_for(f) for f in media_files]
    foreign = [t.name for t in targets if nfo_state(t) == "foreign"]
    if foreign:
        raise ArtError(
            f"{foreign[0]} already exists and wasn't written by Engram; leaving it alone. "
            "Add the collection to it yourself, or remove it first.",
            409,
        )
    data = build_nfo(tmdb_id, collection).encode("utf-8")
    for t in targets:
        atomic_write(t, data)
    return targets


def remove_collection(media_files: list[Path]) -> list[Path]:
    """Delete the Engram-written NFOs beside the feature files; others are kept."""
    removed = []
    for f in media_files:
        t = nfo_path_for(f)
        if nfo_state(t) == "engram":
            t.unlink()
            removed.append(t)
    return removed
