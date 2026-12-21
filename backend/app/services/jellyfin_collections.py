"""Put the movies inside Jellyfin's collections (box sets) in order.

Jellyfin builds the collections itself from the ``<set>`` in the ``.nfo`` Engram
writes (``app.core.collection_nfo``), and gives each one the display order
"Release date". The web app lets the server choose the order, so it honours
that. Swiftfin does not: it asks for a collection's children with
``sortBy=IndexNumber``, and a movie has no index number, so the server falls
back to the sort title (The Empire Strikes Back, Return of the Jedi, Star Wars).

So, with ``jellyfin_order_collections`` on, Engram sets the ``IndexNumber`` of
every movie (and show) directly in a collection. The first of these that
applies wins:

1. ``STORY_ORDER``: the movie's place in a hand-made list, 1, 2, 3...
2. Wikidata. TMDB has no story order, but Wikidata gives a film a "part of the
   series" (P179) with a "series ordinal" (P1545), and its TMDB id (P4947): the
   Skywalker saga numbers A New Hope 4 and The Phantom Menace 1. A series is
   used when it numbers every movie in the collection, each with a different
   number (several such series must agree on the order).
3. The release date as ``YYYYMMDD`` (a year alone gives ``YYYY0000``), so
   ascending means release order in every collection the item is in.

An item in two collections takes a story number over a date. Only items whose
number differs are written. If Wikidata can't be reached the pass changes
nothing, so story-ordered collections never flip back to dates.

When it runs, always off the request path, on one daemon thread:

* after the scan Engram asks for once something is added to the library
  (``jellyfin_service.request_scan_now``): the worker polls Jellyfin's
  "Scan Media Library" task until that scan has finished (the collections are
  built at its end), then orders every collection;
* once when the setting is turned on, so the existing library is ordered.

Requests while a pass is running are folded into one more pass after it
(``app.core.background.CoalescingWorker``). The API key is never logged.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import httpx

from app.core.background import CoalescingWorker
from app.services import config_service, jellyfin_service

logger = logging.getLogger(__name__)

# TMDB collection id -> its movies' TMDB ids in story order, for collections
# Wikidata gets wrong or doesn't number. A movie of that collection missing
# from the list keeps its release date, so it sorts after the listed ones.
# Example (Wikidata already has this one): Star Wars, Episodes I-IX,
# "10": [1893, 1894, 1895, 11, 1891, 1892, 140607, 181808, 181812].
STORY_ORDER: dict[str, list[int]] = {}

WIKIDATA_SPARQL = "https://query.wikidata.org/sparql"
# Wikimedia's robot policy (https://w.wiki/4wJS) wants a User-Agent with a way
# to reach the client's maintainers; without one the query service answers 403.
# The project page is that contact, and it names no one's own server.
WIKIDATA_USER_AGENT = "Engram/jellyfin-collection-order (https://github.com/Jsakkos/engram)"
WIKIDATA_TIMEOUT_SECONDS = 60.0

# Jellyfin calls here list whole libraries, so they get longer than the
# 5 s of the scan request.
JELLYFIN_TIMEOUT_SECONDS = 20.0

# Waiting for the scan: poll this often, give up after this long.
SCAN_POLL_SECONDS = 10.0
SCAN_WAIT_MAX_SECONDS = 30 * 60.0
SCAN_TASK_KEY = "RefreshLibrary"

SOURCE_LIST = "story list"
SOURCE_WIKIDATA = "wikidata"
SOURCE_RELEASE = "release"


def enabled(cfg: object) -> bool:
    """The setting is on and Jellyfin's address and key are saved.

    ``is True`` on purpose: a NULL column or a test double reads as off.
    """
    return getattr(
        cfg, "jellyfin_order_collections", False
    ) is True and jellyfin_service.configured(cfg)


# --------------------------------------------------------------------------
# The plan (pure)
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class Item:
    id: str
    name: str
    type: str  # "Movie" or "Series"
    tmdb: str  # "" when Jellyfin has none
    have: int | None  # current IndexNumber
    release: int | None  # YYYYMMDD


@dataclass(frozen=True)
class Collection:
    name: str
    tmdb: str  # the TMDB collection id, "" for a hand-made collection
    items: tuple[Item, ...]


@dataclass(frozen=True)
class Ordinal:
    tmdb: str
    series: str
    number: int


@dataclass(frozen=True)
class Change:
    collection: str
    source: str
    item_id: str
    name: str
    have: int | None
    want: int

    @property
    def needed(self) -> bool:
        return self.have != self.want


def release_number(premiere_date: object, production_year: object) -> int | None:
    """``YYYYMMDD`` from Jellyfin's PremiereDate, else ``YYYY0000``, else None."""
    if isinstance(premiere_date, str):
        digits = premiere_date[:10].replace("-", "")
        if len(digits) == 8 and digits.isdigit():
            return int(digits)
    if isinstance(production_year, int) and production_year > 0:
        return production_year * 10000
    return None


