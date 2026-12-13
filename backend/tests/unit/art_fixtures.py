"""Tiny real images and a temp library for the art tests (no network anywhere)."""

from __future__ import annotations

import struct
import zlib
from pathlib import Path


def png_bytes(width: int = 64, height: int = 96) -> bytes:
    def chunk(kind: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + kind
            + data
            + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)
        )

    raw = b"".join(b"\x00" + b"\x80\x80\x80" * width for _ in range(height))
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


def jpeg_bytes(width: int = 500, height: int = 750) -> bytes:
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    sof = (
        b"\xff\xc0"
        + struct.pack(">HBHHB", 17, 8, height, width, 3)
        + b"\x01\x11\x00\x02\x11\x01\x03\x11\x01"
    )
    return b"\xff\xd8" + app0 + sof + b"\x00" * 64 + b"\xff\xd9"


MOVIE = "The Matrix (1999) {tmdb-603}"
MOVIE_FILE = "The Matrix (1999) {tmdb-603}.mkv"
SEQUEL = "The Matrix Reloaded (2003) {tmdb-604}"
SHOW = "Frasier (1993) {tmdb-3452}"


def make_library(tmp_path: Path) -> tuple[Path, Path]:
    movies = tmp_path / "library" / "movies"
    tv = tmp_path / "library" / "tv"
    (movies / MOVIE / "Extras").mkdir(parents=True)
    (movies / MOVIE / MOVIE_FILE).write_bytes(b"\x1a\x45\xdf\xa3")
    (movies / SEQUEL).mkdir(parents=True)
    (movies / SEQUEL / f"{SEQUEL}.mkv").write_bytes(b"\x1a\x45\xdf\xa3")
    (movies / "Unnamed Movie (2001)").mkdir()
    (movies / "Unnamed Movie (2001)" / "Unnamed Movie (2001).mkv").write_bytes(b"x")
    (tv / SHOW / "Season 01").mkdir(parents=True)
    (tv / SHOW / "Season 02").mkdir()
    (tv / SHOW / "Season 01" / "Frasier - S01E01.mkv").write_bytes(b"x")
    return movies, tv
