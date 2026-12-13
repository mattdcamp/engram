"""Web Push rules and transport: which endpoints are allowed, what an alert says, and the POST.

Standard Web Push: the message is encrypted for the browser (RFC 8291,
``aes128gcm``) and the request is signed with the server's VAPID key (RFC
8292). ``pywebpush`` does the encryption, its ``py_vapid`` the signature;
the request itself goes through ``httpx`` so it is async, has a short timeout
and never follows a redirect.

The push endpoint comes from the browser and the server POSTs to it, so it is
an SSRF vector: only ``https`` URLs on a known push service host are
accepted (``ALLOWED_PUSH_HOSTS``), when a device is saved and again before
every send. Nothing here touches the database.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import ipaddress
import json
import re
import time
from dataclasses import dataclass
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

import httpx

if TYPE_CHECKING:
    from app.models.disc_job import DiscJob, DiscTitle

# The push services browsers use, by host. An entry starting with "." matches
# any subdomain of it (and not the bare domain). To support another browser's
# push service, add its host here (exact, or ".domain" for its subdomains) and
# a test in tests/unit/test_push_alerts.py; nothing else needs changing.
ALLOWED_PUSH_HOSTS: tuple[str, ...] = (
    "fcm.googleapis.com",  # Chrome, Edge on Android, most Chromium browsers
    "updates.push.services.mozilla.com",  # Firefox
    ".push.apple.com",  # Safari on iPhone, iPad and Mac (web.push.apple.com)
    ".notify.windows.com",  # Edge on Windows (wns2-*.notify.windows.com)
)

# What the device list shows as the push service, by the same host rules.
_SERVICE_NAMES = (
    ("fcm.googleapis.com", "Google"),
    ("updates.push.services.mozilla.com", "Mozilla"),
    (".push.apple.com", "Apple"),
    (".notify.windows.com", "Microsoft"),
)

MAX_ENDPOINT_LENGTH = 2048
MAX_LABEL_LENGTH = 60
SEND_TIMEOUT_SECONDS = 10.0
# A queued alert older than this is dropped by the push service: a disc that
# needed you yesterday has a fresher alert or none.
DEFAULT_TTL_SECONDS = 24 * 3600

# The VAPID "sub" contact when Engram has no public https address of its own.
# Deliberately not an email address.
FALLBACK_SUBJECT = "https://github.com/mattdcamp/engram"


class EndpointRefused(ValueError):
    """The subscription can't be saved or sent to. The message is user-facing."""


def _host_matches(host: str, rule: str) -> bool:
    if rule.startswith("."):
        return host.endswith(rule) and len(host) > len(rule)
    return host == rule


def check_endpoint(endpoint: str) -> str:
    """The endpoint, if it is an https URL on a known push service; else ``EndpointRefused``."""
    if not isinstance(endpoint, str) or not endpoint:
        raise EndpointRefused("The subscription has no push address.")
    if len(endpoint) > MAX_ENDPOINT_LENGTH:
        raise EndpointRefused("The push address is too long.")
    try:
        parts = urlsplit(endpoint)
        port = parts.port
    except ValueError as exc:
        raise EndpointRefused("The push address is not a valid URL.") from exc
    if parts.scheme != "https":
        raise EndpointRefused("The push address must use https.")
    if parts.username is not None or parts.password is not None:
        raise EndpointRefused("The push address must not carry a user name or password.")
    if port not in (None, 443):
        raise EndpointRefused("The push address must use the standard https port.")
    host = (parts.hostname or "").lower().rstrip(".")
    if not any(_host_matches(host, rule) for rule in ALLOWED_PUSH_HOSTS):
        raise EndpointRefused(
            "That browser's push service isn't one Engram knows "
            "(Google, Mozilla, Apple or Microsoft), so alerts can't be sent to it."
        )
    return endpoint


def endpoint_host(endpoint: str) -> str:
    """The endpoint's host: the only part of it that is safe to log."""
    try:
        return (urlsplit(endpoint).hostname or "?").lower()
    except ValueError:
        return "?"


def endpoint_tag(endpoint: str) -> str:
    """A short fingerprint of the endpoint, so a browser can find its own device in the list.

    The browser computes the same SHA-256 of its subscription's endpoint; the
    endpoint itself is never sent back.
    """
    return hashlib.sha256(endpoint.encode("utf-8")).hexdigest()[:16]


def service_name(endpoint: str) -> str:
    host = endpoint_host(endpoint)
    for rule, name in _SERVICE_NAMES:
        if _host_matches(host, rule):
            return name
    return host


def _b64url_decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def check_keys(p256dh: str, auth: str) -> None:
    """The browser's keys must be a P-256 public point (65 bytes) and a 16-byte secret."""
    try:
        point = _b64url_decode(p256dh)
        secret = _b64url_decode(auth)
    except (binascii.Error, ValueError, TypeError) as exc:
        raise EndpointRefused("The subscription's keys are not valid.") from exc
    if len(point) != 65 or point[0] != 4 or len(secret) != 16:
        raise EndpointRefused("The subscription's keys are not valid.")


