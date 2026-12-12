"""``movie_dialogue_check``: check a movie's identity against its feature's dialogue.

Real cases: the ``Harry Potter_DeathlyHallowsP1`` disc was filed as Part 2, and
``FANTASTIC_BEASTS`` was identified as the documentary "Fantastic Beasts: A
Natural History". With the setting on, the feature is sampled and transcribed
before filing; a clear disagreement holds the movie for review. Everything
external (ffmpeg, ASR, TMDB, the AI) is mocked here.
"""

import importlib
import json

import pytest

from app.core import movie_dialogue as md
from app.core.movie_dialogue import (
    AiOpinion,
    MovieCandidate,
    character_tokens,
    decide,
    excerpt,
    name_evidence,
    names_winner,
    sample_offsets,
    validate_ai_answer,
)
from app.models import DiscJob, JobState
from app.services import movie_dialogue_service as svc
from app.services.job_manager import MOVIE_ALWAYS_REVIEW_REASON
from tests.unit.conftest import _unit_session_factory
from tests.unit.test_movie_always_review import (
    _finalize,
    _job,
    _organize_ok,
    _seed,
    cfg,  # noqa: F401 (pytest fixture)
)
from tests.unit.test_movie_review_conflict import (
    _patch_session_and_ws,  # noqa: F401 (autouse fixture)
    job_manager_module,  # noqa: F401 (pytest fixture)
)

ws_module = importlib.import_module("app.api.websocket")

BLADE_RUNNER = MovieCandidate(
    tmdb_id=78,
    name="Blade Runner",
    year="1982",
    runtime_min=117,
    characters=["Rick Deckard", "Roy Batty", "Rachael", "Gaff", "Dr. Eldon Tyrell", "Pris"],
)
BLADE_RUNNER_2049 = MovieCandidate(
    tmdb_id=335984,
    name="Blade Runner 2049",
    year="2017",
    runtime_min=164,
    characters=["K", "Rick Deckard", "Joi", "Luv", "Niander Wallace", "Lt. Joshi", "Sapper Morton"],
)
BEASTS_FILM = MovieCandidate(
    tmdb_id=259316,
    name="Fantastic Beasts and Where to Find Them",
    year="2016",
    runtime_min=133,
    characters=[
        "Newt Scamander",
        "Tina Goldstein",
        "Jacob Kowalski",
        "Queenie Goldstein",
        "Credence Barebone",
        "Percival Graves",
    ],
)
BEASTS_DOC = MovieCandidate(
    tmdb_id=555,
    name="Fantastic Beasts: A Natural History",
    year="2022",
    runtime_min=50,
    characters=["Self - Presenter", "Himself", "Narrator (voice)"],
)
HP1 = MovieCandidate(
    tmdb_id=12444,
    name="Harry Potter and the Deathly Hallows: Part 1",
    year="2010",
    runtime_min=146,
    characters=["Harry Potter", "Ron Weasley", "Hermione Granger", "Lord Voldemort", "Dobby"],
)
HP2 = MovieCandidate(
    tmdb_id=12445,
    name="Harry Potter and the Deathly Hallows: Part 2",
    year="2011",
    runtime_min=130,
    characters=["Harry Potter", "Ron Weasley", "Hermione Granger", "Lord Voldemort", "Griphook"],
)

WORDS = " and then we went to the house and she said nothing about it " * 5


# ----------------------------------------------------------------------- sampling


class TestSampling:
    def test_three_clips_centred_on_30_50_70_percent(self):
        assert sample_offsets(10_000) == [2955, 4955, 6955]

    @pytest.mark.parametrize("duration", [None, 0, 600, md.MIN_FEATURE_SECONDS - 1])
    def test_short_or_unknown_feature_is_not_sampled(self, duration):
        assert sample_offsets(duration) == []

    def test_clips_stay_inside_the_feature(self):
        for start in sample_offsets(md.MIN_FEATURE_SECONDS):
            assert 0 <= start <= md.MIN_FEATURE_SECONDS - md.SAMPLE_SECONDS

    def test_excerpt_is_short_and_takes_from_each_clip(self):
        text = excerpt(["a " * 500, "", "b " * 500])
        assert len(text) <= md.EXCERPT_CHARS
        assert "a" in text and "b" in text

    def test_excerpt_of_nothing(self):
        assert excerpt(["", "  "]) == ""


