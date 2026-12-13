"""Art files in the library: names, atomic writes, clearing, confinement, image checks."""

from __future__ import annotations

import os

import pytest

from app.core import library_art as la
from app.core.library_art import ArtError
from tests.unit.art_fixtures import MOVIE, SHOW, jpeg_bytes, make_library, png_bytes


@pytest.fixture
def lib(tmp_path):
    la.library_index.invalidate()
    return make_library(tmp_path)


class TestNames:
    def test_parse_ids_plex_and_jellyfin_tags(self):
        assert la.parse_ids("The Matrix (1999) {tmdb-603}") == {"tmdb": "603"}
        assert la.parse_ids("Show [tmdbid-1] [tvdbid-2] {imdb-tt0133093}") == {
            "tmdb": "1",
            "tvdb": "2",
            "imdb": "tt0133093",
        }
        assert la.parse_ids("Plain") == {}

    def test_parse_title_year(self):
        assert la.parse_title_year("The Matrix (1999) {tmdb-603}") == ("The Matrix", 1999)
        assert la.parse_title_year("Blade Runner 2049") == ("Blade Runner 2049", None)

    def test_season_number(self):
        assert la.season_number("Season 01") == 1
        assert la.season_number("season 10") == 10
        assert la.season_number("Specials") == 0
        assert la.season_number("Extras") is None

    def test_slot_file_names(self):
        bases = {s.key: s.base for s in la.SLOTS}
        assert bases == {
            "poster": "poster",
            "backdrop": "fanart",
            "logo": "logo",
            "banner": "banner",
            "thumb": "landscape",
            "clearart": "clearart",
            "disc": "disc",
        }
        assert la.SLOT_BY_KEY["disc"].kinds == ("movie",)


class TestImages:
    def test_png_and_jpeg_sizes(self):
        assert la.inspect_image(png_bytes(64, 96)) == la.ImageInfo("png", 64, 96)
        assert la.inspect_image(jpeg_bytes(500, 750)) == la.ImageInfo("jpeg", 500, 750)

    @pytest.mark.parametrize(
        "data",
        [
            b"",
            b"GIF89a" + b"\x00" * 100,
            b"<svg xmlns='http://www.w3.org/2000/svg'></svg>",
            b"RIFF\x00\x00\x00\x00WEBPVP8 ",
            jpeg_bytes()[:-2],  # truncated
            png_bytes()[:-12],  # truncated
            png_bytes(8, 8),  # too small
        ],
    )
    def test_refused(self, data):
        with pytest.raises(ArtError):
            la.inspect_image(data)

    def test_too_big(self):
        with pytest.raises(ArtError, match="20 MB"):
            la.inspect_image(b"\xff\xd8\xff" + b"\x00" * (la.MAX_IMAGE_BYTES + 1))


class TestConfinement:
    def test_item_dir_ok(self, lib):
        movies, _ = lib
        assert la.item_dir(movies, MOVIE) == (movies / MOVIE).resolve()

    @pytest.mark.parametrize("folder", ["..", ".", "", "a/b", "..\\x", "C:x", f"{MOVIE}/Extras"])
    def test_item_dir_refuses_escapes(self, lib, folder):
        movies, _ = lib
        with pytest.raises(ArtError):
            la.item_dir(movies, folder)

    def test_item_dir_missing(self, lib):
        movies, _ = lib
        with pytest.raises(ArtError) as exc:
            la.item_dir(movies, "Nope (2000)")
        assert exc.value.status == 404

    def test_item_dir_unset_root(self):
        with pytest.raises(ArtError):
            la.item_dir("", MOVIE)

    def test_item_dir_refuses_link(self, lib, tmp_path):
        movies, _ = lib
        outside = tmp_path / "outside"
        outside.mkdir()
        try:
            os.symlink(outside, movies / "Linked (2000)", target_is_directory=True)
        except (OSError, NotImplementedError):
            pytest.skip("symlinks not available")
        with pytest.raises(ArtError):
            la.item_dir(movies, "Linked (2000)")

    def test_item_dir_refuses_anything_reported_as_link(self, lib, monkeypatch):
        # Covers junctions too, where creating a real symlink needs privileges.
        movies, _ = lib
        monkeypatch.setattr(la, "_is_link", lambda p: p.name == MOVIE)
        with pytest.raises(ArtError):
            la.item_dir(movies, MOVIE)

    def test_write_refuses_linked_target(self, lib, monkeypatch):
        movies, _ = lib
        folder = la.item_dir(movies, MOVIE)
        monkeypatch.setattr(la, "_is_link", lambda p: p.name == "poster.jpg")
        with pytest.raises(ArtError):
            la.write_slot(folder, "poster", jpeg_bytes())

    def test_season_dir(self, lib):
        _, tv = lib
        show = la.item_dir(tv, SHOW)
        assert la.season_dir(show, 2).name == "Season 02"
        with pytest.raises(ArtError):
            la.season_dir(show, 7)