def label_from_user_agent(user_agent: str | None) -> str:
    """ "iPhone · Safari", "Android · Chrome", "Windows · Edge", ... from a User-Agent."""
    ua = user_agent or ""
    if "iPhone" in ua or "iPod" in ua:
        device = "iPhone"
    elif "iPad" in ua:
        device = "iPad"
    elif "Android" in ua:
        device = "Android"
    elif "Windows" in ua:
        device = "Windows"
    elif "Macintosh" in ua or "Mac OS X" in ua:
        device = "Mac"
    elif "CrOS" in ua:
        device = "ChromeOS"
    elif "Linux" in ua:
        device = "Linux"
    else:
        device = "Device"
    # Order matters: Edge and Opera say Chrome too, Chrome says Safari.
    if "Edg/" in ua or "EdgA/" in ua or "EdgiOS/" in ua:
        browser = "Edge"
    elif "OPR/" in ua:
        browser = "Opera"
    elif "Firefox/" in ua or "FxiOS/" in ua:
        browser = "Firefox"
    elif "SamsungBrowser/" in ua:
        browser = "Samsung Internet"
    elif "Chrome/" in ua or "CriOS/" in ua:
        browser = "Chrome"
    elif "Safari/" in ua:
        browser = "Safari"
    else:
        browser = "Browser"
    return f"{device} · {browser}"


def clean_label(label: str) -> str:
    """A device name as typed: one line, trimmed, at most ``MAX_LABEL_LENGTH``."""
    return re.sub(r"\s+", " ", label or "").strip()[:MAX_LABEL_LENGTH]


def vapid_subject(public_url: str | None) -> str:
    """The VAPID contact: Engram's own public https address, else ``FALLBACK_SUBJECT``.

    Only an https origin on a real host name qualifies: push services refuse a
    subject of localhost or a LAN IP, and it must never be an email address.
    """
    if public_url:
        try:
            parts = urlsplit(public_url.strip())
            host = (parts.hostname or "").lower()
            port = parts.port
        except ValueError:
            host, port = "", None
        if parts.scheme == "https" and "." in host and not parts.username and not parts.password:
            try:
                ipaddress.ip_address(host)
            except ValueError:
                return f"https://{host}" + (f":{port}" if port not in (None, 443) else "")
    return FALLBACK_SUBJECT


# --- What an alert says --------------------------------------------------------


@dataclass(frozen=True)
class Alert:
    """One alert: short plain text, the page it opens, and a tag per disc."""

    title: str
    body: str
    url: str
    tag: str
    urgency: str = "normal"
    # Quick approve: the job the "Add to library" action approves. Only set when
    # push_quick_approve is on and the disc could be approved in one tap when
    # the alert was sent; the service worker shows the action only where the
    # browser supports actions, and the server decides again on the tap.
    approve_job: int | None = None

    def payload(self) -> bytes:
        data: dict = {"title": self.title, "body": self.body, "url": self.url, "tag": self.tag}
        if self.approve_job is not None:
            data["approve"] = self.approve_job
        return json.dumps(data, ensure_ascii=False).encode("utf-8")


PUSH_EVENT_KEYS = ("review", "completed", "failed")
_MAX_NAME = 60
_MAX_BODY = 120


def _clip(text: str, limit: int) -> str:
    text = re.sub(r"\s+", " ", text or "").strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def disc_name(job: DiscJob) -> str:
    """ "Battlestar Galactica S1 disc 2" for a TV disc, the title for a movie."""
    from app.models.disc_job import ContentType

    name = job.tmdb_name or job.detected_title or job.volume_label or f"Disc {job.id}"
    name = _clip(name, _MAX_NAME)
    if job.content_type == ContentType.TV:
        if job.detected_season is not None:
            name += f" S{job.detected_season}"
        if job.disc_number:
            name += f" disc {job.disc_number}"
    return name


def _first_sentence(text: str) -> str:
    text = (text or "").strip()
    match = re.match(r"(.+?[.!?])(\s|$)", text)
    return match.group(1) if match else text


def quick_alert(job: DiscJob, adding: int, skipping: int) -> Alert:
    """The review alert for a disc that one tap can add: it opens the quick screen."""
    body = f"{adding} track{'s' if adding != 1 else ''} ready to add"
    if skipping:
        body += f", {skipping} skipped"
    body += ". Tap to check."
    return Alert(
        f"{disc_name(job)} needs you",
        _clip(body, _MAX_BODY),
        f"/review/{job.id}/quick",
        f"engram-job-{job.id}",
        "high",
        approve_job=job.id,
    )


