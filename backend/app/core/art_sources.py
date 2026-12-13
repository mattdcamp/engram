"""Where artwork comes from: TMDB, fanart.tv, a pasted link, an upload.

A source is anything with ``list_images(kind, ids) -> candidates`` (see
``ArtSource``); adding a provider means one more class and an entry in
``build_sources``. Candidates carry the full-size URL the server will fetch
when one is chosen; ``allows(url)`` is the provider's own allowlist, so a
"choose this candidate" request can't make the server fetch anything else.

Every outbound image fetch goes through ``fetch_image``: http(s) only, no
credentials in the URL, default ports only, host names only (no IP
literals), every address the name resolves to must be public, redirects are
followed by hand (at most 3) with the same checks at each hop, and the body is
capped while it streams. API keys go in query parameters or headers and are
never logged: errors are logged by type and status only.
"""

from __future__ import annotations

import ipaddress
import logging
import re
import socket
from dataclasses import asdict, dataclass, field
from typing import Literal, Protocol
from urllib.parse import urljoin, urlparse

import httpx
from loguru import logger

from app.core.library_art import MAX_IMAGE_BYTES, ArtError, Kind
from app.core.security import _ip_and_embedded_ipv4, is_safe_remote_url

SourceKey = Literal["tmdb", "fanart"]

TMDB_API = "https://api.themoviedb.org/3"
TMDB_IMAGE_HOST = "image.tmdb.org"
FANART_API = "https://webservice.fanart.tv/v3.2"
FANART_IMAGE_HOST = "assets.fanart.tv"

API_TIMEOUT = httpx.Timeout(10.0, connect=5.0)
IMAGE_TIMEOUT = httpx.Timeout(20.0, connect=5.0)
MAX_REDIRECTS = 3

# Tests replace this with an ``httpx.MockTransport``; production uses the default.
_transport: httpx.BaseTransport | None = None

_KEY_IN_URL_RE = re.compile(r"((?:api_key|client_key|api-key)=)[^&\s\"']+", re.IGNORECASE)