# ---------------------------------------------------------------- character names


class TestCharacterTokens:
    def test_drops_common_first_names_titles_and_short_tokens(self):
        tokens = character_tokens(["Rick Deckard", "Dr. Eldon Tyrell", "K", "Lt. Joshi"])
        assert set(tokens) == {"deckard", "eldon", "tyrell", "joshi"}
        assert tokens["deckard"] == "Deckard"

    def test_generic_roles_give_nothing(self):
        assert (
            character_tokens(["Man #2", "Himself", "Voice (voice)", "Doctor", "Police Officer"])
            == {}
        )

    def test_parentheses_and_alternates(self):
        assert set(character_tokens(["Gaff (uncredited)", "Pris / Mary"])) == {"gaff", "pris"}

    def test_lowercase_words_are_not_names(self):
        assert character_tokens(["the creature from beyond"]) == {}


class TestNameEvidence:
    def test_whole_words_case_insensitive(self):
        ev = name_evidence("Where is DECKARD? Tyrell's office. Deckards", [BLADE_RUNNER])
        assert ev[78].heard == ["Deckard", "Tyrell"]

    def test_part_of_a_word_does_not_count(self):
        ev = name_evidence("the paris trip", [BLADE_RUNNER])
        assert ev[78].heard == []

    def test_shared_characters_are_not_distinctive(self):
        ev = name_evidence("Deckard, Tyrell and Rachael", [BLADE_RUNNER, BLADE_RUNNER_2049])
        assert ev[78].distinctive == ["Tyrell", "Rachael"]
        assert ev[335984].heard == ["Deckard"]
        assert ev[335984].distinctive == []

    def test_winner_needs_two_distinctive_names(self):
        ev = name_evidence("Tyrell", [BLADE_RUNNER, BLADE_RUNNER_2049])
        assert names_winner(ev) is None

    def test_winner_needs_to_dominate(self):
        ev = name_evidence("Tyrell Rachael Wallace Joshi", [BLADE_RUNNER, BLADE_RUNNER_2049])
        assert names_winner(ev) is None
        ev = name_evidence("Tyrell Rachael Batty Joshi", [BLADE_RUNNER, BLADE_RUNNER_2049])
        assert names_winner(ev) == 78


# ------------------------------------------------------------------------- AI


class TestValidateAiAnswer:
    cands = [HP1, HP2]

    def test_shortlist_pick(self):
        op = validate_ai_answer(
            {"tmdb_id": 12444, "confidence": 0.9, "reason": "Dobby"}, self.cands
        )
        assert op == AiOpinion(tmdb_id=12444, confidence=0.9, reason="Dobby")

    def test_unknown_id_is_no_opinion(self):
        assert (
            validate_ai_answer({"tmdb_id": 1, "confidence": 0.9, "reason": ""}, self.cands) is None
        )

    @pytest.mark.parametrize(
        "raw",
        [
            None,
            "12444",
            {"tmdb_id": True, "confidence": 1},
            {"tmdb_id": "x", "confidence": 1},
            {"tmdb_id": 12444, "confidence": "high"},
            {"tmdb_id": None, "confidence": 0.9, "other_title": "", "other_year": 2010},
            {"tmdb_id": None, "confidence": 0.9, "other_title": "Heat", "other_year": None},
            {"tmdb_id": None, "confidence": 0.9, "other_title": "Heat", "other_year": 95},
            {"tmdb_id": None, "confidence": 0.9, "other_title": None},
        ],
    )
    def test_invalid_answers_are_no_opinion(self, raw):
        assert validate_ai_answer(raw, self.cands) is None

    def test_off_list_pick_keeps_title_and_year(self):
        op = validate_ai_answer(
            {
                "tmdb_id": None,
                "other_title": " Heat ",
                "other_year": 1995,
                "confidence": 2,
                "reason": "x",
            },
            self.cands,
        )
        assert op.tmdb_id is None and op.other_title == "Heat" and op.other_year == 1995
        assert op.confidence == 1.0

    def test_prompt_carries_label_length_clips_and_cast(self):
        prompt = md.build_ai_prompt(
            volume_label="Harry Potter_DeathlyHallowsP1",
            feature_seconds=146 * 60,
            current=HP2,
            current_name=HP2.name,
            clips=["Dobby is free", ""],
            candidates=[HP1, HP2],
        )
        assert "Harry Potter_DeathlyHallowsP1" in prompt
        assert "146 min" in prompt
        assert 'Clip 1: "Dobby is free"' in prompt and "Clip 2" not in prompt
        assert "id=12444" in prompt and "Griphook" in prompt


