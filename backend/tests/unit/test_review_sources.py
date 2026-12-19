"""Where a pick came from: the review plan's sources for a disc and its tracks."""

import json

from app.core.review_plan import build_review_plan
from app.core.review_sources import (
    identity_ai_source,
    identity_classification_sources,
    identity_dialogue_source,
    identity_runtime_source,
    identity_sources,
    track_ai_source,
    track_dialogue_source,
    track_discdb_source,
    track_heuristics_source,
    track_sources,
    track_user_source,
)
from tests.fixtures.review_plan_discs import job, title

# The dialogue matcher's match_details as stored for a real Firefly track.
MATCHER_DETAILS = {
    "confidence": 0.72,
    "score": 0.41,
    "score_gap": 0.06,
    "vote_count": 6,
    "target_votes": 10,
    "matches_found": 3,
    "matches_rejected": 1,
    "match_language": "en",
    "runner_ups": [
        {"episode": "S1E3", "score": 0.41, "confidence": 0.72, "vote_count": 6, "target_votes": 10},
        {"episode": "S1E4", "score": 0.35, "confidence": 0.24, "vote_count": 2, "target_votes": 10},
        {"episode": "S1E9", "score": 0.30, "confidence": 0.12, "vote_count": 1, "target_votes": 10},
    ],
    "multi_episode": {"is_multi_episode": False, "reason": "", "codes": ["S01E03"], "runs": []},
}

LLM_SUGGESTION = {
    "episode": 3,
    "confidence": 0.95,
    "reasoning": "Mal and Jayne plan the train robbery; Niska is named twice.",
    "runner_up": {"episode": 4, "confidence": 0.2},
    "model": "claude-haiku",
    "evidence": [
        {"quote": "Niska", "episode": 3, "verified": True},
        {"quote": "the train", "episode": 3, "verified": True},
        {"quote": "Bushwhacked", "episode": 3, "verified": False},
    ],
}


def tv_job(**overrides):
    fields = {
        "content_type": "tv",
        "detected_title": "Firefly",
        "detected_season": 1,
        "tmdb_id": 1437,
        "tmdb_name": "Firefly",
        "tmdb_year": 2002,
        "volume_label": "FIREFLY_D1",
        "classification_source": "tmdb+heuristic",
        "classification_confidence": 0.85,
        "review_reason": None,
    }
    fields.update(overrides)
    return job(**fields)


def by_key(sources):
    return {s.key: s for s in sources}


def rows(source):
    return {d.label: d.value for d in source.details}


# --- tracks ----------------------------------------------------------------------


def test_dialogue_match_shows_its_confidence_samples_and_runners_up():
    track = title(
        1,
        state="matched",
        matched_episode="S01E03",
        match_confidence=0.72,
        match_source="engram",
        details=MATCHER_DETAILS,
    )
    source = track_dialogue_source(track)
    assert source.label == "Dialogue"
    assert source.confidence == 0.72
    assert source.stance == "picked"
    assert source.summary == "Best match S01E03"
    assert rows(source)["Samples"] == "6 of 10 matched"
    assert [d.value for d in source.details if d.label == "Next best"] == [
        "S01E04 24%",
        "S01E09 12%",
    ]
    assert rows(source)["Language"] == "en"


def test_a_confirmed_track_still_shows_the_matchers_original_72():
    # The person kept Engram's match: review wrote 1.0 and "user" over it.
    track = title(
        1,
        state="completed",
        matched_episode="S01E03",
        match_confidence=1.0,
        match_source="user",
        details=MATCHER_DETAILS,
        auto_choice_json=json.dumps(
            {"matched_episode": "S01E03", "confidence": 0.72, "source": "engram", "is_extra": False}
        ),
    )
    sources = track_sources(track, 1)
    assert [s.key for s in sources] == ["you", "dialogue"]
    you, dialogue = sources
    assert dialogue.confidence == 0.72
    assert dialogue.stance == "agrees"
    assert you.confidence is None
    assert you.summary == "You chose S01E03"
    assert rows(you)["Engram had"] == "S01E03 · Dialogue · 72%"