def build_alert(job: DiscJob, titles: list[DiscTitle], event_key: str) -> Alert | None:
    """The alert for one job event, or None for an event that has none."""
    from app.core.discord_notifier import review_awaits_rip
    from app.models.disc_job import TitleState

    name = disc_name(job)
    tag = f"engram-job-{job.id}"
    if event_key == "review":
        if review_awaits_rip(job, titles):
            if (job.review_reason or "").startswith("Holding before the rip"):
                body = "Held before the rip. Start it when ready."
            else:
                body = "A question before the rip."
        else:
            count = sum(1 for t in titles if t.state == TitleState.REVIEW)
            if count:
                body = f"{count} track{'s' if count != 1 else ''} to check"
            else:
                body = _first_sentence(job.review_reason or "") or "Waiting for your review"
        return Alert(f"{name} needs you", _clip(body, _MAX_BODY), f"/review/{job.id}", tag, "high")
    if event_key == "completed":
        from app.core.discord_notifier import summarize_episodes

        body = summarize_episodes(titles) or "Ready to watch"
        return Alert(
            f"{name} added to the library", _clip(body, _MAX_BODY), f"/history/{job.id}", tag
        )
    if event_key == "failed":
        body = _first_sentence(job.error_message or "") or "Open it to see why"
        return Alert(f"{name} failed", _clip(body, _MAX_BODY), f"/history/{job.id}", tag)
    return None


TEST_ALERT = Alert(
    "Engram alerts work", "This device gets alerts from Engram.", "/settings", "engram-test"
)


# --- Sending ---------------------------------------------------------------------


@dataclass(frozen=True)
class Delivery:
    """How one send went. ``gone``: the push service says the subscription is dead."""

    ok: bool
    status: int | None
    gone: bool = False
    error: str = ""


def _topic(tag: str) -> str:
    # The Topic header lets the push service replace a queued alert with a newer
    # one for the same disc; RFC 8030 allows at most 32 URL-safe base64 chars.
    return re.sub(r"[^A-Za-z0-9_-]", "", tag)[:32]


def build_request(
    endpoint: str,
    p256dh: str,
    auth: str,
    alert: Alert,
    private_key_pem: str,
    subject: str,
    *,
    ttl: int = DEFAULT_TTL_SECONDS,
) -> tuple[bytes, dict[str, str]]:
    """The encrypted body and the headers (VAPID included) for one alert to one device."""
    from py_vapid import Vapid
    from pywebpush import WebPusher

    check_endpoint(endpoint)
    pusher = WebPusher({"endpoint": endpoint, "keys": {"p256dh": p256dh, "auth": auth}})
    body = pusher.encode(alert.payload(), "aes128gcm")["body"]

    vapid = Vapid.from_pem(private_key_pem.encode("ascii"))
    # Not strict: py_vapid's own check rejects an https subject with a path,
    # which RFC 8292 allows (and which FALLBACK_SUBJECT has).
    vapid.conf["no-strict"] = True
    parts = urlsplit(endpoint)
    claims = {
        "aud": f"{parts.scheme}://{parts.netloc}",
        "sub": subject,
        "exp": int(time.time()) + 12 * 3600,
    }
    headers = {
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        "TTL": str(ttl),
        "Urgency": alert.urgency,
        "Topic": _topic(alert.tag),
    }
    headers.update(vapid.sign(claims))
    return body, headers


async def send(
    endpoint: str,
    p256dh: str,
    auth: str,
    alert: Alert,
    private_key_pem: str,
    subject: str,
    *,
    client: httpx.AsyncClient | None = None,
) -> Delivery:
    """POST one alert. Never raises; never follows a redirect; times out quickly.

    404 and 410 mean the browser dropped the subscription (``gone``). The
    error text names the host and status only, never the endpoint's path.
    """
    host = endpoint_host(endpoint)
    try:
        body, headers = build_request(endpoint, p256dh, auth, alert, private_key_pem, subject)
    except EndpointRefused as exc:
        return Delivery(False, None, error=str(exc))
    except Exception as exc:  # noqa: BLE001 - bad stored keys must not raise into the pipeline
        return Delivery(False, None, error=f"could not encrypt the alert ({type(exc).__name__})")

    owns_client = client is None
    if client is None:
        client = httpx.AsyncClient(timeout=SEND_TIMEOUT_SECONDS, follow_redirects=False)
    try:
        response = await client.post(
            endpoint, content=body, headers=headers, follow_redirects=False
        )
    except httpx.TimeoutException:
        return Delivery(False, None, error=f"{host} did not answer in time")
    except httpx.HTTPError as exc:
        return Delivery(False, None, error=f"{host} could not be reached ({type(exc).__name__})")
    finally:
        if owns_client:
            await client.aclose()

    status = response.status_code
    if status in (200, 201, 202):
        return Delivery(True, status)
    if status in (404, 410):
        return Delivery(False, status, gone=True, error=f"{host} says the device unsubscribed")
    return Delivery(False, status, error=f"{host} answered {status}")