# --------------------------------------------------------------------- verdict


def _decide(transcript, current, candidates, ai=None, feature_min=None, current_name=None):
    text = transcript + WORDS
    return decide(
        transcript_words=md.word_count(text),
        feature_seconds=feature_min * 60 if feature_min else None,
        current=current,
        current_name=current_name or (current.name if current else ""),
        candidates=candidates,
        evidence=name_evidence(text, candidates),
        ai=ai,
    )


class TestDecide:
    def test_too_little_dialogue_is_unsure(self):
        v = decide(
            transcript_words=5,
            feature_seconds=None,
            current=BLADE_RUNNER,
            current_name="",
            candidates=[BLADE_RUNNER],
            evidence={},
            ai=None,
        )
        assert v.verdict == "unsure"
        assert "Too little dialogue" in v.sentence

    def test_names_point_to_another_movie(self):
        v = _decide(
            "Deckard. Tyrell wants you. Rachael is a replicant.",
            BLADE_RUNNER_2049,
            [BLADE_RUNNER_2049, BLADE_RUNNER],
        )
        assert v.verdict == "disagrees"
        assert v.suggested is BLADE_RUNNER
        assert v.sentence == (
            "The dialogue names Tyrell and Rachael: this looks like Blade Runner (1982), "
            "not Blade Runner 2049 (2017)."
        )

    def test_names_for_the_current_movie_agree(self):
        v = _decide("Tyrell and Rachael", BLADE_RUNNER, [BLADE_RUNNER, BLADE_RUNNER_2049])
        assert v.verdict == "agrees"
        assert "Tyrell and Rachael" in v.sentence

    def test_fantastic_beasts_documentary_vs_film(self):
        v = _decide(
            "Newt, put the case down. Mr Kowalski, Tina will help. Queenie!",
            BEASTS_DOC,
            [BEASTS_DOC, BEASTS_FILM],
            feature_min=133,
        )
        assert v.verdict == "disagrees"
        assert v.suggested is BEASTS_FILM

    def test_names_overruled_by_an_ai_pick_elsewhere(self):
        v = _decide(
            "Tyrell and Rachael",
            BLADE_RUNNER_2049,
            [BLADE_RUNNER_2049, BLADE_RUNNER],
            ai=AiOpinion(tmdb_id=335984, confidence=0.7, reason=""),
        )
        assert v.verdict == "unsure"

    def test_names_overruled_by_runtime(self):
        v = _decide(
            "Tyrell and Rachael",
            BLADE_RUNNER_2049,
            [BLADE_RUNNER_2049, BLADE_RUNNER],
            feature_min=164,
        )
        assert v.verdict == "unsure"

    def test_deathly_hallows_ai_and_runtime_disagree(self):
        """Shared characters cancel out; the AI and the 146-min feature decide."""
        v = _decide(
            "Harry, Hermione, Ron, we have to go",
            HP2,
            [HP2, HP1],
            ai=AiOpinion(tmdb_id=12444, confidence=0.9, reason="the hunt for the Horcruxes"),
            feature_min=146,
        )
        assert v.verdict == "disagrees"
        assert v.suggested is HP1
        assert "146-minute feature" in v.sentence
        assert (
            "Part 1 (2010), not Harry Potter and the Deathly Hallows: Part 2 (2011)" in v.sentence
        )

    def test_unsure_ai_is_not_enough(self):
        v = _decide(
            "Harry, Hermione",
            HP2,
            [HP2, HP1],
            ai=AiOpinion(tmdb_id=12444, confidence=0.6, reason=""),
            feature_min=146,
        )
        assert v.verdict == "unsure"

    def test_ai_pick_whose_runtime_does_not_fit_is_not_enough(self):
        v = _decide(
            "Harry, Hermione",
            HP2,
            [HP2, HP1],
            ai=AiOpinion(tmdb_id=12444, confidence=0.95, reason=""),
            feature_min=130,
        )
        assert v.verdict == "unsure"

    def test_ai_agreeing_with_current(self):
        v = _decide(
            "Harry, Hermione",
            HP2,
            [HP2, HP1],
            ai=AiOpinion(tmdb_id=12445, confidence=0.8, reason=""),
            feature_min=130,
        )
        assert v.verdict == "agrees"

    def test_no_evidence_is_unsure(self):
        v = _decide("", HP2, [HP2, HP1])
        assert v.verdict == "unsure"

    def test_without_a_tmdb_id_the_name_is_compared(self):
        v = _decide("Tyrell and Rachael", None, [BLADE_RUNNER], current_name="Blade Runner")
        assert v.verdict == "agrees"
        v = _decide("Tyrell and Rachael", None, [BLADE_RUNNER], current_name="BLADE_RUNNER_2049")
        assert v.verdict == "disagrees"
        assert v.sentence.endswith("not BLADE_RUNNER_2049.")


