"""Library gaps: what each TV show in the library is missing, and which disc holds it."""

from __future__ import annotations

from datetime import date
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

from app.api import library_routes
from app.database import get_session
from app.main import app
from app.models import AppConfig, DiscJob, DiscTitle
from app.models.disc_job import ContentType, JobState, TitleState
from app.services.history_view import CANCELLED_MESSAGE
from app.services.library_gaps import (
    DiscHint,
    add_disc_numbers,
    build_report,
    disc_hints_from_titles,
    episodes_in_name,
    parse_show_folder,
    scan_tv_library,
)
from tests.unit.conftest import _unit_session_factory

TODAY = date(2026, 12, 12)
GOT = "Game of Thrones (2011) {tmdb-1399}"


def _touch(root: Path, *parts: str) -> None:
    path = root.joinpath(*parts)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"")


def _library(root: Path) -> Path:
    # S1: E1-E9 (E1+E2 as one double file), no E10. S2: E1, E3, E7-E10.
    _touch(root, GOT, "Season 01", "Game of Thrones - S01E01E02.mkv")
    for ep in range(3, 10):
        _touch(root, GOT, "Season 01", f"Game of Thrones - S01E{ep:02d} - Title.mkv")
    for ep in (1, 3, 7, 8, 9, 10):
        _touch(root, GOT, "Season 02", f"Game of Thrones - S02E{ep:02d}.mkv")
    # Not episodes: an extra, a hidden sidecar, a subtitle.
    _touch(root, GOT, "Extras", "Game of Thrones - S01E10.mkv")
    _touch(root, GOT, "Season 01", "._Game of Thrones - S01E10.mkv")
    _touch(root, GOT, "Season 01", "Game of Thrones - S01E10.srt")
    # A show without an id.
    _touch(root, "Firefly (2002)", "Season 01", "Firefly - S01E01.mkv")
    # An empty show folder is not listed.
    (root / "Empty Show (2020) {tmdb-5}").mkdir()
    return root


def _season(number: int, count: int, air_date: str | None = "2011-04-17") -> dict:
    return {"season_number": number, "episode_count": count, "air_date": air_date}


GOT_DETAILS = {
    "seasons": [
        _season(0, 14, "2010-12-05"),
        _season(1, 10),
        _season(2, 10, "2012-04-01"),
        _season(3, 10, "2013-03-31"),
        _season(9, 6, None),  # announced, not aired
    ],
    "last_episode_to_air": {"season_number": 8, "episode_number": 6},
}


def _roster(season: int, count: int) -> list[dict]:
    return [
        {"episode_number": n, "name": f"S{season}E{n} name", "air_date": "2012-04-01"}
        for n in range(1, count + 1)
    ]


class StubSource:
    def __init__(self, details: dict | None = None, *, fail: bool = False) -> None:
        self.details = details if details is not None else GOT_DETAILS
        self.fail = fail
        self.show_calls: list[int] = []
        self.season_calls: list[tuple[int, int]] = []

    def show(self, tmdb_id: int) -> dict | None:
        self.show_calls.append(tmdb_id)
        if self.fail:
            raise ConnectionError("TMDB is down")
        return self.details

    def season(self, tmdb_id: int, season: int) -> list[dict]:
        self.season_calls.append((tmdb_id, season))
        if self.fail:
            return []
        return _roster(season, 10)


class TestNames:
    def test_show_folder(self):
        assert parse_show_folder(GOT) == ("Game of Thrones", 2011, 1399)
        assert parse_show_folder("Frasier (1993) [tmdbid-3452]") == ("Frasier", 1993, 3452)
        assert parse_show_folder("Firefly") == ("Firefly", None, None)

    def test_episode_codes(self):
        assert episodes_in_name("Show - S01E03.mkv") == (1, [3])
        assert episodes_in_name("Show - S01E03 - The Title.mkv") == (1, [3])
        assert episodes_in_name("Show - S01E01E02.mkv") == (1, [1, 2])
        assert episodes_in_name("Show - S01E01-E03.mkv") == (1, [1, 2, 3])
        assert episodes_in_name("Show - Behind the scenes.mkv") is None


