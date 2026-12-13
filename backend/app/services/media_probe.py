"""Read a media file's facts with ffprobe, bounded and cached, for the review page.

Used by the destination preview to describe the library copy a rip would
replace (and the rip itself) so the reviewer can compare them. It must never
slow the review down much or fail it, so:

- each ffprobe run is killed after ``PROBE_TIMEOUT`` seconds;
- one request starts at most ``MAX_PROBES_PER_REQUEST`` runs, a few at a time,
  and none after ``REQUEST_BUDGET`` seconds; files left over are reported as
  not read yet, and the page asks again;
- results are kept in memory by path + size + modified time, so asking again
  costs nothing until the file changes (a failed read is retried after
  ``FAILURE_TTL`` seconds);
- any error gives the file's size and modified time with the rest left empty.

Blocking (filesystem and ``subprocess.run``): call it off the event loop. The
FFmpeg location is the preview player's (``track_preview.locate_tools``) and
every run uses its no-console-window flags.
"""

from __future__ import annotations

import logging
import subprocess
import threading
import time
from collections import OrderedDict
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path

from app.core.media_compare import MediaFacts, facts_from_ffprobe
from app.core.track_preview import spawn_kwargs

logger = logging.getLogger(__name__)

#: One ffprobe run is killed after this long.
PROBE_TIMEOUT = 4.0
#: At most this many ffprobe runs start for one request; cached files don't count.
MAX_PROBES_PER_REQUEST = 6
#: Runs at once within a request.
PROBE_WORKERS = 3
#: No run starts once a request has spent this long probing.
REQUEST_BUDGET = 4.0
#: Facts kept in memory (one per file version).
CACHE_MAX = 512
#: A failed or timed-out read is tried again after this long (a disk spinning up).
FAILURE_TTL = 300.0


def build_args(ffprobe: str, path: Path) -> list[str]:
    """Every stream and the container, as JSON. An argument list: no shell."""
    return [
        ffprobe,
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]


Runner = Callable[[list[str], float], tuple[int, bytes]]


def run_ffprobe(args: list[str], timeout: float) -> tuple[int, bytes]:
    """Run ffprobe, return (returncode, stdout). Raises ``TimeoutExpired`` / ``OSError``."""
    done = subprocess.run(  # noqa: S603 — an argument list built above, no shell
        args,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=timeout,
        check=False,
        **spawn_kwargs(),
    )
    return done.returncode, done.stdout


def _stat(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
    except OSError:
        return None
    return st.st_size, st.st_mtime_ns


def _iso(mtime_ns: int) -> str:
    return datetime.fromtimestamp(mtime_ns / 1e9, tz=UTC).isoformat(timespec="seconds")


def _with_file(facts: MediaFacts, size: int, mtime_ns: int) -> MediaFacts:
    """The stat's size and time win over ffprobe's (it can't see the mtime at all)."""
    return replace(facts, size_bytes=size, modified_at=_iso(mtime_ns))


@dataclass(frozen=True)
class ProbeResult:
    facts: dict[Path, MediaFacts]
    #: On disk but not read in this request (the cap or the time budget): ask again.
    pending: set[Path]


class MediaProber:
    """ffprobe facts per (path, size, mtime), bounded per request and in memory."""

    def __init__(
        self,
        runner: Runner = run_ffprobe,
        *,
        timeout: float = PROBE_TIMEOUT,
        max_per_request: int = MAX_PROBES_PER_REQUEST,
        workers: int = PROBE_WORKERS,
        budget: float = REQUEST_BUDGET,
        cache_max: int = CACHE_MAX,
        failure_ttl: float = FAILURE_TTL,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._runner = runner
        self.timeout = timeout
        self.max_per_request = max_per_request
        self.workers = workers
        self.budget = budget
        self._cache_max = cache_max
        self._failure_ttl = failure_ttl
        self._clock = clock
        self._lock = threading.Lock()
        # key -> (facts, read ok, when stored)
        self._cache: OrderedDict[tuple[str, int, int], tuple[MediaFacts, bool, float]] = (
            OrderedDict()
        )

    def clear(self) -> None:
        with self._lock:
            self._cache.clear()

    def _cached(self, key: tuple[str, int, int]) -> MediaFacts | None:
        with self._lock:
            hit = self._cache.get(key)
            if hit is None:
                return None
            facts, ok, stored = hit
            if not ok and self._clock() - stored > self._failure_ttl:
                del self._cache[key]
                return None
            self._cache.move_to_end(key)
            return facts

    def _store(self, key: tuple[str, int, int], facts: MediaFacts, ok: bool) -> None:
        with self._lock:
            self._cache[key] = (facts, ok, self._clock())
            self._cache.move_to_end(key)
            while len(self._cache) > self._cache_max:
                self._cache.popitem(last=False)

    def _read(self, ffprobe: str, path: Path, size: int, mtime_ns: int) -> tuple[MediaFacts, bool]:
        bare = MediaFacts(size_bytes=size, modified_at=_iso(mtime_ns))
        try:
            code, out = self._runner(build_args(ffprobe, path), self.timeout)
            if code != 0:
                logger.info("ffprobe could not read %s (exit %s)", path.name, code)
                return bare, False
            return _with_file(
                facts_from_ffprobe(out.decode("utf-8", errors="replace")), size, mtime_ns
            ), True
        except subprocess.TimeoutExpired:
            logger.info("ffprobe took over %ss on %s", self.timeout, path.name)
        except Exception as e:  # noqa: BLE001 — never fail the review over a probe
            logger.info("Could not probe %s: %s", path.name, e)
        return bare, False

    def facts(self, paths: Iterable[Path], ffprobe: str | None) -> ProbeResult:
        """Facts for each path that is on disk; ``pending`` the ones left for the next request.

        A missing file is in neither. Paths are read in the order given, so put
        the ones that matter most first.
        """
        found: dict[Path, MediaFacts] = {}
        pending: set[Path] = set()
        todo: list[tuple[Path, tuple[str, int, int]]] = []
        for path in dict.fromkeys(paths):
            st = _stat(path)
            if st is None:
                continue
            key = (str(path), st[0], st[1])
            if ffprobe is None:
                found[path] = MediaFacts(size_bytes=st[0], modified_at=_iso(st[1]))
                continue
            cached = self._cached(key)
            if cached is not None:
                found[path] = cached
            else:
                todo.append((path, key))

        now = todo[: self.max_per_request]
        pending.update(path for path, _key in todo[self.max_per_request :])
        if not now or ffprobe is None:
            return ProbeResult(found, pending)

        started = self._clock()
        tool = ffprobe

        def one(item: tuple[Path, tuple[str, int, int]]) -> tuple[Path, MediaFacts | None]:
            path, key = item
            if self._clock() - started > self.budget:
                return path, None
            facts, ok = self._read(tool, path, key[1], key[2])
            self._store(key, facts, ok)
            return path, facts

        with ThreadPoolExecutor(max_workers=max(1, min(self.workers, len(now)))) as pool:
            for path, facts in pool.map(one, now):
                if facts is None:
                    pending.add(path)
                else:
                    found[path] = facts
        return ProbeResult(found, pending)


#: The app's one prober: the cache is per process, which is the whole app.
default_prober = MediaProber()