# ------------------------------------------------------------------- the service


def _input(**kw):
    base = dict(
        job_id=7,
        volume_label="FANTASTIC_BEASTS",
        tmdb_id=555,
        name=BEASTS_DOC.name,
        year=2022,
        candidates_json=None,
        feature_path="/staging/title_t00.mkv",
        feature_seconds=133 * 60,
    )
    base.update(kw)
    return svc.DialogueInput(**base)


def _config(**kw):
    from types import SimpleNamespace

    base = dict(
        tmdb_api_key="k",
        ai_provider="anthropic",
        ai_api_key="",
        ai_model="",
        ai_local_base_url="",
    )
    base.update(kw)
    return SimpleNamespace(**base)


@pytest.fixture
def fake_io(monkeypatch):
    """Mock ASR and TMDB; returns a dict the test can tune."""
    state = {
        "clips": ["Newt, put the case down.", "Mr Kowalski! Tina!", "Queenie" + WORDS],
        "movies": {555: BEASTS_DOC, 259316: BEASTS_FILM},
        "search": {
            "FANTASTIC BEASTS": [(259316, BEASTS_FILM.name, "2016"), (555, BEASTS_DOC.name, "2022")]
        },
        "transcribe_calls": [],
    }

    def _transcribe(path, offsets, seconds=md.SAMPLE_SECONDS):
        state["transcribe_calls"].append((path, offsets))
        if isinstance(state["clips"], Exception):
            raise state["clips"]
        return state["clips"]

    def _fetch(tmdb_id, api_key, source):
        m = state["movies"].get(int(tmdb_id))
        if m is None:
            return None
        return MovieCandidate(**{**m.__dict__, "source": source})

    def _search(query, api_key, year=None):
        return state["search"].get(query, [])

    monkeypatch.setattr(svc, "transcribe_samples", _transcribe)
    monkeypatch.setattr(svc, "fetch_candidate", _fetch)
    monkeypatch.setattr(svc, "search_movies", _search)
    return state


