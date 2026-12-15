"""Stale audio chunks are cleared at startup (app.matcher.audio_chunks)."""

from pathlib import Path

import pytest

from app.matcher.audio_chunks import CHUNK_DIR_NAMES, clear_stale_audio_chunks


@pytest.mark.unit
class TestClearStaleAudioChunks:
    def test_leftover_chunks_go_and_the_space_is_counted(self, tmp_path):
        for name in CHUNK_DIR_NAMES:
            (tmp_path / name).mkdir()
        whole_file = tmp_path / "whisper_chunks" / "chunk_fc28a45c566edcff_0_283466.wav"
        whole_file.write_bytes(b"\0" * 5000)
        prewarm = tmp_path / "whisper_chunks_prewarm" / "chunk_aa_300_30.wav"
        prewarm.write_bytes(b"\0" * 300)

        assert clear_stale_audio_chunks(tmp_path) == (2, 5300)
        assert not whole_file.exists()
        assert not prewarm.exists()
        # The folders stay: matchers created them and expect them.
        assert all((tmp_path / name).is_dir() for name in CHUNK_DIR_NAMES)

    def test_only_chunk_wavs_in_the_chunk_folders_are_touched(self, tmp_path):
        (tmp_path / "whisper_chunks").mkdir()
        other = tmp_path / "whisper_chunks" / "notes.txt"
        other.write_text("keep")
        elsewhere = tmp_path / "chunk_aa_0_30.wav"
        elsewhere.write_bytes(b"\0" * 10)
        nested = tmp_path / "whisper_chunks" / "sub"
        nested.mkdir()
        (nested / "chunk_bb_0_30.wav").write_bytes(b"\0" * 10)

        assert clear_stale_audio_chunks(tmp_path) == (0, 0)
        assert other.exists()
        assert elsewhere.exists()
        assert (nested / "chunk_bb_0_30.wav").exists()

    def test_missing_folders_are_not_an_error(self, tmp_path):
        assert clear_stale_audio_chunks(tmp_path / "nowhere") == (0, 0)

    def test_a_chunk_that_cannot_be_removed_is_left_and_not_counted(self, tmp_path, monkeypatch):
        (tmp_path / "whisper_chunks").mkdir()
        held = tmp_path / "whisper_chunks" / "chunk_aa_0_30.wav"
        held.write_bytes(b"\0" * 10)

        def refuse(self, *args, **kwargs):
            raise PermissionError(13, "in use")

        monkeypatch.setattr(Path, "unlink", refuse)

        assert clear_stale_audio_chunks(tmp_path) == (0, 0)
        assert held.exists()

    def test_the_folder_names_are_the_ones_the_matchers_use(self, tmp_path):
        """A matcher that starts writing chunks somewhere new must be added here."""
        import app.services.movie_dialogue_service as dialogue
        import app.services.transcription_prewarm as prewarm
        from app.matcher import episode_identification

        for module, name in (
            (episode_identification, '"whisper_chunks"'),
            (prewarm, '"whisper_chunks_prewarm"'),
            (dialogue, '"whisper_chunks_dialogue"'),
        ):
            assert name in Path(module.__file__).read_text(encoding="utf-8")
            assert name.strip('"') in CHUNK_DIR_NAMES