class TestScan:
    def test_reads_episodes_by_show(self, tmp_path):
        shows = {s.folder: s for s in scan_tv_library(_library(tmp_path))}
        assert set(shows) == {GOT, "Firefly (2002)"}
        got = shows[GOT]
        assert got.tmdb_id == 1399
        # The double file counts for E1 and E2; Extras, sidecars and .srt don't count.
        assert got.episodes[1] == set(range(1, 10))
        assert got.episodes[2] == {1, 3, 7, 8, 9, 10}
        assert shows["Firefly (2002)"].tmdb_id is None


class TestReport:
    def _report(self, tmp_path, source, hints=None, **kwargs):
        scans = scan_tv_library(_library(tmp_path))
        return {s.folder: s for s in build_report(scans, source, hints or {}, TODAY, **kwargs)}

    def test_gaps_per_season(self, tmp_path):
        source = StubSource()
        got = self._report(tmp_path, source)[GOT]
        assert got.status == "checked"
        seasons = {s.season_number: s for s in got.seasons}
        # Specials are left out (the library has none); season 9 hasn't aired.
        assert set(seasons) == {1, 2, 3}

        s1 = seasons[1]
        assert s1.status == "gaps"
        assert [m.episode_number for m in s1.missing] == [10]
        assert s1.missing[0].name == "S1E10 name"
        assert s1.episode_count == 10

        assert [m.episode_number for m in seasons[2].missing] == [2, 4, 5, 6]

        # A season the library has none of: not started, all of it missing,
        # and no roster fetched for it (TMDB's count is enough).
        s3 = seasons[3]
        assert s3.status == "not_started"
        assert len(s3.missing) == 10
        assert (1399, 3) not in source.season_calls

        assert got.present_count == 15
        assert got.episode_count == 30
        assert got.missing_count == 15

    def test_complete_season_needs_no_roster(self, tmp_path):
        source = StubSource()
        _touch(tmp_path, GOT, "Season 01", "Game of Thrones - S01E10.mkv")
        got = self._report(tmp_path, source)[GOT]
        assert got.seasons[0].status == "complete"
        assert (1399, 1) not in source.season_calls

    def test_specials_when_the_library_has_some(self, tmp_path):
        _touch(tmp_path, GOT, "Specials", "Game of Thrones - S00E01.mkv")
        got = self._report(tmp_path, StubSource())[GOT]
        assert got.seasons[0].season_number == 0

    def test_show_without_tmdb_id(self, tmp_path):
        firefly = self._report(tmp_path, StubSource())["Firefly (2002)"]
        assert firefly.status == "not_checked"
        assert "tmdb" in (firefly.reason or "")
        assert firefly.present_count == 1
        assert firefly.seasons[0].status == "unchecked"
        assert firefly.seasons[0].present == [1]

    def test_tmdb_failing(self, tmp_path):
        got = self._report(tmp_path, StubSource(fail=True))[GOT]
        assert got.status == "unavailable"
        assert got.reason
        assert got.present_count == 15
        assert [s.present for s in got.seasons][0] == list(range(1, 10))

    def test_no_tmdb_key(self, tmp_path):
        got = self._report(tmp_path, None, unavailable_reason="No TMDB API key is set")[GOT]
        assert got.status == "unavailable"
        assert got.reason == "No TMDB API key is set"

    def test_season_roster_failing_falls_back_to_the_count(self, tmp_path):
        class NoRosters(StubSource):
            def season(self, tmdb_id, season):
                raise TimeoutError

        got = self._report(tmp_path, NoRosters())[GOT]
        s1 = got.seasons[0]
        assert [m.episode_number for m in s1.missing] == [10]
        assert s1.missing[0].name == ""
        assert s1.reason

    def test_gives_up_on_tmdb_after_repeated_failures(self, tmp_path):
        for n in range(4):
            _touch(tmp_path, f"Show {n} {{tmdb-{100 + n}}}", "Season 01", f"Show {n} - S01E01.mkv")
        source = StubSource(fail=True)
        report = self._report(tmp_path, source)
        assert all(s.status == "unavailable" for s in report.values() if s.tmdb_id)
        assert len(source.show_calls) == 2

    def test_disc_hints_on_missing_episodes(self, tmp_path):
        hints = {(1399, 1, 10): [DiscHint(job_id=7, volume_label="GOTUHD_S1_D4_B5", disc_number=4)]}
        got = self._report(tmp_path, StubSource(), hints)[GOT]
        assert got.seasons[0].missing[0].discs[0].volume_label == "GOTUHD_S1_D4_B5"
        assert got.seasons[1].missing[0].discs == []