class TestService:
    async def test_fantastic_beasts_disagrees_with_evidence_stored(self, fake_io):
        out = await svc.check_movie_dialogue(_input(), _config())
        assert out["verdict"] == "disagrees"
        assert out["suggested"] == {"tmdb_id": 259316, "name": BEASTS_FILM.name, "year": "2016"}
        assert out["current"]["tmdb_id"] == 555
        film = next(c for c in out["candidates"] if c["tmdb_id"] == 259316)
        # "Tina" is a common first name, so it does not count.
        assert film["distinctive_names"][:3] == ["Newt", "Kowalski", "Queenie"]
        assert film["runtime_fits"] is True
        assert out["ai"] == {"status": "not_configured"}
        assert out["excerpt"].startswith("Newt, put the case down.")
        assert fake_io["transcribe_calls"] == [("/staging/title_t00.mkv", sample_offsets(133 * 60))]
        json.dumps(out)  # stored as JSON

    async def test_stored_candidates_join_the_shortlist(self, fake_io):
        fake_io["search"] = {}
        out = await svc.check_movie_dialogue(
            _input(candidates_json=json.dumps([{"tmdb_id": 259316, "name": "x", "year": ""}])),
            _config(),
        )
        assert [c["source"] for c in out["candidates"]] == ["current", "stored"]
        assert out["verdict"] == "disagrees"

    async def test_asr_failure_is_unsure(self, fake_io):
        fake_io["clips"] = RuntimeError("ffmpeg exploded")
        out = await svc.check_movie_dialogue(_input(), _config())
        assert out["verdict"] == "unsure"
        assert out["error"] == "RuntimeError"

    async def test_tmdb_failure_is_unsure(self, fake_io, monkeypatch):
        def _boom(*a, **k):
            raise ConnectionError("no network")

        monkeypatch.setattr(svc, "fetch_candidate", _boom)
        out = await svc.check_movie_dialogue(_input(), _config())
        assert out["verdict"] == "unsure"

    async def test_timeout_is_unsure(self, fake_io, monkeypatch):
        import asyncio

        async def _slow(inp, config):
            await asyncio.sleep(5)

        monkeypatch.setattr(svc, "_check", _slow)
        monkeypatch.setattr(svc, "CHECK_TIMEOUT_SECONDS", 0.01)
        out = await svc.check_movie_dialogue(_input(), _config())
        assert out["verdict"] == "unsure"
        assert out["error"] == "timeout"

    async def test_no_tmdb_key_is_unsure_without_transcribing(self, fake_io):
        out = await svc.check_movie_dialogue(_input(), _config(tmdb_api_key=""))
        assert out["verdict"] == "unsure"
        assert fake_io["transcribe_calls"] == []

    async def test_short_feature_is_not_transcribed(self, fake_io):
        out = await svc.check_movie_dialogue(_input(feature_seconds=600), _config())
        assert out["verdict"] == "unsure"
        assert fake_io["transcribe_calls"] == []

    async def test_ai_pick_is_used(self, fake_io, monkeypatch):
        fake_io["clips"] = ["Harry, Hermione, Ron" + WORDS]
        fake_io["movies"] = {12444: HP1, 12445: HP2}
        fake_io["search"] = {"Harry Potter Deathly Hallows Part 1": [(12444, HP1.name, "2010")]}
        prompts = []

        async def _ai(config, prompt, candidates):
            prompts.append(prompt)
            return AiOpinion(tmdb_id=12444, confidence=0.9, reason="the Horcrux hunt")

        monkeypatch.setattr(svc, "_ask_ai", _ai)
        out = await svc.check_movie_dialogue(
            _input(
                volume_label="Harry Potter_DeathlyHallowsP1",
                tmdb_id=12445,
                name=HP2.name,
                feature_seconds=146 * 60,
            ),
            _config(ai_api_key="sk"),
        )
        assert len(prompts) == 1
        assert out["ai"]["status"] == "answered" and out["ai"]["tmdb_id"] == 12444
        assert out["verdict"] == "disagrees"
        assert out["suggested"]["tmdb_id"] == 12444

    async def test_ai_failure_is_no_opinion(self, fake_io, monkeypatch):
        async def _ai(config, prompt, candidates):
            raise TimeoutError("slow provider")

        monkeypatch.setattr(svc, "_ask_ai", _ai)
        out = await svc.check_movie_dialogue(_input(), _config(ai_api_key="sk"))
        assert out["ai"] == {"status": "failed"}
        # The names alone still decide.
        assert out["verdict"] == "disagrees"

    async def test_off_list_ai_pick_must_resolve_on_tmdb(self, fake_io, monkeypatch):
        async def _ai(config, prompt, candidates):
            return AiOpinion(
                tmdb_id=None, confidence=0.95, reason="", other_title="Heat", other_year=1995
            )

        monkeypatch.setattr(svc, "_ask_ai", _ai)
        monkeypatch.setattr(svc, "resolve_other", lambda title, year, key: None)
        out = await svc.check_movie_dialogue(_input(), _config(ai_api_key="sk"))
        assert out["ai"] == {"status": "unresolved"}

    async def test_off_list_ai_pick_that_resolves_joins_the_shortlist(self, fake_io, monkeypatch):
        fake_io["clips"] = ["Hello there" + WORDS]
        heat = MovieCandidate(tmdb_id=949, name="Heat", year="1995", runtime_min=170, source="ai")

        async def _ai(config, prompt, candidates):
            return AiOpinion(
                tmdb_id=None, confidence=0.95, reason="", other_title="Heat", other_year=1995
            )

        monkeypatch.setattr(svc, "_ask_ai", _ai)
        monkeypatch.setattr(svc, "resolve_other", lambda title, year, key: heat)
        out = await svc.check_movie_dialogue(
            _input(feature_seconds=170 * 60), _config(ai_api_key="sk")
        )
        assert out["ai"]["tmdb_id"] == 949
        assert any(c["tmdb_id"] == 949 and c["source"] == "ai" for c in out["candidates"])


