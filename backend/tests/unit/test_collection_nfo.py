"""The minimal collection .nfo: exact text, and never touching an .nfo Engram didn't write."""

from __future__ import annotations

import pytest

from app.core import collection_nfo as cn
from app.core.library_art import ArtError

REF = cn.CollectionRef(2344, "The Matrix Collection")

EXPECTED = (
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n'
    "<!-- Written by Engram: the TMDB id and collection only."
    " Jellyfin fills in the rest from TMDB. -->\n"
    "<movie>\n"
    '  <uniqueid type="tmdb" default="true">603</uniqueid>\n'
    '  <set tmdbcolid="2344">\n'
    "    <name>The Matrix Collection</name>\n"
    "  </set>\n"
    "</movie>\n"
)


def test_exact_xml():
    assert cn.build_nfo(603, REF) == EXPECTED


def test_escapes_names():
    text = cn.build_nfo(1, cn.CollectionRef(5, "Fast & <Furious>"))
    assert "<name>Fast &amp; &lt;Furious&gt;</name>" in text


def test_no_fields_jellyfin_would_keep_over_tmdb():
    text = cn.build_nfo(603, REF)
    for tag in ("<title>", "<plot>", "<lockdata>", "<genre>", "<year>"):
        assert tag not in text


@pytest.fixture
def movie(tmp_path):
    f = tmp_path / "The Matrix (1999) {tmdb-603}.mkv"
    f.write_bytes(b"x")
    return f


def test_write_read_remove(movie):
    written = cn.write_collection([movie], 603, REF)
    nfo = movie.with_suffix(".nfo")
    assert written == [nfo]
    assert nfo.read_text(encoding="utf-8") == EXPECTED
    assert cn.nfo_state(nfo) == "engram"
    assert cn.read_set(nfo) == REF
    # Rewriting Engram's own file is fine.
    cn.write_collection([movie], 603, cn.CollectionRef(2344, "Matrix"))
    assert cn.read_set(nfo).name == "Matrix"
    assert cn.remove_collection([movie]) == [nfo]
    assert not nfo.exists()


def test_foreign_nfo_is_refused_and_untouched(movie):
    nfo = movie.with_suffix(".nfo")
    original = "<movie><title>Mine</title><plot>Kept</plot></movie>"
    nfo.write_text(original, encoding="utf-8")
    assert cn.nfo_state(nfo) == "foreign"
    with pytest.raises(ArtError) as exc:
        cn.write_collection([movie], 603, REF)
    assert exc.value.status == 409
    assert "wasn't written by Engram" in str(exc.value)
    assert nfo.read_text(encoding="utf-8") == original
    assert cn.remove_collection([movie]) == []
    assert nfo.read_text(encoding="utf-8") == original


def test_all_or_nothing_across_versions(tmp_path):
    a = tmp_path / "Movie (2000).mkv"
    b = tmp_path / "Movie (2000) {edition-Director's Cut}.mkv"
    a.write_bytes(b"x")
    b.write_bytes(b"x")
    b.with_suffix(".nfo").write_text("<movie/>", encoding="utf-8")
    with pytest.raises(ArtError):
        cn.write_collection([a, b], 1, REF)
    assert not a.with_suffix(".nfo").exists()


def test_no_media_file():
    with pytest.raises(ArtError):
        cn.write_collection([], 1, REF)