class TestDiscNumbers:
    def _got(self, tmp_path):
        scans = scan_tv_library(_library(tmp_path))
        return {s.folder: s for s in build_report(scans, StubSource(), {}, TODAY)}[GOT]

    def test_missing_episodes_get_the_discs_number(self, tmp_path):
        got = self._got(tmp_path)
        add_disc_numbers(got, "Blu-Ray Order", {"S02E04": "S02E05", "S01E01": "S01E02"})
        assert got.disc_order == "Blu-Ray Order"
        s2 = {m.episode_number: m.disc_code for m in got.seasons[1].missing}
        # Only the missing episode the discs renumber; S01E01 is in the library.
        assert s2 == {2: None, 4: "S02E05", 5: None, 6: None}
        assert got.seasons[0].missing[0].disc_code is None

    def test_nothing_said_when_no_missing_episode_is_renumbered(self, tmp_path):
        got = self._got(tmp_path)
        add_disc_numbers(got, "Blu-Ray Order", {"S01E01": "S01E02"})
        assert got.disc_order is None
        assert all(m.disc_code is None for s in got.seasons for m in s.missing)


class TestDiscHints:
    def test_from_history(self):
        rows = [
            # newest first: (tmdb_id, job_id, label, disc, matched_episode, namespace)
            (1399, 9, "GOTUHD_S1_D4_B5", 4, "S01E10", "tmdb"),
            (1399, 8, "GOTUHD_S1_D4_B5", 4, "S01E10", "tmdb"),  # same disc, older job
            (1399, 5, "GOTUHD_S2_D1_B1", 1, "S02E01-E02", "tmdb"),
            (1399, 4, "GOT_TVDB", 1, "S01E10", "tvdb"),  # other numbering
            (1399, 3, "GOTUHD_S1_D4_B5", 4, "extra", "tmdb"),
        ]
        hints = disc_hints_from_titles(rows, lambda _id: "tmdb")
        assert hints[(1399, 1, 10)] == [
            DiscHint(job_id=9, volume_label="GOTUHD_S1_D4_B5", disc_number=4)
        ]
        assert hints[(1399, 2, 1)][0].job_id == 5
        assert hints[(1399, 2, 2)][0].job_id == 5


@pytest.fixture
async def client():
    async def override_get_session():
        async with _unit_session_factory() as session:
            yield session

    library_routes.clear_cache()
    app.dependency_overrides[get_session] = override_get_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac
    app.dependency_overrides.clear()
    library_routes.clear_cache()