class TestTmdbHelpers:
    def test_fetch_candidate_reads_title_year_runtime_and_characters(self, monkeypatch):
        from app.matcher import tmdb_persistent_cache

        store = {}
        monkeypatch.setattr(tmdb_persistent_cache, "get", lambda k: store.get(k))
        monkeypatch.setattr(tmdb_persistent_cache, "put", lambda k, v, ttl: store.__setitem__(k, v))
        calls = []

        def _get(url, key, params=None):
            calls.append((url, params))
            return {
                "title": "Blade Runner",
                "release_date": "1982-06-25",
                "runtime": 117,
                "credits": {
                    "cast": [
                        {"character": "Roy Batty", "order": 1},
                        {"character": "Rick Deckard", "order": 0},
                    ]
                },
            }

        monkeypatch.setattr(svc, "_get", _get)
        c = svc.fetch_candidate(78, "k", "search")
        assert (c.name, c.year, c.runtime_min) == ("Blade Runner", "1982", 117)
        assert c.characters == ["Rick Deckard", "Roy Batty"]
        assert calls[0][1] == {"append_to_response": "credits"}
        # Cached: no second request.
        svc.fetch_candidate(78, "k", "search")
        assert len(calls) == 1

    def test_fetch_candidate_failure_is_none(self, monkeypatch):
        from app.matcher import tmdb_persistent_cache

        monkeypatch.setattr(tmdb_persistent_cache, "get", lambda k: None)
        monkeypatch.setattr(svc, "_get", lambda *a, **k: None)
        assert svc.fetch_candidate(78, "k", "search") is None

    def test_resolve_other_needs_title_and_year(self, monkeypatch):
        monkeypatch.setattr(
            svc,
            "search_movies",
            lambda q, key, year=None: [
                (1, "Heat Wave", "1995"),
                (2, "Heat", "1986"),
                (949, "Heat", "1995"),
            ],
        )
        monkeypatch.setattr(
            svc, "fetch_candidate", lambda i, key, source: MovieCandidate(i, "Heat", source=source)
        )
        assert svc.resolve_other("heat", 1996, "k").tmdb_id == 949
        assert svc.resolve_other("Heat", 2010, "k") is None


class TestTranscribeSamples:
    def test_transcribes_each_offset_and_cleans_up(self, monkeypatch, tmp_path):
        wavs = []

        class FakeMatcher:
            audio_chunks = {}

            def _model_config(self):
                return {}

            def transcript_file_key(self, path):
                return "fk"

            def _model_key_for(self, model):
                return "mk"

            def _source_key(self, path):
                return path

            def transcribe_chunk_cached(self, path, offset, seconds, model, **kw):
                wav = tmp_path / f"{offset}.wav"
                wav.write_bytes(b"x")
                wavs.append(wav)
                kw["temp_files"].append(str(wav))
                if offset == 2:
                    raise RuntimeError("bad clip")
                return f"text at {offset}"

        monkeypatch.setattr(svc, "_dialogue_matcher", FakeMatcher)
        monkeypatch.setattr("app.matcher.asr_models.get_cached_model", lambda _config: object())
        assert svc.transcribe_samples("f.mkv", [1, 2, 3], 90) == ["text at 1", "", "text at 3"]
        assert not any(w.exists() for w in wavs)


# ------------------------------------------------------------------ the finalize hook


async def _set_identity(job_id, tmdb_id=555, name=BEASTS_DOC.name):
    async with _unit_session_factory() as session:
        job = await session.get(DiscJob, job_id)
        job.tmdb_id = tmdb_id
        job.tmdb_name = name
        job.detected_title = name
        session.add(job)
        await session.commit()


DISAGREES = {
    "verdict": "disagrees",
    "sentence": "The dialogue names Newt, Kowalski and Tina: this looks like Fantastic Beasts "
    "and Where to Find Them (2016), not Fantastic Beasts: A Natural History (2022).",
    "suggested": {"tmdb_id": 259316, "name": BEASTS_FILM.name, "year": "2016"},
}


