"""Planning and applying edits of a filed disc (app.services.history_edits).

Every test works on small real files under pytest's ``tmp_path``.
"""

from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import history_edits as he

CFG = SimpleNamespace(
    naming_season_format="Season {season:02d}",
    naming_episode_format="{show} - S{season:02d}E{episode:02d}",
    naming_movie_format="{title} ({year})",
    naming_movie_file_format="",
    naming_tv_show_format="{show}",
    tmdb_api_key="",
)


def _write(path: Path, text: str = "video") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    return path


@pytest.fixture
def roots(tmp_path):
    tv = tmp_path / "library" / "tv"
    movies = tmp_path / "library" / "movies"
    tv.mkdir(parents=True)
    movies.mkdir(parents=True)
    return he.Roots(tv=tv, movies=movies, cfg=CFG)


def _track(title_id, index, path, episode=None, *, extra=False, edition=None, filed=True):
    return he.TrackInfo(
        title_id=title_id,
        title_index=index,
        organized_to=str(path) if path else None,
        matched_episode=episode,
        is_extra=extra,
        edition=edition,
        filed=filed,
    )


def _tv_job(tracks, *, title="Firefly", season=1, year=2002, tmdb_id=None):
    return he.JobInfo(
        job_id=7,
        content_type="tv",
        title=title,
        tmdb_name=None,
        tmdb_id=tmdb_id,
        year=year,
        season=season,
        disc_number=1,
        episode_namespace="tmdb",
        tracks=tuple(tracks),
    )


def _movie_job(tracks, *, title="Blade Runner", year=1982, tmdb_name="Blade Runner"):
    return he.JobInfo(
        job_id=9,
        content_type="movie",
        title=title,
        tmdb_name=tmdb_name,
        tmdb_id=78,
        year=year,
        season=None,
        disc_number=1,
        episode_namespace=None,
        tracks=tuple(tracks),
    )


def _codes(plan):
    return [p.code for p in plan.problems]


# ---------------------------------------------------------------------------
# Track edits
# ---------------------------------------------------------------------------