def test_a_person_who_changed_the_episode_shows_the_matcher_disagreeing():
    track = title(
        1,
        matched_episode="S01E05",
        match_confidence=1.0,
        match_source="user",
        details=MATCHER_DETAILS,
        auto_choice_json=json.dumps(
            {"matched_episode": "S01E03", "confidence": 0.72, "source": "engram"}
        ),
    )
    dialogue = by_key(track_sources(track, 1))["dialogue"]
    assert dialogue.stance == "disagrees"
    assert dialogue.confidence == 0.72


def test_ai_suggestion_with_reason_quotes_and_runner_up():
    track = title(
        1,
        matched_episode="S01E03",
        match_confidence=0.41,
        details={**MATCHER_DETAILS, "confidence": 0.41, "llm_suggestion": LLM_SUGGESTION},
    )
    ai = track_ai_source(track, 1)
    assert ai.label == "AI"
    assert ai.confidence == 0.95
    assert ai.summary == "Suggests S01E03"
    assert ai.stance == "agrees"
    assert rows(ai)["Why"].startswith("Mal and Jayne")
    assert rows(ai)["Next best"] == "E04 20%"
    assert rows(ai)["Quotes"] == "2 of 3 found in the dialogue"


def test_ai_auto_accepted_pick_is_the_picker():
    track = title(
        1,
        state="matched",
        matched_episode="S01E03",
        match_confidence=0.95,
        match_source="ai_llm",
        details={**MATCHER_DETAILS, "llm_suggestion": LLM_SUGGESTION, "ai_auto_accepted": True},
    )
    sources = track_sources(track, 1)
    assert sources[0].key == "ai" and sources[0].stance == "picked"
    assert rows(sources[0])["Accepted"] == "Without review"
    assert by_key(sources)["dialogue"].stance == "agrees"


def test_ai_suggestion_for_a_double_length_track_names_both_episodes():
    suggestion = {
        **LLM_SUGGESTION,
        "episode": 1,
        "through_episode": 2,
        "evidence": [
            {"quote": "the motorcade", "episode": 1, "verified": True},
            {"quote": "staff the president", "episode": 2, "verified": True},
            {"quote": "college kids", "episode": 3, "verified": True},
        ],
    }
    track = title(1, matched_episode="S01E01-E02", details={"llm_suggestion": suggestion})
    ai = track_ai_source(track, 1)
    assert ai.summary == "Suggests S01E01-E02"
    assert ai.stance == "agrees"
    # Set to its first episode only, the track is not what the AI said it is.
    half = title(1, matched_episode="S01E01", details={"llm_suggestion": suggestion})
    assert track_ai_source(half, 1).stance == "disagrees"
    assert rows(ai)["Quotes"] == "2 of 2 found in the dialogue"
    assert track_ai_source(track, None).summary == "Suggests Episodes 1 to 2"


def test_ai_without_a_known_season_names_the_episode_number_only():
    track = title(1, details={"llm_suggestion": LLM_SUGGESTION})
    ai = track_ai_source(track, None)
    assert ai.summary == "Suggests Episode 3"
    assert ai.stance == "info"


def test_discdb_mapping_has_no_percentage():
    record = {"source": "hash_match", "episode_title": "The Train Job", "matched_episode": "S01E02"}
    track = title(
        1,
        state="matched",
        matched_episode="S01E02",
        match_confidence=0.99,
        match_source="hash_match",
        details=record,
        discdb_match_details=json.dumps(record),
    )
    source = track_discdb_source(track)
    assert source.confidence is None
    assert source.stance == "picked"
    assert source.summary == "Lists S01E02"
    assert rows(source) == {
        "Title": "The Train Job",
        "From": "TheDiscDB",
        "Matched by": "Track order on the disc",
    }
    # The mapping's 0.99 is not a measurement, so no dialogue badge either.
    assert track_dialogue_source(track) is None


def test_discdb_disagreement_is_read_from_the_review_note():
    details = {
        **MATCHER_DETAILS,
        "discdb_disagreement": {
            "discdb_episode": "S01E04",
            "discdb_episode_title": "Shindig",
            "discdb_source": "network_disc",
        },
    }
    track = title(1, matched_episode="S01E03", match_confidence=0.72, details=details)
    source = track_discdb_source(track)
    assert source.stance == "disagrees"
    assert rows(source)["From"] == "Engram disc network"