class TestWriteAndClear:
    def test_write_names_by_format_and_drops_other_extension(self, lib):
        movies, _ = lib
        folder = la.item_dir(movies, MOVIE)
        (folder / "poster.png").write_bytes(png_bytes())
        path, info = la.write_slot(folder, "poster", jpeg_bytes())
        assert path.name == "poster.jpg"
        assert info.format == "jpeg"
        assert not (folder / "poster.png").exists()  # Jellyfin would prefer the stale png
        assert la.current_file(folder, "poster").name == "poster.jpg"
        assert not [p for p in folder.iterdir() if p.name.startswith(".engram-art-")]

    def test_write_png_logo(self, lib):
        movies, _ = lib
        folder = la.item_dir(movies, MOVIE)
        path, _ = la.write_slot(folder, "logo", png_bytes())
        assert path.name == "logo.png"

    def test_write_failure_leaves_no_temp_and_keeps_old(self, lib, monkeypatch):
        movies, _ = lib
        folder = la.item_dir(movies, MOVIE)
        (folder / "poster.jpg").write_bytes(jpeg_bytes(100, 150))

        def boom(*_a):
            raise OSError("disk full")

        monkeypatch.setattr(la.os, "replace", boom)
        with pytest.raises(OSError):
            la.write_slot(folder, "poster", jpeg_bytes())
        assert la.inspect_image((folder / "poster.jpg").read_bytes()).width == 100
        assert not [p for p in folder.iterdir() if p.name.startswith(".engram-art-")]

    def test_invalid_image_not_written(self, lib):
        movies, _ = lib
        folder = la.item_dir(movies, MOVIE)
        with pytest.raises(ArtError):
            la.write_slot(folder, "poster", b"<html>")
        assert la.current_file(folder, "poster") is None

    def test_clear_only_slot_names(self, lib):
        movies, _ = lib
        folder = la.item_dir(movies, MOVIE)
        for name in ("poster.jpg", "poster.png", "poster.nfo", "poster-old.jpg", "folder.jpg"):
            (folder / name).write_bytes(b"x")
        removed = la.clear_slot(folder, "poster")
        assert sorted(p.name for p in removed) == ["poster.jpg", "poster.png"]
        assert sorted(p.name for p in folder.iterdir() if p.is_file()) == [
            "The Matrix (1999) {tmdb-603}.mkv",
            "folder.jpg",
            "poster-old.jpg",
            "poster.nfo",
        ]


class TestWalk:
    def test_walk_lists_items_with_ids_art_and_seasons(self, lib):
        movies, tv = lib
        (movies / MOVIE / "fanart.jpg").write_bytes(jpeg_bytes())
        (tv / SHOW / "Season 01" / "poster.jpg").write_bytes(jpeg_bytes())
        items = la.library_index.get(str(movies), str(tv))
        by = {(i.kind, i.folder): i for i in items}
        matrix = by[("movie", MOVIE)]
        assert matrix.ids == {"tmdb": "603"}
        assert matrix.art["backdrop"] == "fanart.jpg"
        assert matrix.art["poster"] is None
        assert matrix.media_files == ["The Matrix (1999) {tmdb-603}.mkv"]
        show = by[("show", SHOW)]
        assert "disc" not in show.art
        assert [(s.number, s.poster) for s in show.seasons] == [(1, "poster.jpg"), (2, None)]

    def test_index_cached_until_invalidated(self, lib):
        movies, tv = lib
        first = la.library_index.get(str(movies), str(tv))
        (movies / "New (2020)").mkdir()
        assert la.library_index.get(str(movies), str(tv)) is first
        la.library_index.invalidate()
        assert len(la.library_index.get(str(movies), str(tv))) == len(first) + 1

    def test_walk_missing_root(self, tmp_path):
        assert la.walk_root(tmp_path / "nope", "movie") == []
        assert la.walk_root("", "movie") == []