class _RedactKeysFilter(logging.Filter):
    """httpx logs every request's full URL at INFO; fanart.tv (and TMDB v3) keys
    travel in the query string, so blank them out of those records."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            message = record.getMessage()
        except Exception:  # noqa: BLE001 - a malformed record is passed on untouched
            return True
        redacted = _KEY_IN_URL_RE.sub(r"\1***", message)
        if redacted != message:
            record.msg, record.args = redacted, ()
        return True


_httpx_logger = logging.getLogger("httpx")
if not any(isinstance(f, _RedactKeysFilter) for f in _httpx_logger.filters):
    _httpx_logger.addFilter(_RedactKeysFilter())


@dataclass
class ArtIds:
    tmdb: int | None = None
    tvdb: int | None = None
    imdb: str | None = None
    seasons: list[int] = field(default_factory=list)
    language: str | None = None  # the title's own language, besides English


@dataclass
class Candidate:
    source: SourceKey
    slot: str  # a library_art slot key, or "season"
    url: str
    thumb_url: str
    width: int | None = None
    height: int | None = None
    language: str | None = None  # None: no language (textless)
    votes: float | None = None  # TMDB vote average
    vote_count: int | None = None
    likes: int | None = None  # fanart.tv likes
    season: int | None = None

    def to_dict(self) -> dict:
        return asdict(self)


class ArtSource(Protocol):
    key: SourceKey
    label: str

    def list_images(self, kind: Kind, ids: ArtIds) -> list[Candidate]: ...

    def allows(self, url: str) -> bool: ...


def _client(timeout: httpx.Timeout) -> httpx.Client:
    return httpx.Client(timeout=timeout, follow_redirects=False, transport=_transport)


def _get_json(url: str, *, params: dict | None = None, headers: dict | None = None) -> dict | None:
    """GET JSON from an API; None on any failure. Logs no URL, key or body."""
    try:
        with _client(API_TIMEOUT) as client:
            resp = client.get(url, params=params, headers=headers)
    except httpx.HTTPError as exc:
        logger.warning(f"Art source request failed ({type(exc).__name__})")
        return None
    if resp.status_code == 404:
        return None
    if resp.status_code != 200:
        logger.warning(f"Art source answered HTTP {resp.status_code}")
        return None
    try:
        data = resp.json()
    except ValueError:
        return None
    return data if isinstance(data, dict) else None


def _languages(ids: ArtIds) -> set[str | None]:
    langs: set[str | None] = {"en", None}
    if ids.language:
        langs.add(ids.language.lower())
    return langs


# --- TMDB -------------------------------------------------------------------

_TMDB_PATH_RE = re.compile(r"^/t/p/original/[A-Za-z0-9_\-]+\.(?:jpg|png)$")
_TMDB_THUMB = {
    "poster": "w342",
    "season": "w342",
    "backdrop": "w780",
    "thumb": "w780",
    "logo": "w500",
}


def _tmdb_auth(api_key: str) -> tuple[dict, dict]:
    from app.matcher.tmdb_client import _tmdb_auth as shared

    return shared(api_key)


class TmdbSource:
    key: SourceKey = "tmdb"
    label = "TMDB"

    def __init__(self, api_key: str):
        self._api_key = api_key

    def allows(self, url: str) -> bool:
        p = urlparse(url)
        return (
            p.scheme == "https"
            and p.hostname == TMDB_IMAGE_HOST
            and bool(_TMDB_PATH_RE.match(p.path))
        )

    def _images(self, path: str, ids: ArtIds) -> dict:
        from app.matcher import tmdb_persistent_cache as cache

        langs = sorted(lang or "null" for lang in _languages(ids))
        cache_key = f"art_images:{path}:{','.join(langs)}"
        cached = cache.get(cache_key)
        if isinstance(cached, dict):
            return cached
        headers, params = _tmdb_auth(self._api_key)
        params["include_image_language"] = ",".join(langs)
        data = _get_json(f"{TMDB_API}{path}", params=params, headers=headers)
        if data is None:
            return {}
        cache.put(cache_key, data, 86400)
        return data

    def _make(self, slot: str, item: dict, season: int | None = None) -> Candidate | None:
        file_path = item.get("file_path") or ""
        if not re.match(r"^/[A-Za-z0-9_\-]+\.(?:jpg|png)$", file_path):
            return None  # an SVG logo, or something unexpected
        size = _TMDB_THUMB.get(slot, "w500")
        return Candidate(
            source="tmdb",
            slot=slot,
            url=f"https://{TMDB_IMAGE_HOST}/t/p/original{file_path}",
            thumb_url=f"https://{TMDB_IMAGE_HOST}/t/p/{size}{file_path}",
            width=item.get("width"),
            height=item.get("height"),
            language=item.get("iso_639_1") or None,
            votes=item.get("vote_average"),
            vote_count=item.get("vote_count"),
            season=season,
        )

    def list_images(self, kind: Kind, ids: ArtIds) -> list[Candidate]:
        if not self._api_key or not ids.tmdb:
            return []
        media = "movie" if kind == "movie" else "tv"
        data = self._images(f"/{media}/{int(ids.tmdb)}/images", ids)
        out: list[Candidate] = []
        for item in data.get("posters") or []:
            out.append(self._make("poster", item))
        for item in data.get("backdrops") or []:
            out.append(self._make("backdrop", item))
            # A backdrop with the title on it is what Jellyfin calls a thumb.
            if item.get("iso_639_1"):
                out.append(self._make("thumb", item))
        for item in data.get("logos") or []:
            out.append(self._make("logo", item))
        if kind == "show":
            for n in ids.seasons:
                season = self._images(f"/tv/{int(ids.tmdb)}/season/{int(n)}/images", ids)
                for item in season.get("posters") or []:
                    out.append(self._make("season", item, n))
        return [c for c in out if c is not None]

    def collection_images(self, collection_id: int, ids: ArtIds) -> list[Candidate]:
        data = self._images(f"/collection/{int(collection_id)}/images", ids)
        out = [self._make("poster", i) for i in data.get("posters") or []]
        out += [self._make("backdrop", i) for i in data.get("backdrops") or []]
        return [c for c in out if c is not None]


# --- fanart.tv --------------------------------------------------------------

_FANART_MOVIE = {
    "movieposter": "poster",
    "moviebackground": "backdrop",
    "hdmovielogo": "logo",
    "movielogo": "logo",
    "hdmovieclearart": "clearart",
    "movieart": "clearart",
    "moviedisc": "disc",
    "moviebanner": "banner",
    "moviethumb": "thumb",
}
_FANART_TV = {
    "tvposter": "poster",
    "showbackground": "backdrop",
    "hdtvlogo": "logo",
    "clearlogo": "logo",
    "hdclearart": "clearart",
    "clearart": "clearart",
    "tvbanner": "banner",
    "tvthumb": "thumb",
    "seasonposter": "season",
}


class FanartSource:
    key: SourceKey = "fanart"
    label = "fanart.tv"

    def __init__(self, api_key: str):
        self._api_key = api_key

    def allows(self, url: str) -> bool:
        p = urlparse(url)
        return (
            p.scheme == "https"
            and p.hostname == FANART_IMAGE_HOST
            and p.path.startswith("/fanart/")
            and p.path.lower().endswith((".jpg", ".jpeg", ".png"))
            and ".." not in p.path
        )

    def fetch(self, kind: Kind, ident: str) -> dict | None:
        from app.matcher import tmdb_persistent_cache as cache

        media = "movies" if kind == "movie" else "tv"
        cache_key = f"fanart:{media}:{ident}"
        cached = cache.get(cache_key)
        if isinstance(cached, dict):
            return cached
        data = _get_json(f"{FANART_API}/{media}/{ident}", params={"api_key": self._api_key})
        if data is not None:
            cache.put(cache_key, data, 86400)
        return data

    def list_images(self, kind: Kind, ids: ArtIds) -> list[Candidate]:
        if not self._api_key:
            return []
        if kind == "movie":
            ident = str(int(ids.tmdb)) if ids.tmdb else ids.imdb
            mapping = _FANART_MOVIE
        else:
            # fanart.tv keys TV by TheTVDB id only.
            ident = str(int(ids.tvdb)) if ids.tvdb else None
            mapping = _FANART_TV
        if not ident or not re.match(r"^(?:\d+|tt\d+)$", ident):
            return []
        data = self.fetch(kind, ident) or {}
        langs = _languages(ids)
        out: list[Candidate] = []
        for key, slot in mapping.items():
            for item in data.get(key) or []:
                if not isinstance(item, dict):
                    continue
                url = str(item.get("url") or "").replace("http://", "https://", 1)
                if not self.allows(url):
                    continue
                lang = (item.get("lang") or "").lower()
                lang = None if lang in ("", "00", "xx") else lang
                if lang not in langs:
                    continue
                season = None
                if slot == "season":
                    raw = str(item.get("season") or "")
                    if not raw.isdigit():
                        continue  # "all" applies to no one season folder
                    season = int(raw)
                    if ids.seasons and season not in ids.seasons:
                        continue
                try:
                    likes = int(item.get("likes") or 0)
                except (TypeError, ValueError):
                    likes = 0
                out.append(
                    Candidate(
                        source="fanart",
                        slot=slot,
                        url=url,
                        thumb_url=url.replace("/fanart/", "/preview/", 1),
                        width=_int_or_none(item.get("width")),
                        height=_int_or_none(item.get("height")),
                        language=lang,
                        likes=likes,
                        season=season,
                    )
                )
        return out


def _int_or_none(value) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def check_fanart_key(api_key: str) -> tuple[bool, str]:
    """One cheap call (a well-known movie) to see whether the key is accepted."""
    if not api_key:
        return False, "No key."
    try:
        with _client(API_TIMEOUT) as client:
            resp = client.get(f"{FANART_API}/movies/603", params={"api_key": api_key})
    except httpx.HTTPError as exc:
        return False, f"Couldn't reach fanart.tv ({type(exc).__name__})."
    if resp.status_code == 200:
        return True, "Key works."
    if resp.status_code in (401, 403):
        return False, "fanart.tv refused the key."
    return False, f"fanart.tv answered HTTP {resp.status_code}."


def build_sources(tmdb_key: str, fanart_key: str) -> list[ArtSource]:
    sources: list[ArtSource] = []
    if tmdb_key:
        sources.append(TmdbSource(tmdb_key))
    if fanart_key:
        sources.append(FanartSource(fanart_key))
    return sources


def rank(candidates: list[Candidate], language: str | None = None) -> list[Candidate]:
    """Best first: the wanted language (or textless for backdrops), then votes/likes."""

    def key(c: Candidate):
        if c.slot == "backdrop":
            lang_rank = 0 if c.language is None else 1
        else:
            lang_rank = (
                0
                if c.language in (language, "en") and c.language
                else (1 if c.language is None else 2)
            )
        score = (c.votes or 0) * 10 + (c.vote_count or 0) / 100 + (c.likes or 0)
        return (lang_rank, -score, -(c.width or 0))

    return sorted(candidates, key=key)


# --- fetching an image --------------------------------------------------------


def _resolve(host: str) -> list[str]:
    return [info[4][0] for info in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)]


def _address_is_public(raw: str) -> bool:
    try:
        addr = ipaddress.ip_address(raw.split("%", 1)[0])
    except ValueError:
        return False
    for a in _ip_and_embedded_ipv4(addr):
        if (
            not a.is_global
            or a.is_loopback
            or a.is_private
            or a.is_link_local
            or a.is_multicast
            or a.is_reserved
            or a.is_unspecified
        ):
            return False
    return True


def check_fetch_url(url: str) -> None:
    """Raise ArtError unless ``url`` may be fetched (see the module docstring)."""
    if len(url) > 2048 or not is_safe_remote_url(url):
        raise ArtError("Only http(s) links to a public host name can be used.")
    p = urlparse(url)
    if p.username or p.password:
        raise ArtError("Links with a user name or password can't be used.")
    try:
        port = p.port
    except ValueError as exc:
        raise ArtError("That link can't be read.") from exc
    if port not in (None, 80, 443):
        raise ArtError("Only links on the standard ports can be used.")
    host = p.hostname or ""
    if host.endswith((".local", ".internal", ".localhost", ".lan", ".home.arpa")):
        raise ArtError("Only links to a public host name can be used.")
    try:
        addresses = _resolve(host)
    except OSError as exc:
        raise ArtError("That host name doesn't resolve.") from exc
    if not addresses or not all(_address_is_public(a) for a in addresses):
        raise ArtError("That host points at a private or local address.")


def fetch_image(url: str) -> bytes:
    """Download an image under the SSRF rules, at most ``MAX_IMAGE_BYTES``."""
    current = url
    with _client(IMAGE_TIMEOUT) as client:
        for _hop in range(MAX_REDIRECTS + 1):
            check_fetch_url(current)
            try:
                with client.stream("GET", current, headers={"Accept": "image/*"}) as resp:
                    if resp.is_redirect:
                        location = resp.headers.get("location")
                        if not location:
                            raise ArtError(
                                "The image server sent a redirect without a target.", 502
                            )
                        current = urljoin(current, location)
                        continue
                    if resp.status_code != 200:
                        raise ArtError(f"The image server answered HTTP {resp.status_code}.", 502)
                    declared = resp.headers.get("content-length")
                    if declared and declared.isascii() and declared.isdigit():
                        if int(declared) > MAX_IMAGE_BYTES:
                            raise ArtError("The image is over 20 MB.")
                    chunks: list[bytes] = []
                    total = 0
                    for chunk in resp.iter_bytes():
                        total += len(chunk)
                        if total > MAX_IMAGE_BYTES:
                            raise ArtError("The image is over 20 MB.")
                        chunks.append(chunk)
                    return b"".join(chunks)
            except httpx.HTTPError as exc:
                logger.warning(f"Image download failed ({type(exc).__name__})")
                raise ArtError("Couldn't download the image.", 502) from exc
    raise ArtError("Too many redirects.", 502)