def test_skipped_track_shows_only_the_rule_that_set_it_aside():
    track = title(
        5,
        state="skipped",
        duration_seconds=95,
        details={"auto_skipped": True, "reason": "Too short to be an episode (2 min)"},
    )
    sources = track_sources(track, 1)
    assert [s.key for s in sources] == ["heuristics"]
    heuristics = sources[0]
    assert heuristics.confidence is None
    assert heuristics.stance == "info"
    assert heuristics.summary == "Too short to be an episode (2 min)"
    assert rows(heuristics) == {"Rule": "Runtime", "Length": "2 min"}


def test_duplicate_track_names_the_duplicate_rule():
    track = title(4, state="skipped", details={"auto_skipped": True, "duplicate_of": 2})
    assert rows(track_heuristics_source(track))["Rule"] == "Same video as another track"


def test_malformed_json_skips_the_source_without_breaking():
    track = title(
        1,
        matched_episode="S01E03",
        match_source="user",
        match_details="{not json",
        discdb_match_details="[1, 2",
        auto_choice_json="nope",
    )
    sources = track_sources(track, 1)
    assert [s.key for s in sources] == ["you"]
    assert sources[0].details == []


def test_odd_shapes_inside_valid_json_skip_the_source():
    track = title(
        1,
        details={
            "confidence": "high",
            "runner_ups": "S1E3",
            "llm_suggestion": {"episode": "three", "confidence": 2},
        },
    )
    assert track_sources(track, 1) == []


def test_user_extra_and_discard_read_in_words():
    extra = title(1, matched_episode=None, is_extra=True, match_source="user")
    assert track_user_source(extra).summary == "You made it an extra"
    dropped = title(2, matched_episode="skip", state="failed", match_source="user")
    assert track_user_source(dropped).summary == "You discarded it"


def test_unmatched_track_without_evidence_has_no_sources():
    assert track_sources(title(1), 1) == []


# --- the disc ----------------------------------------------------------------------


def test_heuristics_and_tmdb_agreeing_on_the_disc():
    sources = identity_classification_sources(tv_job())
    heuristics, tmdb = sources
    assert heuristics.label == "Heuristics" and heuristics.confidence == 0.85
    assert heuristics.stance == "picked"
    assert rows(heuristics)["Disc label"] == "FIREFLY_D1"
    assert tmdb.confidence is None and tmdb.stance == "agrees"
    assert tmdb.summary == "Firefly (2002) · season 1"


def test_tmdb_alone_shows_its_confidence():
    (tmdb,) = identity_classification_sources(
        tv_job(classification_source="tmdb", classification_confidence=0.7)
    )
    assert tmdb.label == "TMDB" and tmdb.confidence == 0.7 and tmdb.stance == "picked"


def test_discdb_identity_has_no_percentage():
    (discdb,) = identity_classification_sources(
        tv_job(
            classification_source="discdb_hash_match",
            classification_confidence=0.98,
            discdb_slug="firefly-2002",
            discdb_disc_slug="S01D01",
        )
    )
    assert discdb.confidence is None
    assert rows(discdb) == {"Matched by": "Disc fingerprint", "Entry": "firefly-2002 S01D01"}


def test_a_corrected_identity_shows_you_and_engrams_own_pick():
    disc = tv_job(
        detected_title="Frasier",
        tmdb_id=195241,
        tmdb_name="Frasier",
        tmdb_year=2023,
        classification_source="manual_correction",
        classification_confidence=0.85,
        auto_identity_json=json.dumps(
            {
                "title": "Frasier",
                "tmdb_id": 3452,
                "tmdb_name": "Frasier",
                "year": 1993,
                "content_type": "tv",
                "season": 1,
                "source": "tmdb",
                "confidence": 0.81,
            }
        ),
    )
    you, tmdb = identity_classification_sources(disc)
    assert you.stance == "picked" and you.summary == "You named it Frasier (2023) · season 1"
    assert rows(you)["Engram had"] == "Frasier (1993) · season 1"
    assert tmdb.confidence == 0.81 and tmdb.stance == "disagrees"


def test_ai_identity_ready_disagreeing():
    disc = tv_job(
        ai_identity_json=json.dumps(
            {
                "status": "ready",
                "content_type": "tv",
                "tmdb_id": 9999,
                "name": "Serenity",
                "year": "2005",
                "season": None,
                "confidence": 0.62,
                "reason": "The label reads SERENITY on the disc art.",
            }
        )
    )
    ai = identity_ai_source(disc)
    assert ai.confidence == 0.62 and ai.stance == "disagrees"
    assert rows(ai)["Why"] == "The label reads SERENITY on the disc art."