class TestTrackPlan:
    def test_rename_to_another_episode(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "s1e4"), roots)

        assert plan.problems == []
        assert plan.summary == "Track 1: S01E03 → S01E04"
        assert [(m.source, m.target) for m in plan.moves] == [
            (str(src), str(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E04.mkv"))
        ]
        fields = {c.field: c.after for c in plan.changes}
        assert fields["matched_episode"] == "S01E04"
        assert plan.token and plan.can_apply()

    def test_conflict_when_the_target_exists(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E04.mkv", "other")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)

        assert _codes(plan) == ["target_exists"]
        assert plan.moves == []
        assert not plan.can_apply()
        assert not plan.record_only_possible

    def test_conflict_counts_another_container_of_the_same_episode(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E04.mp4", "other")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)
        assert _codes(plan) == ["target_exists"]

    def test_missing_source_offers_record_only(self, roots):
        gone = roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv"
        job = _tv_job([_track(1, 0, gone, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E05"), roots)

        assert _codes(plan) == ["source_missing"]
        assert not plan.can_apply()
        assert plan.record_only_possible
        assert plan.can_apply(record_only=True)

    def test_turn_into_an_extra_and_back(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        job = _tv_job([_track(1, 2, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "extra"), roots)
        target = roots.tv / "Firefly" / "Season 01" / "Extras" / "Firefly Disc 1 Extra t02.mkv"
        assert [m.target for m in plan.moves] == [str(target)]
        assert {c.field: c.after for c in plan.changes}["is_extra"] is True

        he.apply_moves(plan.moves, roots.all())
        back = _tv_job([_track(1, 2, target, None, extra=True)])
        plan = he.plan_track_change(back, he.TrackChange(1, "episode", "S01E03"), roots)
        assert [m.target for m in plan.moves] == [str(src)]
        assert plan.summary == "Track 3: Extra → S01E03"

    def test_nothing_to_change(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E03"), roots)
        assert _codes(plan) == ["nothing_to_change"]
        assert not plan.can_apply()

    def test_unfiled_track_has_nothing_to_move(self, roots):
        job = _tv_job([_track(1, 0, None, None, filed=False)])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E01"), roots)
        assert _codes(plan) == ["not_filed"]

    def test_bad_episode_code(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "banana"), roots)
        assert _codes(plan) == ["invalid_request"]

    def test_unknown_track(self, roots):
        with pytest.raises(LookupError):
            he.plan_track_change(_tv_job([]), he.TrackChange(5, "extra"), roots)

    def test_movie_edition_and_extra(self, roots):
        folder = roots.movies / "Blade Runner (1982)"
        src = _write(folder / "Blade Runner (1982).mkv")
        job = _movie_job([_track(1, 0, src)])
        plan = he.plan_track_change(job, he.TrackChange(1, "movie", edition="Final Cut"), roots)
        assert [m.target for m in plan.moves] == [
            str(folder / "Blade Runner (1982) {edition-Final Cut}.mkv")
        ]
        _write(folder / "Extras" / "Extra 1.mkv")
        plan = he.plan_track_change(job, he.TrackChange(1, "extra"), roots)
        assert [m.target for m in plan.moves] == [str(folder / "Extras" / "Extra 2.mkv")]

    def test_track_kind_must_fit_the_disc(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        plan = he.plan_track_change(
            _tv_job([_track(1, 0, src, "S01E03")]), he.TrackChange(1, "movie"), roots
        )
        assert "invalid_request" in _codes(plan)


class TestPathSafety:
    def test_source_outside_the_library_is_refused(self, roots, tmp_path):
        outside = _write(tmp_path / "elsewhere" / "Firefly - S01E03.mkv")
        job = _tv_job([_track(1, 0, outside, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)
        assert _codes(plan) == ["outside_library"]
        assert plan.moves == []

    def test_dotdot_in_a_recorded_path_is_resolved_first(self, roots, tmp_path):
        _write(tmp_path / "secret.mkv")
        sneaky = roots.tv / ".." / ".." / "secret.mkv"
        job = _tv_job([_track(1, 0, sneaky, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)
        assert _codes(plan) == ["outside_library"]

    def test_title_cannot_climb_out_of_the_library(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_identity_change(
            job, he.IdentityChange("../../escape", "tv", season=1), roots
        )
        # The organizer strips path separators, so the name stays one folder deep.
        for move in plan.moves:
            assert he.inside_roots(Path(move.target), roots.all())

    def test_apply_refuses_a_move_outside_the_library(self, roots, tmp_path):
        src = _write(roots.tv / "a.mkv")
        move = he.Move(1, "media", str(src), str(tmp_path / "out.mkv"))
        with pytest.raises(he.MoveFailed):
            he.apply_moves([move], roots.all())
        assert src.exists()

    def test_root_itself_is_not_inside(self, roots):
        assert not he.inside_roots(roots.tv, roots.all())


# ---------------------------------------------------------------------------
# Identity edits
# ---------------------------------------------------------------------------


class TestIdentityPlan:
    def test_wrong_season_moves_every_filed_track(self, roots):
        s1 = roots.tv / "Firefly" / "Season 01"
        e1 = _write(s1 / "Firefly - S01E01.mkv")
        e2 = _write(s1 / "Firefly - S01E02.mkv")
        extra = _write(s1 / "Extras" / "Firefly Disc 1 Extra t05.mkv")
        job = _tv_job(
            [
                _track(1, 0, e1, "S01E01"),
                _track(2, 1, e2, "S01E02"),
                _track(3, 5, extra, None, extra=True),
                _track(4, 6, None, "skip", filed=False),
            ]
        )
        plan = he.plan_identity_change(
            job, he.IdentityChange("Firefly", "tv", tmdb_id=1437, year=2002, season=2), roots
        )
        s2 = roots.tv / "Firefly" / "Season 02"
        assert plan.problems == []
        assert {(m.source, m.target) for m in plan.moves} == {
            (str(e1), str(s2 / "Firefly - S02E01.mkv")),
            (str(e2), str(s2 / "Firefly - S02E02.mkv")),
            (str(extra), str(s2 / "Extras" / "Firefly Disc 1 Extra t05.mkv")),
        }
        disc = {c.field: c.after for c in plan.changes if c.title_id is None}
        assert disc["detected_season"] == 2
        assert disc["tmdb_id"] == 1437
        assert ("matched_episode", "S02E01") in {
            (c.field, c.after) for c in plan.changes if c.title_id == 1
        }
        assert str(s1) in plan.folders_to_tidy

    def test_wrong_movie(self, roots):
        old = roots.movies / "Blade Runner (1982)"
        main = _write(old / "Blade Runner (1982).mkv")
        extra = _write(old / "Extras" / "Extra 1.mkv")
        job = _movie_job([_track(1, 0, main), _track(2, 3, extra, extra=True)])
        plan = he.plan_identity_change(
            job,
            he.IdentityChange("Blade Runner 2049", "movie", tmdb_id=335984, year=2017),
            roots,
        )
        new = roots.movies / "Blade Runner 2049 (2017)"
        assert {(m.source, m.target) for m in plan.moves} == {
            (str(main), str(new / "Blade Runner 2049 (2017).mkv")),
            (str(extra), str(new / "Extras" / "Extra 1.mkv")),
        }

    def test_type_change_is_refused(self, roots):
        plan = he.plan_identity_change(
            _movie_job([]), he.IdentityChange("Firefly", "tv", season=1), roots
        )
        assert _codes(plan) == ["invalid_request"]

    def test_missing_library_root(self, roots):
        plan = he.plan_identity_change(
            _tv_job([]),
            he.IdentityChange("Firefly", "tv", season=2),
            he.Roots(tv=None, movies=roots.movies, cfg=CFG),
        )
        assert _codes(plan) == ["not_configured"]

    def test_token_changes_when_the_library_does(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        change = he.TrackChange(1, "episode", "S01E04")
        first = he.plan_track_change(job, change, roots)
        again = he.plan_track_change(job, change, roots)
        assert first.token == again.token
        _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E04.mkv", "new")
        assert he.plan_track_change(job, change, roots).token != first.token


# ---------------------------------------------------------------------------
# Sidecars
# ---------------------------------------------------------------------------


class TestSidecars:
    def test_found_by_the_video_stem(self, tmp_path):
        video = _write(tmp_path / "Show - S01E01.mkv")
        keep = [
            _write(tmp_path / "Show - S01E01.en.srt"),
            _write(tmp_path / "Show - S01E01.en.forced.srt"),
            _write(tmp_path / "Show - S01E01.nfo"),
            _write(tmp_path / "Show - S01E01-thumb.jpg"),
        ]
        _write(tmp_path / "Show - S01E01-E02.mkv")  # another episode, not a sidecar
        _write(tmp_path / "Show - S01E01-E02.nfo")  # that episode's sidecar
        _write(tmp_path / "Show - S01E011.srt")
        _write(tmp_path / "notes.txt")
        assert he.find_sidecars(video) == sorted(keep)

    def test_move_with_their_video(self, roots):
        s1 = roots.tv / "Firefly" / "Season 01"
        src = _write(s1 / "Firefly - S01E03.mkv")
        srt = _write(s1 / "Firefly - S01E03.en.srt", "subs")
        nfo = _write(s1 / "Firefly - S01E03.nfo", "meta")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)
        assert {(m.role, Path(m.target).name) for m in plan.moves} == {
            ("media", "Firefly - S01E04.mkv"),
            ("sidecar", "Firefly - S01E04.en.srt"),
            ("sidecar", "Firefly - S01E04.nfo"),
        }
        he.apply_moves(plan.moves, roots.all())
        assert (s1 / "Firefly - S01E04.en.srt").read_text() == "subs"
        assert not srt.exists() and not nfo.exists()

    def test_a_sidecar_in_the_way_blocks(self, roots):
        s1 = roots.tv / "Firefly" / "Season 01"
        src = _write(s1 / "Firefly - S01E03.mkv")
        _write(s1 / "Firefly - S01E03.en.srt")
        _write(s1 / "Firefly - S01E04.en.srt", "someone else's")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)
        assert _codes(plan) == ["target_exists"]
        assert not plan.can_apply()


# ---------------------------------------------------------------------------
# Applying
# ---------------------------------------------------------------------------


class TestApply:
    def test_moves_and_tidies_the_emptied_folder(self, roots):
        s1 = roots.tv / "Firefly" / "Season 01"
        e1 = _write(s1 / "Firefly - S01E01.mkv", "one")
        job = _tv_job([_track(1, 0, e1, "S01E01")])
        plan = he.plan_identity_change(job, he.IdentityChange("Firefly", "tv", season=2), roots)
        done, created = he.apply_moves(plan.moves, roots.all())
        assert len(done) == 1
        assert (roots.tv / "Firefly" / "Season 02" / "Firefly - S02E01.mkv").read_text() == "one"
        assert created == [roots.tv / "Firefly" / "Season 02"]
        removed = he.tidy_folders(plan.folders_to_tidy, roots.all())
        assert removed == [str(s1)]
        assert (roots.tv / "Firefly").is_dir()  # still holds Season 02

    def test_a_folder_with_anything_left_in_it_stays(self, roots):
        s1 = roots.tv / "Firefly" / "Season 01"
        e1 = _write(s1 / "Firefly - S01E01.mkv")
        _write(s1 / ".hidden")
        job = _tv_job([_track(1, 0, e1, "S01E01")])
        plan = he.plan_identity_change(job, he.IdentityChange("Firefly", "tv", season=2), roots)
        he.apply_moves(plan.moves, roots.all())
        assert he.tidy_folders(plan.folders_to_tidy, roots.all()) == []
        assert s1.is_dir()

    def test_never_removes_the_library_root(self, roots):
        assert he.tidy_folders([str(roots.tv)], roots.all()) == []
        assert roots.tv.is_dir()

    def test_refuses_to_overwrite_a_file_that_appeared(self, roots):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv", "mine")
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)
        late = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E04.mkv", "theirs")
        with pytest.raises(he.MoveFailed):
            he.apply_moves(plan.moves, roots.all())
        assert late.read_text() == "theirs"
        assert src.read_text() == "mine"

    def test_rolls_back_when_a_move_fails_part_way(self, roots, monkeypatch):
        s1 = roots.tv / "Firefly" / "Season 01"
        e1 = _write(s1 / "Firefly - S01E01.mkv", "one")
        e2 = _write(s1 / "Firefly - S01E02.mkv", "two")
        job = _tv_job([_track(1, 0, e1, "S01E01"), _track(2, 1, e2, "S01E02")])
        plan = he.plan_identity_change(job, he.IdentityChange("Firefly", "tv", season=2), roots)
        assert len(plan.moves) == 2

        real = he.move_without_overwrite
        calls = {"n": 0}

        def flaky(src, dst):
            calls["n"] += 1
            if calls["n"] == 2:
                raise PermissionError("file in use")
            return real(src, dst)

        monkeypatch.setattr(he, "move_without_overwrite", flaky)
        with pytest.raises(he.MoveFailed) as failure:
            he.apply_moves(plan.moves, roots.all())
        assert failure.value.rolled_back is True
        assert e1.read_text() == "one" and e2.read_text() == "two"
        assert not (roots.tv / "Firefly" / "Season 02").exists()

    def test_reports_what_could_not_be_put_back(self, roots, monkeypatch):
        s1 = roots.tv / "Firefly" / "Season 01"
        e1 = _write(s1 / "Firefly - S01E01.mkv")
        e2 = _write(s1 / "Firefly - S01E02.mkv")
        job = _tv_job([_track(1, 0, e1, "S01E01"), _track(2, 1, e2, "S01E02")])
        plan = he.plan_identity_change(job, he.IdentityChange("Firefly", "tv", season=2), roots)
        real = he.move_without_overwrite
        calls = {"n": 0}

        def broken(src, dst):
            calls["n"] += 1
            if calls["n"] >= 2:
                raise PermissionError("locked")
            return real(src, dst)

        monkeypatch.setattr(he, "move_without_overwrite", broken)
        with pytest.raises(he.MoveFailed) as failure:
            he.apply_moves(plan.moves, roots.all())
        assert failure.value.rolled_back is False
        assert len(failure.value.stuck) == 1

    def test_undo_moves_puts_files_back(self, roots):
        src = _write(roots.tv / "a" / "x.mkv", "x")
        move = he.Move(1, "media", str(src), str(roots.tv / "b" / "y.mkv"))
        done, created = he.apply_moves([move], roots.all())
        assert he.undo_moves(done, created) == []
        assert src.read_text() == "x"
        assert not (roots.tv / "b").exists()

    def test_move_without_overwrite_refuses_an_existing_target(self, tmp_path):
        a = _write(tmp_path / "a.mkv", "a")
        b = _write(tmp_path / "b.mkv", "b")
        with pytest.raises(FileExistsError):
            he.move_without_overwrite(a, b)
        assert b.read_text() == "b" and a.exists()

    def test_cross_device_is_a_warning_not_a_block(self, roots, monkeypatch):
        src = _write(roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv")
        devices = iter([1, 2])
        monkeypatch.setattr(he, "_device", lambda path: next(devices))
        job = _tv_job([_track(1, 0, src, "S01E03")])
        plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)
        warning = next(p for p in plan.problems if p.code == "cross_device")
        assert warning.blocking is False
        assert plan.can_apply()


@pytest.mark.skipif(os.name == "nt", reason="symlinks need privileges on Windows")
def test_symlink_pointing_outside_is_refused(roots, tmp_path):
    real = _write(tmp_path / "outside.mkv")
    link = roots.tv / "Firefly" / "Season 01" / "Firefly - S01E03.mkv"
    link.parent.mkdir(parents=True)
    link.symlink_to(real)
    job = _tv_job([_track(1, 0, link, "S01E03")])
    plan = he.plan_track_change(job, he.TrackChange(1, "episode", "S01E04"), roots)
    assert _codes(plan) == ["outside_library"]
