"""The wav files the matcher extracts to the temp folder, and clearing stale ones.

A chunk is deleted by whoever asked for it once it has been transcribed. A
server that stops mid-extraction (a restart from Settings, a crash) never gets
that far, and a whole-file wav is hundreds of megabytes. In a container the temp
folder outlives the process when the pod does, so nothing else removes them.
"""

from __future__ import annotations

import tempfile
from pathlib import Path

# Every temp subfolder a matcher writes chunks to: live matching and the AI
# check, transcript prewarming, and movie dialogue checks.
CHUNK_DIR_NAMES = ("whisper_chunks", "whisper_chunks_prewarm", "whisper_chunks_dialogue")


def clear_stale_audio_chunks(temp_root: Path | None = None) -> tuple[int, int]:
    """Delete every leftover ``chunk_*.wav``; return (files removed, bytes freed).

    Call it at startup only, before any matching can run: at that point no chunk
    belongs to anything, since only one server process uses these folders.
    """
    root = temp_root if temp_root is not None else Path(tempfile.gettempdir())
    removed = freed = 0
    for name in CHUNK_DIR_NAMES:
        try:
            chunks = list((root / name).glob("chunk_*.wav"))
        except OSError:
            continue
        for chunk in chunks:
            try:
                size = chunk.stat().st_size
                chunk.unlink()
            except OSError:
                # Gone already, or held by something (antivirus): leave it.
                continue
            removed += 1
            freed += size
    return removed, freed