def test_ai_identity_applied_is_the_picker_not_you():
    disc = tv_job(
        classification_source="manual_correction",
        auto_identity_json=json.dumps(
            {"title": "FIREFLY D1", "source": "heuristic", "confidence": 0.6}
        ),
        ai_identity_json=json.dumps(
            {
                "status": "applied",
                "content_type": "tv",
                "tmdb_id": 1437,
                "name": "Firefly",
                "confidence": 0.93,
            }
        ),
    )
    sources = identity_sources(disc)
    assert sources[0].key == "ai" and sources[0].stance == "picked"
    assert "you" not in by_key(sources)


def test_ai_identity_not_sure_and_pending():
    unsure = identity_ai_source(
        tv_job(ai_identity_json=json.dumps({"status": "none", "reason": "The AI was not sure"}))
    )
    assert unsure.stance == "unsure" and unsure.confidence is None
    assert identity_ai_source(tv_job(ai_identity_json=json.dumps({"status": "pending"}))) is None


def test_movie_dialogue_check_and_runtime_warning():
    disc = job(
        runtime_warning="Feature is 146 min; Blade Runner runs 117 min on TMDB.",
        dialogue_check_json=json.dumps(
            {
                "verdict": "disagrees",
                "sentence": "The dialogue names Deckard's successor; this sounds like Blade Runner 2049.",
                "current": {"tmdb_id": 78, "name": "Blade Runner", "year": 1982},
                "suggested": {"tmdb_id": 335984, "name": "Blade Runner 2049", "year": 2017},
                "candidates": [
                    {"tmdb_id": 78, "names_heard": [], "runtime_fits": False},
                    {"tmdb_id": 335984, "names_heard": ["K", "Joi"], "runtime_fits": True},
                ],
                "ai": {
                    "status": "asked",
                    "tmdb_id": 335984,
                    "confidence": 0.9,
                    "reason": "K and Joi.",
                },
                "words": 812,
            }
        ),
    )
    dialogue = identity_dialogue_source(disc)
    assert dialogue.stance == "disagrees" and dialogue.confidence is None
    assert rows(dialogue) == {
        "Words heard": "812",
        "Runtime": "Doesn't fit",
        "Suggests": "Blade Runner 2049 (2017)",
        "AI": "90% · K and Joi.",
    }
    runtime = identity_runtime_source(disc)
    assert (
        runtime.label == "Runtime" and runtime.stance == "disagrees" and runtime.confidence is None
    )


def test_same_name_twins_join_tmdbs_details():
    disc = tv_job(
        classification_source="tmdb",
        classification_confidence=0.6,
        tmdb_id=None,
        candidates_json=json.dumps(
            [
                {"tmdb_id": 3452, "name": "Frasier", "year": "1993"},
                {"tmdb_id": 195241, "name": "Frasier", "year": "2023"},
            ]
        ),
    )
    tmdb = by_key(identity_sources(disc))["tmdb"]
    assert [d.value for d in tmdb.details if d.label == "Same name"] == [
        "Frasier (1993)",
        "Frasier (2023)",
    ]


def test_malformed_identity_json_is_skipped():
    disc = tv_job(
        classification_source="heuristic",
        ai_identity_json="{oops",
        dialogue_check_json="[]",
        auto_identity_json="null",
        candidates_json="{}",
    )
    assert [s.key for s in identity_sources(disc)] == ["heuristics"]


# --- in the plan ---------------------------------------------------------------------


def test_the_plan_carries_sources_for_the_disc_and_each_track():
    disc = tv_job(state="review_needed")
    titles = [
        title(
            1,
            state="matched",
            matched_episode="S01E03",
            match_confidence=0.72,
            match_source="engram",
            details=MATCHER_DETAILS,
        ),
        title(
            2,
            state="skipped",
            duration_seconds=95,
            details={"auto_skipped": True, "reason": "Too short"},
        ),
    ]
    plan = build_review_plan(disc, titles)
    assert [s.key for s in plan.identity_sources] == ["heuristics", "tmdb"]
    tracks = {t.title_index: t for t in plan.tracks}
    assert [s.label for s in tracks[1].sources] == ["Dialogue"]
    assert tracks[1].sources[0].confidence == 0.72
    assert [s.key for s in tracks[2].sources] == ["heuristics"]
