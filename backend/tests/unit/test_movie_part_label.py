"""A movie-part volume label ("...P1", "..._PT2", "PART_1") names a film, not a season.

A Harry Potter disc labelled ``Harry Potter_DeathlyHallowsP1`` was read as season 1
of a show called "Harry Potter Deathlyhallowsp", so TMDB matched the TV series.
"""

import pytest

from app.core.analyst import DiscAnalyst, TitleInfo
from app.models.disc_job import ContentType


@pytest.mark.parametrize(
    ("label", "expected"),
    [
        ("Harry Potter_DeathlyHallowsP1", ("Harry Potter Deathly Hallows Part 1", None, None)),
        ("Harry Potter_DeathlyHallowsP2", ("Harry Potter Deathly Hallows Part 2", None, None)),
        ("HARRY_POTTER_DEATHLY_HALLOWS_PT2", ("Harry Potter Deathly Hallows Part 2", None, None)),
        ("KILL_BILL_PART_1", ("Kill Bill Part 1", None, None)),
        ("KILL_BILL_PART1", ("Kill Bill Part 1", None, None)),
        ("HOBBIT_P1_DISC2", ("Hobbit Part 1", None, 2)),
    ],
)
def test_a_part_label_keeps_the_part_and_sets_no_season(label, expected):
    assert DiscAnalyst._parse_volume_label(label) == expected


@pytest.mark.parametrize(
    ("label", "expected"),
    [
        # A number glued to a word is still the NameNumber season rule.
        ("SOUTHPARK6", ("Southpark", 6, None)),
        ("JUMP2", ("Jump", 2, None)),
        # Explicit season markers win; the part token is left as it was.
        ("BREAKING_BAD_S5_PT1", ("Breaking Bad Pt1", 5, None)),
        ("THE_OFFICE_S1D2", ("The Office", 1, 2)),
        ("BREAKING_BAD_SEASON_2", ("Breaking Bad", 2, None)),
        ("FIREFLY_DISC1", ("Firefly", None, 1)),
        ("DS9S3D2 ok", ("Ds9", 3, 2)),
    ],
)
def test_season_labels_are_unchanged(label, expected):
    assert DiscAnalyst._parse_volume_label(label) == expected


def test_mixed_case_words_are_split():
    assert DiscAnalyst._parse_volume_label("TheOfficeS1") == ("The Office", 1, None)
    assert DiscAnalyst._parse_volume_label("Harry_Potter_Order_of_Phoenix") == (
        "Harry Potter Order Of Phoenix",
        None,
        None,
    )


def test_a_part_disc_is_analysed_as_that_movie():
    titles = [
        TitleInfo(index=0, duration_seconds=148, size_bytes=346_411_008, chapter_count=2),
        TitleInfo(index=1, duration_seconds=341, size_bytes=225_122_304, chapter_count=34),
        TitleInfo(index=2, duration_seconds=8765, size_bytes=59_336_189_952, chapter_count=30),
    ]

    result = DiscAnalyst().analyze(titles, volume_label="Harry Potter_DeathlyHallowsP1")

    assert result.content_type == ContentType.MOVIE
    assert result.detected_season is None
    assert result.detected_name == "Harry Potter Deathly Hallows Part 1"
