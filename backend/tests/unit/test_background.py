"""app.core.background.CoalescingWorker: single flight, newest request wins,
errors logged and never raised."""

import threading

from app.core.background import CoalescingWorker


def _wait_idle(worker: CoalescingWorker, timeout: float = 2.0) -> None:
    done = threading.Event()

    def poll():
        while worker.busy:
            threading.Event().wait(0.01)
        done.set()

    threading.Thread(target=poll, daemon=True).start()
    assert done.wait(timeout)


def test_runs_in_the_background_and_returns_at_once():
    started = threading.Event()
    release = threading.Event()
    seen = []

    def run(value):
        seen.append(value)
        started.set()
        release.wait(2.0)

    w = CoalescingWorker("test", run)
    w.request(1)  # returns although the run blocks
    assert started.wait(2.0)
    assert w.busy
    release.set()
    _wait_idle(w)
    assert seen == [1]
    assert not w.busy


def test_requests_during_a_run_make_one_more_run_newest_wins():
    started = threading.Event()
    release = threading.Event()
    seen = []

    def run(value):
        seen.append(value)
        if value == "first":
            started.set()
            release.wait(2.0)

    w = CoalescingWorker("test", run)
    w.request("first")
    assert started.wait(2.0)
    for v in ("a", "b", "last"):
        w.request(v)
    release.set()
    _wait_idle(w)
    assert seen == ["first", "last"]


def test_an_error_is_logged_once_and_the_next_request_still_runs(caplog):
    seen = []

    def run(value):
        seen.append(value)
        if value == "boom":
            raise RuntimeError("secret detail")

    w = CoalescingWorker("Doing the thing", run)
    with caplog.at_level("WARNING", logger="app.core.background"):
        w.request("boom")
        _wait_idle(w)
    w.request("ok")
    _wait_idle(w)
    assert seen == ["boom", "ok"]
    assert "Doing the thing failed: RuntimeError" in caplog.text
    assert "secret detail" not in caplog.text
