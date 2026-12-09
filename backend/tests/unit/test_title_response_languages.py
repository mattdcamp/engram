"""The titles API sends each track's audio languages for the dashboard's language boxes."""

from app.api.routes import TitleResponse
from app.models.disc_job import DiscTitle


def _title(**fields) -> DiscTitle:
    base = dict(
        id=1,
        job_id=1,
        title_index=0,
        duration_seconds=2600,
        file_size_bytes=8_000_000_000,
        chapter_count=4,
    )
    base.update(fields)
    return DiscTitle(**base)


def test_each_language_once_in_stream_order():
    title = _title(audio_languages='["en", "en", "en", "fr", "es", "en", "ja"]')
    assert TitleResponse.model_validate(title).audio_languages == ["en", "fr", "es", "ja"]


def test_untagged_streams_are_left_out():
    title = _title(audio_languages='[null, "en", null]')
    assert TitleResponse.model_validate(title).audio_languages == ["en"]


def test_no_scan_languages_gives_an_empty_list():
    assert TitleResponse.model_validate(_title(audio_languages=None)).audio_languages == []


def test_unreadable_stored_value_gives_an_empty_list():
    title = _title(audio_languages="not json")
    assert TitleResponse.model_validate(title).audio_languages == []