def parse_ordinals(sparql: object) -> list[Ordinal]:
    """Whole-number series ordinals from a Wikidata SPARQL JSON answer."""
    out: list[Ordinal] = []
    try:
        rows = sparql["results"]["bindings"]  # type: ignore[index]
    except (KeyError, TypeError):
        return out
    for row in rows if isinstance(rows, list) else []:
        try:
            tmdb = str(row["tmdb"]["value"]).strip()
            series = str(row["series"]["value"]).strip()
            raw = str(row["ord"]["value"]).strip()
        except (KeyError, TypeError):
            continue
        if tmdb and series and raw.isdigit():
            out.append(Ordinal(tmdb, series, int(raw)))
    return out


def _wikidata_numbering(movies: list[Item], ordinals: list[Ordinal]) -> dict[str, int] | None:
    """The {tmdb: number} of the series that numbers every movie, or None."""
    by_series: dict[str, dict[str, int]] = {}
    for o in ordinals:
        by_series.setdefault(o.series, {})[o.tmdb] = o.number
    maps = [
        m
        for _, m in sorted(by_series.items())
        if all(i.tmdb in m for i in movies) and len({m[i.tmdb] for i in movies}) == len(movies)
    ]
    orders = {tuple(i.id for i in sorted(movies, key=lambda i: m[i.tmdb])) for m in maps}
    return maps[0] if len(orders) == 1 else None


def plan(
    collections: list[Collection],
    ordinals: list[Ordinal],
    story: dict[str, list[int]] | None = None,
) -> list[Change]:
    """The index every collection item should have, one entry per item."""
    story = STORY_ORDER if story is None else story
    wanted: list[Change] = []
    for col in collections:
        movies = [i for i in col.items if i.type == "Movie" and i.tmdb]
        manual = story.get(col.tmdb) if col.tmdb else None
        numbering = None
        if manual is None and len(movies) > 1 and len(movies) == len(col.items):
            numbering = _wikidata_numbering(movies, ordinals)
        for item in col.items:
            tmdb_int = int(item.tmdb) if item.tmdb.isdigit() else None
            if manual is not None and tmdb_int in manual:
                want, source = manual.index(tmdb_int) + 1, SOURCE_LIST
            elif numbering is not None and item.tmdb in numbering:
                want, source = numbering[item.tmdb], SOURCE_WIKIDATA
            else:
                want, source = item.release, SOURCE_RELEASE
            if want is None:
                continue
            wanted.append(Change(col.name, source, item.id, item.name, item.have, want))

    # An item in several collections: a story number beats a date.
    chosen: dict[str, Change] = {}
    for c in wanted:
        current = chosen.get(c.item_id)
        if current is None or (current.source == SOURCE_RELEASE and c.source != SOURCE_RELEASE):
            chosen[c.item_id] = c
    return sorted(chosen.values(), key=lambda c: (c.collection, c.want))


# --------------------------------------------------------------------------
# Jellyfin and Wikidata
# --------------------------------------------------------------------------


