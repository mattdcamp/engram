"""Tell Jellyfin when something is added to the library, and link to it.

Three calls, all to the SAVED server address (``jellyfin_url``) with the saved
key, except the Settings test, which follows the stored-key rule in
``app.api.validation.validate_jellyfin``:

* ``GET /System/Info``: the Settings "Test" button (server name and version).
* ``POST /Library/Refresh``: a full library scan after an add. Jellyfin sees the
  library under a different mount path than Engram (``/media/...`` against
  ``/data/library/...``), so the narrower ``POST /Library/Media/Updated`` would
  need a path-mapping setting that silently does nothing when it is wrong. A
  full refresh needs no mapping and only looks for changes, so it is the
  reliable choice; several adds in a short window are coalesced into one.
* ``GET /Items``: find a finished disc's movie or show for "Play in Jellyfin".
  Jellyfin's Items API has no filter by provider id value (only ``hasTmdbId``),
  so the lookup searches by title with ``Fields=ProviderIds`` and keeps the item
  whose ``ProviderIds.Tmdb`` is the job's TMDB id, falling back to every item
  of the type that has a TMDB id.

Authentication is the ``Authorization: MediaBrowser Token="<key>"`` header, the
form Jellyfin accepts without its legacy-authorization switch (``X-Emby-Token``
is only read when ``EnableLegacyAuthorization`` is on). The key is never logged.

Nothing here may block or fail an add: the scan runs on a timer thread with a
short timeout, logs one line, and never retries.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from urllib.parse import urlencode

import httpx

from app.services import config_service

logger = logging.getLogger(__name__)

# A scan waits for this long without another add before it is sent...
SCAN_QUIET_SECONDS = 20.0
# ...but never longer than this after the first add it covers, so a long TV
# disc moving one episode at a time still gets a scan while it is going.
SCAN_MAX_WAIT_SECONDS = 120.0
# Every Jellyfin request gives up after this.
REQUEST_TIMEOUT_SECONDS = 5.0

# How long a lookup's answer is kept: found items rarely move, a miss is retried
# soon because the scan after an add takes a minute or two.
FOUND_TTL_SECONDS = 3600.0
MISSING_TTL_SECONDS = 120.0
# The fallback lookup lists every item of the type with a TMDB id; this caps it.
FALLBACK_LIMIT = 10000

ITEM_TYPES = {"movie": "Movie", "tv": "Series"}


def auth_headers(api_key: str) -> dict[str, str]:
    """The header Jellyfin reads a token from (no legacy setting needed)."""
    return {
        "Authorization": f'MediaBrowser Token="{api_key}"',
        "Accept": "application/json",
    }


def _clean(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def configured(cfg: object) -> bool:
    """A server address and a key are both saved."""
    return bool(
        _clean(getattr(cfg, "jellyfin_url", "")) and _clean(getattr(cfg, "jellyfin_api_key", ""))
    )


def scan_enabled(cfg: object) -> bool:
    """Scanning after an add is switched on and can run.

    ``is True`` and the string checks are deliberate: a test double or a NULL
    column must read as off, never as a truthy object that switches it on.
    """
    return getattr(cfg, "jellyfin_scan_after_add", False) is True and configured(cfg)


def public_base(cfg: object) -> str:
    """Where a browser opens Jellyfin: the link address, else the server address."""
    return (
        _clean(getattr(cfg, "jellyfin_public_url", "")) or _clean(getattr(cfg, "jellyfin_url", ""))
    ).rstrip("/")


def _http_client() -> httpx.AsyncClient:
    """Factory seam so tests script Jellyfin and never reach a real server."""
    return httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS, follow_redirects=False)


def _sync_http_client() -> httpx.Client:
    """Factory seam for the scan, which runs on a timer thread."""
    return httpx.Client(timeout=REQUEST_TIMEOUT_SECONDS, follow_redirects=False)


# --------------------------------------------------------------------------
# The Settings test
# --------------------------------------------------------------------------


@dataclass
class ServerInfo:
    ok: bool
    name: str | None = None
    version: str | None = None
    server_id: str | None = None
    error: str | None = None


async def system_info(base_url: str, api_key: str) -> ServerInfo:
    """``GET /System/Info`` with the key: proves the address and the key."""
    url = base_url.rstrip("/") + "/System/Info"
    try:
        async with _http_client() as http:
            resp = await http.get(url, headers=auth_headers(api_key))
    except httpx.TimeoutException:
        return ServerInfo(
            ok=False, error=f"Jellyfin did not answer in {REQUEST_TIMEOUT_SECONDS:.0f}s"
        )
    except httpx.HTTPError:
        return ServerInfo(ok=False, error="Cannot reach Jellyfin at that address")
    except Exception as e:  # noqa: BLE001 — a check must never 500
        logger.warning("Jellyfin check raised %s", type(e).__name__)
        return ServerInfo(ok=False, error="The check failed unexpectedly")

    if resp.status_code in (401, 403):
        return ServerInfo(ok=False, error="Jellyfin rejected the API key")
    if resp.status_code != 200:
        return ServerInfo(ok=False, error=f"Jellyfin answered with status {resp.status_code}")
    try:
        body = resp.json()
    except ValueError:
        return ServerInfo(ok=False, error="That address answered, but not as Jellyfin")
    if not isinstance(body, dict) or not body.get("Version"):
        return ServerInfo(ok=False, error="That address answered, but not as Jellyfin")
    return ServerInfo(
        ok=True,
        name=str(body.get("ServerName") or "") or None,
        version=str(body.get("Version")),
        server_id=str(body.get("Id") or "") or None,
    )


# --------------------------------------------------------------------------
# "Play in Jellyfin"
# --------------------------------------------------------------------------


@dataclass
class ItemLink:
    item_id: str
    server_id: str
    url: str


_lookup_cache: dict[tuple[str, str, str], tuple[float, tuple[str, str] | None]] = {}


def clear_lookup_cache() -> None:
    _lookup_cache.clear()


def _tmdb_of(item: dict) -> str:
    ids = item.get("ProviderIds") or {}
    if not isinstance(ids, dict):
        return ""
    for key, value in ids.items():
        if str(key).lower() == "tmdb":
            return str(value).strip()
    return ""


async def _find(
    http: httpx.AsyncClient, base: str, key: str, item_type: str, tmdb_id: str, title: str
) -> tuple[str, str] | None:
    """(item id, server id) of the item whose TMDB id is ``tmdb_id``, or None."""
    common = {
        "Recursive": "true",
        "IncludeItemTypes": item_type,
        "Fields": "ProviderIds",
        "EnableImages": "false",
        "EnableUserData": "false",
    }
    attempts = []
    if title.strip():
        attempts.append({**common, "SearchTerm": title.strip(), "Limit": "50"})
    attempts.append({**common, "HasTmdbId": "true", "Limit": str(FALLBACK_LIMIT)})
    for params in attempts:
        resp = await http.get(f"{base}/Items?{urlencode(params)}", headers=auth_headers(key))
        if resp.status_code != 200:
            raise httpx.HTTPStatusError(
                f"status {resp.status_code}", request=resp.request, response=resp
            )
        items = (resp.json() or {}).get("Items") or []
        for item in items:
            if isinstance(item, dict) and _tmdb_of(item) == tmdb_id and item.get("Id"):
                return str(item["Id"]), str(item.get("ServerId") or "")
    return None


async def find_item(
    cfg: object, content_type: str, tmdb_id: int | str | None, title: str | None
) -> ItemLink | None:
    """The disc's movie or show in Jellyfin, or None when it is not there (yet).

    Never raises: Jellyfin down, a rejected key or an odd answer all read as
    "not found", logged once at debug level, because the link is a nicety.
    """
    item_type = ITEM_TYPES.get((content_type or "").lower())
    if not item_type or tmdb_id in (None, "") or not configured(cfg):
        return None
    base = _clean(getattr(cfg, "jellyfin_url", "")).rstrip("/")
    key = _clean(getattr(cfg, "jellyfin_api_key", ""))
    tmdb = str(tmdb_id).strip()
    cache_key = (base, item_type, tmdb)
    now = time.monotonic()
    cached = _lookup_cache.get(cache_key)
    if cached and cached[0] > now:
        found = cached[1]
    else:
        try:
            async with _http_client() as http:
                found = await _find(http, base, key, item_type, tmdb, title or "")
                if found and not found[1]:
                    info = await http.get(f"{base}/System/Info", headers=auth_headers(key))
                    server_id = (info.json() or {}).get("Id") if info.status_code == 200 else None
                    found = (found[0], str(server_id or ""))
        except Exception as e:  # noqa: BLE001 — a missing link must never be an error
            logger.debug("Jellyfin lookup failed: %s", type(e).__name__)
            return None  # not cached: try again next time
        ttl = FOUND_TTL_SECONDS if found else MISSING_TTL_SECONDS
        _lookup_cache[cache_key] = (now + ttl, found)
    if not found:
        return None
    item_id, server_id = found
    query = urlencode({"id": item_id, **({"serverId": server_id} if server_id else {})})
    return ItemLink(
        item_id=item_id, server_id=server_id, url=f"{public_base(cfg)}/web/#/details?{query}"
    )


# --------------------------------------------------------------------------
# Scan after an add
# --------------------------------------------------------------------------


class ScanScheduler:
    """Coalesces requests into one call: after ``quiet`` seconds with no new
    request, or ``max_wait`` after the first, whichever comes first.

    Thread-safe; ``request`` returns at once. ``fire`` runs on a daemon timer
    thread and an exception from it is logged in one line, never raised.
    """

    def __init__(self, fire: Callable[[], None], quiet: float, max_wait: float) -> None:
        self._fire = fire
        self._quiet = quiet
        self._max_wait = max_wait
        self._lock = threading.Lock()
        self._timer: threading.Timer | None = None
        self._first: float | None = None

    def request(self) -> None:
        with self._lock:
            now = time.monotonic()
            if self._first is None:
                self._first = now
            delay = max(0.0, min(self._quiet, self._first + self._max_wait - now))
            if self._timer is not None:
                self._timer.cancel()
            self._timer = threading.Timer(delay, self._run)
            self._timer.daemon = True
            self._timer.start()

    @property
    def pending(self) -> bool:
        with self._lock:
            return self._timer is not None

    def cancel(self) -> None:
        with self._lock:
            if self._timer is not None:
                self._timer.cancel()
            self._timer = None
            self._first = None

    def _run(self) -> None:
        with self._lock:
            self._timer = None
            self._first = None
        try:
            self._fire()
        except Exception as e:  # noqa: BLE001 — never let a scan surface anywhere
            logger.warning("Jellyfin scan failed: %s", type(e).__name__)


def request_scan_now() -> bool:
    """``POST /Library/Refresh`` with the saved address and key. One try.

    Returns whether Jellyfin accepted it. Logs one line either way.
    """
    cfg = config_service.get_config_sync()
    if not scan_enabled(cfg):
        return False
    base = _clean(cfg.jellyfin_url).rstrip("/")
    key = _clean(cfg.jellyfin_api_key)
    order_after = _scan_end_before(cfg, base, key)
    try:
        with _sync_http_client() as http:
            resp = http.post(f"{base}/Library/Refresh", headers=auth_headers(key))
    except httpx.TimeoutException:
        logger.warning("Jellyfin scan not requested: no answer in %.0fs", REQUEST_TIMEOUT_SECONDS)
        return False
    except httpx.HTTPError as e:
        logger.warning("Jellyfin scan not requested: %s", type(e).__name__)
        return False
    if resp.status_code in (200, 204):
        logger.info("Asked Jellyfin to scan its libraries")
        if order_after is not None:
            from app.services import jellyfin_collections

            jellyfin_collections.after_scan(order_after)
        return True
    logger.warning("Jellyfin scan not requested: status %s", resp.status_code)
    return False


def _scan_end_before(cfg: object, base: str, key: str) -> str | None:
    """With collection ordering on: the scan task's last end time, read before
    the scan is requested, so the ordering can wait for THIS scan to finish.
    None when ordering is off or the task can't be read (then no pass is queued;
    the next add tries again). Never raises.
    """
    from app.services import jellyfin_collections

    if not jellyfin_collections.enabled(cfg):
        return None
    try:
        # The scan's own short timeout: this runs on the scan timer thread.
        with _sync_http_client() as http:
            marker = jellyfin_collections.scan_marker(
                jellyfin_collections._Jellyfin(http, base, key)
            )
    except Exception as e:  # noqa: BLE001 — the scan itself must still be asked for
        logger.debug("Jellyfin scan task not read: %s", type(e).__name__)
        return None
    return marker[1] if marker else None


_scheduler = ScanScheduler(request_scan_now, SCAN_QUIET_SECONDS, SCAN_MAX_WAIT_SECONDS)


def library_changed() -> None:
    """Something reached the library: schedule a Jellyfin scan if switched on.

    Called from the organizer's success paths, often on a worker thread. Returns
    at once and never raises; does nothing when the feature is off.
    """
    try:
        if scan_enabled(config_service.get_config_sync()):
            _scheduler.request()
    except Exception as e:  # noqa: BLE001 — an add must never fail because of this
        logger.debug("Jellyfin scan not scheduled: %s", type(e).__name__)