@pytest.fixture
def fake_check(monkeypatch):
    calls = []
    result = {"value": dict(DISAGREES)}

    async def _check(inp, config):
        calls.append(inp)
        return result["value"]

    monkeypatch.setattr(svc, "check_movie_dialogue", _check)
    return calls, result


@pytest.fixture
def broadcasts(monkeypatch):
    sent = []

    async def _rec(job_id, state=None, **kw):
        sent.append((job_id, state, kw))

    monkeypatch.setattr(ws_module.manager, "broadcast_job_update", _rec)
    return sent


class TestFinalizeHook:
    async def test_setting_off_runs_nothing_and_files(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        fake_check,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 133, False)])

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        assert fake_check[0] == []
        organize.assert_called_once()
        job = await _job(job_id)
        assert job.dialogue_check_json is None

    async def test_disagreement_holds_the_movie_with_the_sentence(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        fake_check,
        broadcasts,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        cfg.movie_dialogue_check = True
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 133, False)])
        await _set_identity(job_id)

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        organize.assert_not_called()
        job = await _job(job_id)
        assert job.state == JobState.REVIEW_NEEDED
        assert job.review_reason == DISAGREES["sentence"]
        assert json.loads(job.dialogue_check_json)["verdict"] == "disagrees"
        # Identity is never switched automatically.
        assert job.tmdb_id == 555
        (inp,) = fake_check[0]
        assert inp.tmdb_id == 555 and inp.feature_seconds == 133 * 60
        assert inp.feature_path.endswith("title_t00.mkv")
        assert any(kw.get("dialogue_check_json") for _, _, kw in broadcasts)
        assert any(kw.get("review_reason") == DISAGREES["sentence"] for _, _, kw in broadcasts)

    @pytest.mark.parametrize("verdict", ["agrees", "unsure"])
    async def test_agree_or_unsure_files_as_usual(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        fake_check,
        verdict,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        cfg.movie_dialogue_check = True
        fake_check[1]["value"] = {"verdict": verdict, "sentence": "s", "suggested": None}
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 133, False)])
        await _set_identity(job_id)

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        organize.assert_called_once()
        job = await _job(job_id)
        assert json.loads(job.dialogue_check_json)["verdict"] == verdict
        assert job.review_reason != "s"

    async def test_always_review_with_disagreement_uses_the_sentence(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        fake_check,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = True
        cfg.movie_dialogue_check = True
        _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 133, False)])

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        job = await _job(job_id)
        assert job.review_reason == DISAGREES["sentence"]
        assert job.review_reason != MOVIE_ALWAYS_REVIEW_REASON

    async def test_missing_feature_file_skips_the_check(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        fake_check,
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        cfg.movie_dialogue_check = True
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 133, False)])
        (tmp_path / "title_t00.mkv").unlink()

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        assert fake_check[0] == []
        organize.assert_called_once()

    async def test_job_changed_during_the_check_stops_the_finalize(
        self,
        tmp_path,
        monkeypatch,
        cfg,  # noqa: F811
        job_manager_module,  # noqa: F811
    ):
        cfg.always_review = False
        cfg.movie_dialogue_check = True
        organize = _organize_ok(monkeypatch, tmp_path / "lib" / "x.mkv")
        job_id, _ = await _seed(tmp_path, specs=[(0, 133, False)])

        async def _check(inp, config):
            # A person re-identifies the disc while the check runs.
            await _set_identity(job_id, tmdb_id=259316, name=BEASTS_FILM.name)
            return dict(DISAGREES)

        monkeypatch.setattr(svc, "check_movie_dialogue", _check)

        await _finalize(job_manager_module, job_id, tmp_path, monkeypatch)

        organize.assert_not_called()
        job = await _job(job_id)
        assert job.dialogue_check_json is None
        assert job.state == JobState.RIPPING


class TestReidentifyClears:
    def test_reidentify_clears_the_dialogue_check(self):
        """The re-identify path clears it next to runtime_warning (source check)."""
        import inspect

        from app.services import identification_coordinator

        src = inspect.getsource(identification_coordinator)
        i = src.index("job.runtime_warning = None")
        assert "job.dialogue_check_json = None" in src[i : i + 600]