def _jellyfin_client() -> httpx.Client:
    """Factory seam so tests script Jellyfin and never reach a real server."""
    return httpx.Client(timeout=JELLYFIN_TIMEOUT_SECONDS, follow_redirects=False)


def _wikidata_client() -> httpx.Client:
    """Factory seam so tests never reach Wikidata."""
    return httpx.Client(timeout=WIKIDATA_TIMEOUT_SECONDS, follow_redirects=False)


class _Jellyfin:
    def __init__(self, http: httpx.Client, base: str, key: str) -> None:
        self.http = http
        self.base = base.rstrip("/")
        self.headers = jellyfin_service.auth_headers(key)

    def get(self, path: str, params: dict[str, str] | None = None) -> Any:
        resp = self.http.get(self.base + path, params=params, headers=self.headers)
        resp.raise_for_status()
        return resp.json()

    def post(self, path: str, body: object) -> None:
        resp = self.http.post(self.base + path, json=body, headers=self.headers)
        resp.raise_for_status()


def scan_marker(jf: _Jellyfin) -> tuple[str, str] | None:
    """(state, last end time) of Jellyfin's library scan task, or None if absent."""
    for task in jf.get("/ScheduledTasks") or []:
        if isinstance(task, dict) and task.get("Key") == SCAN_TASK_KEY:
            last = task.get("LastExecutionResult") or {}
            end = str(last.get("EndTimeUtc") or "") if isinstance(last, dict) else ""
            return str(task.get("State") or ""), end
    return None