@pytest.mark.asyncio
class TestRoute:
    async def test_lists_gaps_with_the_disc_from_a_cancelled_rip(
        self, client, tmp_path, monkeypatch
    ):
        tv = _library(tmp_path / "tv")
        async with _unit_session_factory() as session:
            session.add(AppConfig(library_tv_path=str(tv), tmdb_api_key="test-key"))
            job = DiscJob(
                drive_id="D:",
                volume_label="GOTUHD_S1_D4_B5",
                disc_number=4,
                content_type=ContentType.TV,
                state=JobState.FAILED,
                error_message=CANCELLED_MESSAGE,
                tmdb_id=1399,
            )
            session.add(job)
            await session.commit()
            await session.refresh(job)
            session.add(
                DiscTitle(
                    job_id=job.id,
                    title_index=0,
                    duration_seconds=3600,
                    file_size_bytes=1,
                    state=TitleState.FAILED,
                    matched_episode="S01E10",
                )
            )
            await session.commit()

        source = StubSource()
        monkeypatch.setattr(library_routes.TmdbRosterSource, "show", lambda self, i: GOT_DETAILS)
        monkeypatch.setattr(
            library_routes.TmdbRosterSource, "season", lambda self, i, s: source.season(i, s)
        )

        response = await client.get("/api/library/gaps")
        assert response.status_code == 200
        body = response.json()
        assert body["configured"] is True
        shows = {s["folder"]: s for s in body["shows"]}
        got = shows[GOT]
        assert got["present_count"] == 15 and got["episode_count"] == 30
        s1 = got["seasons"][0]
        assert s1["missing"][0]["episode_number"] == 10
        assert s1["missing"][0]["discs"][0]["volume_label"] == "GOTUHD_S1_D4_B5"
        assert shows["Firefly (2002)"]["status"] == "not_checked"

        # Kept: a second request doesn't walk or ask TMDB again.
        calls = len(source.season_calls)
        await client.get("/api/library/gaps")
        assert len(source.season_calls) == calls
        # refresh walks again.
        await client.get("/api/library/gaps?refresh=true")
        assert len(source.season_calls) > calls

    async def test_missing_episodes_carry_the_discs_number(self, client, tmp_path, monkeypatch):
        from app.core import disc_numbering as dn

        tv = _library(tmp_path / "tv")
        async with _unit_session_factory() as session:
            session.add(AppConfig(library_tv_path=str(tv), tmdb_api_key="test-key"))
            await session.commit()
        monkeypatch.setattr(library_routes.TmdbRosterSource, "show", lambda self, i: GOT_DETAILS)
        monkeypatch.setattr(
            library_routes.TmdbRosterSource, "season", lambda self, i, s: _roster(s, 10)
        )
        asked: list[int] = []

        def numbering(tmdb_id, api_key):
            asked.append(tmdb_id)
            return dn.DiscNumbering(label="Blu-Ray Order", codes={"S01E10": "S01E11"})

        monkeypatch.setattr(dn, "disc_numbering", numbering)

        body = (await client.get("/api/library/gaps")).json()
        got = {s["folder"]: s for s in body["shows"]}[GOT]
        assert got["disc_order"] == "Blu-Ray Order"
        assert got["seasons"][0]["missing"][0]["disc_code"] == "S01E11"
        assert got["seasons"][1]["missing"][0]["disc_code"] is None
        # Asked once, and only for the show that is compared with TMDB.
        assert asked == [1399]

    async def test_tmdb_down_is_not_a_500(self, client, tmp_path, monkeypatch):
        tv = _library(tmp_path / "tv")
        async with _unit_session_factory() as session:
            session.add(AppConfig(library_tv_path=str(tv), tmdb_api_key="test-key"))
            await session.commit()

        def down(self, tmdb_id):
            raise ConnectionError("TMDB is down")

        monkeypatch.setattr(library_routes.TmdbRosterSource, "show", down)
        response = await client.get("/api/library/gaps")
        assert response.status_code == 200
        got = {s["folder"]: s for s in response.json()["shows"]}[GOT]
        assert got["status"] == "unavailable"
        assert got["present_count"] == 15

    async def test_no_library_folder(self, client):
        async with _unit_session_factory() as session:
            session.add(AppConfig(library_tv_path=""))
            await session.commit()
        body = (await client.get("/api/library/gaps")).json()
        assert body["configured"] is False
        assert body["shows"] == []

    async def test_missing_library_folder(self, client, tmp_path):
        async with _unit_session_factory() as session:
            session.add(AppConfig(library_tv_path=str(tmp_path / "nowhere")))
            await session.commit()
        body = (await client.get("/api/library/gaps")).json()
        assert body["configured"] is True
        assert body["reason"] == "Couldn't read the TV library folder"