def wait_for_scan(
    jf: _Jellyfin,
    before: str,
    *,
    poll: float = SCAN_POLL_SECONDS,
    max_wait: float = SCAN_WAIT_MAX_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> bool:
    """Wait until the scan task is idle with a finish newer than ``before``."""
    deadline = clock() + max_wait
    while True:
        marker = scan_marker(jf)
        if marker is None:
            return False
        state, end = marker
        if state == "Idle" and end and end != before:
            return True
        if clock() >= deadline:
            return False
        sleep(poll)


def _admin_id(jf: _Jellyfin) -> str:
    for user in jf.get("/Users") or []:
        policy = user.get("Policy") or {} if isinstance(user, dict) else {}
        if policy.get("IsAdministrator") and user.get("Id"):
            return str(user["Id"])
    raise RuntimeError("no administrator in Jellyfin")


def fetch_collections(jf: _Jellyfin, admin: str) -> list[Collection]:
    boxes = jf.get(
        "/Items",
        {
            "userId": admin,
            "IncludeItemTypes": "BoxSet",
            "Recursive": "true",
            "Fields": "ProviderIds",
            "EnableImages": "false",
        },
    )
    out: list[Collection] = []
    for box in (boxes or {}).get("Items") or []:
        if not isinstance(box, dict) or not box.get("Id"):
            continue
        children = jf.get(
            "/Items",
            {
                "userId": admin,
                "ParentId": str(box["Id"]),
                "Fields": "PremiereDate,ProviderIds",
                "EnableImages": "false",
            },
        )
        items = []
        for c in (children or {}).get("Items") or []:
            if (
                not isinstance(c, dict)
                or c.get("Type") not in ("Movie", "Series")
                or not c.get("Id")
            ):
                continue
            have = c.get("IndexNumber")
            items.append(
                Item(
                    id=str(c["Id"]),
                    name=str(c.get("Name") or ""),
                    type=str(c["Type"]),
                    tmdb=jellyfin_service._tmdb_of(c),
                    have=have if isinstance(have, int) else None,
                    release=release_number(c.get("PremiereDate"), c.get("ProductionYear")),
                )
            )
        out.append(
            Collection(
                name=str(box.get("Name") or ""),
                tmdb=jellyfin_service._tmdb_of(box),
                items=tuple(items),
            )
        )
    return out


def fetch_ordinals(tmdb_ids: list[str]) -> list[Ordinal]:
    """One SPARQL query for every movie's numbered series. Raises on failure."""
    ids = sorted({t for t in tmdb_ids if t.isdigit()})
    if not ids:
        return []
    values = " ".join(f'"{t}"' for t in ids)
    query = (
        f"SELECT ?tmdb ?series ?ord WHERE {{ VALUES ?tmdb {{ {values} }} "
        "?film wdt:P4947 ?tmdb; p:P179 ?st. ?st ps:P179 ?series; pq:P1545 ?ord; "
        "wikibase:rank ?r. FILTER(?r != wikibase:DeprecatedRank) }"
    )
    with _wikidata_client() as http:
        resp = http.post(
            WIKIDATA_SPARQL,
            data={"query": query},
            headers={
                "Accept": "application/sparql-results+json",
                "User-Agent": WIKIDATA_USER_AGENT,
            },
        )
        resp.raise_for_status()
        return parse_ordinals(resp.json())


class WikidataUnavailable(Exception):
    """The Wikidata query failed; the pass must change nothing."""


@dataclass
class PassResult:
    collections: int = 0
    updated: int = 0
    failed: int = 0


def order_pass(jf: _Jellyfin) -> PassResult:
    """Read every collection, work out the order, write the numbers that differ."""
    admin = _admin_id(jf)
    collections = fetch_collections(jf, admin)
    movie_ids = [i.tmdb for c in collections for i in c.items if i.type == "Movie"]
    try:
        ordinals = fetch_ordinals(movie_ids)
    except (httpx.HTTPError, ValueError) as e:
        raise WikidataUnavailable(type(e).__name__) from e
    result = PassResult(collections=len(collections))
    for change in plan(collections, ordinals):
        if not change.needed:
            continue
        try:
            # POST /Items/{id} replaces the item's editable fields with the
            # body, so send the whole item back with only the number changed.
            body = jf.get(f"/Users/{admin}/Items/{change.item_id}")
            body["IndexNumber"] = change.want
            jf.post(f"/Items/{change.item_id}", body)
            result.updated += 1
            logger.debug(
                "Jellyfin collection %s: %s -> %s (%s)",
                change.collection,
                change.name,
                change.want,
                change.source,
            )
        except (httpx.HTTPError, ValueError, TypeError) as e:
            result.failed += 1
            logger.debug("Jellyfin item %s not updated: %s", change.item_id, type(e).__name__)
    return result


# --------------------------------------------------------------------------
# The background worker
# --------------------------------------------------------------------------


@dataclass(frozen=True)
class _Request:
    after_scan: str | None  # wait for a scan to finish after this end time; None: now


def _run(request: _Request) -> None:
    cfg = config_service.get_config_sync()
    if not enabled(cfg):
        return
    base = str(cfg.jellyfin_url).strip()
    key = str(cfg.jellyfin_api_key).strip()
    with _jellyfin_client() as http:
        jf = _Jellyfin(http, base, key)
        if request.after_scan is not None and not wait_for_scan(jf, request.after_scan):
            logger.info("Jellyfin collections not ordered: the scan did not finish in time")
            return
        try:
            result = order_pass(jf)
        except WikidataUnavailable as e:
            logger.warning("Jellyfin collections not ordered: Wikidata query failed (%s)", e)
            return
        except (httpx.HTTPError, ValueError) as e:
            logger.warning("Jellyfin collections not ordered: %s", type(e).__name__)
            return
    logger.info(
        "Ordered Jellyfin collections: %d collections, %d items updated%s",
        result.collections,
        result.updated,
        f", {result.failed} failed" if result.failed else "",
    )


# One pass at a time on its own daemon thread; requests during a pass fold into
# one more pass after it (app.core.background).
_worker: CoalescingWorker[_Request] = CoalescingWorker("Ordering Jellyfin collections", _run)


def after_scan(before: str) -> None:
    """A scan was just requested; ``before`` is the scan task's last end time."""
    _worker.request(_Request(after_scan=before))


def request_now() -> None:
    """Order the collections now (the setting was just turned on)."""
    _worker.request(_Request(after_scan=None))
