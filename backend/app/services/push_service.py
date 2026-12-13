"""Alerts on a phone: the server's key pair, the devices, and sending job events to them.

``send_job_event`` is the pipeline's entry point, called from the same place
the Discord notification is sent (``JobManager._send_discord_notification_for_state``),
so both channels share one event stream. It reads the settings first and
returns at once when alerts are off. It never raises and is run as a
background task with a timeout, so a slow push service can't hold up a job.

Delivery rules: a 404 or 410 from the push service removes the device (the
browser unsubscribed). Any other failure counts against it; after
``BACKOFF_AFTER`` failures in a row the device is skipped for a while that
doubles each time (``backoff_seconds``), and a success resets it. A test send
ignores the back-off.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from loguru import logger
from sqlmodel import select

from app import database
from app.core import web_push
from app.core.web_push import Alert, Delivery, EndpointRefused
from app.models.push import PushDevice, PushVapidKeys

BACKOFF_AFTER = 3
BACKOFF_BASE_SECONDS = 5 * 60
BACKOFF_MAX_SECONDS = 24 * 3600
# The whole fan-out for one event, on top of each request's own timeout.
EVENT_TIMEOUT_SECONDS = 30.0

_key_lock = asyncio.Lock()


def _now() -> datetime:
    return datetime.now(UTC)


def _aware(value: datetime) -> datetime:
    # SQLite keeps no zone; every value stored here is UTC.
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def backoff_seconds(consecutive_failures: int) -> int:
    """How long a failing device rests before the next try; 0 below ``BACKOFF_AFTER``."""
    if consecutive_failures < BACKOFF_AFTER:
        return 0
    return min(
        BACKOFF_BASE_SECONDS * 2 ** (consecutive_failures - BACKOFF_AFTER), BACKOFF_MAX_SECONDS
    )


def is_resting(device: PushDevice, now: datetime | None = None) -> bool:
    wait = backoff_seconds(device.consecutive_failures or 0)
    if not wait or device.last_failure_at is None:
        return False
    return _aware(now or _now()) < _aware(device.last_failure_at) + timedelta(seconds=wait)


# --- The key pair ----------------------------------------------------------------


async def get_keys() -> PushVapidKeys | None:
    async with database.async_session() as session:
        return (await session.execute(select(PushVapidKeys).limit(1))).scalar_one_or_none()


async def get_public_key() -> str | None:
    keys = await get_keys()
    return keys.public_key if keys else None


def _generate_keys() -> tuple[str, str]:
    """A fresh P-256 pair: (public key as base64url, private key as PKCS#8 PEM)."""
    import base64

    from cryptography.hazmat.primitives import serialization
    from py_vapid import Vapid

    vapid = Vapid()
    vapid.generate_keys()
    raw = vapid.public_key.public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint
    )
    public = base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")
    return public, vapid.private_pem().decode("ascii")


async def ensure_keys() -> str:
    """The public key, making the pair the first time. The private key stays in the DB."""
    async with _key_lock:
        existing = await get_keys()
        if existing is not None:
            return existing.public_key
        public, private = await asyncio.to_thread(_generate_keys)
        try:
            async with database.async_session() as session:
                session.add(
                    PushVapidKeys(public_key=public, private_key_pem=private, created_at=_now())
                )
                await session.commit()
        except Exception as exc:
            # A database error quotes the statement's parameters, the private
            # key among them; re-raise without it so no log line carries it.
            raise RuntimeError(
                f"Could not store the push key pair ({type(exc).__name__})"
            ) from None
        logger.info("Alerts: made the server's push key pair")
        return public


# --- Devices ---------------------------------------------------------------------


async def list_devices() -> list[PushDevice]:
    async with database.async_session() as session:
        rows = await session.execute(select(PushDevice).order_by(PushDevice.id))
        return list(rows.scalars().all())


async def save_device(
    endpoint: str, p256dh: str, auth: str, user_agent: str | None, label: str | None = None
) -> PushDevice:
    """Add a device, or refresh its keys if the endpoint is known. Raises ``EndpointRefused``."""
    web_push.check_endpoint(endpoint)
    web_push.check_keys(p256dh, auth)
    name = web_push.clean_label(label or "") or web_push.label_from_user_agent(user_agent)
    async with database.async_session() as session:
        device = (
            await session.execute(select(PushDevice).where(PushDevice.endpoint == endpoint))
        ).scalar_one_or_none()
        if device is None:
            device = PushDevice(
                endpoint=endpoint, p256dh=p256dh, auth=auth, label=name, created_at=_now()
            )
        else:
            device.p256dh, device.auth = p256dh, auth
            device.consecutive_failures = 0
            device.last_failure_at = None
        session.add(device)
        await session.commit()
        await session.refresh(device)
        return device


async def rename_device(device_id: int, label: str) -> PushDevice | None:
    name = web_push.clean_label(label)
    if not name:
        raise EndpointRefused("A device needs a name.")
    async with database.async_session() as session:
        device = await session.get(PushDevice, device_id)
        if device is None:
            return None
        device.label = name
        session.add(device)
        await session.commit()
        await session.refresh(device)
        return device


async def remove_device(device_id: int) -> bool:
    async with database.async_session() as session:
        device = await session.get(PushDevice, device_id)
        if device is None:
            return False
        await session.delete(device)
        await session.commit()
        return True


async def _record(device_id: int, delivery: Delivery) -> None:
    """Store how a send went: remove a gone device, count a failure, clear on success."""
    async with database.async_session() as session:
        device = await session.get(PushDevice, device_id)
        if device is None:
            return
        if delivery.gone:
            await session.delete(device)
            logger.info(f"Alerts: removed device {device_id}: {delivery.error}")
        elif delivery.ok:
            device.last_success_at = _now()
            device.consecutive_failures = 0
            device.last_failure_at = None
            session.add(device)
        else:
            device.consecutive_failures = (device.consecutive_failures or 0) + 1
            device.last_failure_at = _now()
            session.add(device)
            logger.warning(
                f"Alerts: device {device_id} not reached "
                f"({device.consecutive_failures} in a row): {delivery.error}"
            )
        await session.commit()


async def _subject() -> str:
    from app.services.config_service import get_config

    config = await get_config()
    return web_push.vapid_subject(getattr(config, "dashboard_base_url", "") or "")


async def _deliver(device: PushDevice, alert: Alert, keys: PushVapidKeys, subject: str) -> Delivery:
    delivery = await web_push.send(
        device.endpoint, device.p256dh, device.auth, alert, keys.private_key_pem, subject
    )
    await _record(device.id, delivery)
    return delivery


# --- Sending ---------------------------------------------------------------------


@dataclass(frozen=True)
class TestResult:
    sent: bool
    removed: bool
    message: str


async def send_test(device_id: int) -> TestResult | None:
    """Send the test alert to one device now and say how it went. None: no such device."""
    async with database.async_session() as session:
        device = await session.get(PushDevice, device_id)
    if device is None:
        return None
    keys = await get_keys()
    if keys is None:
        return TestResult(False, False, "Alerts have not been turned on yet.")
    delivery = await _deliver(device, web_push.TEST_ALERT, keys, await _subject())
    if delivery.ok:
        return TestResult(True, False, "Sent. It should arrive in a few seconds.")
    if delivery.gone:
        return TestResult(
            False, True, "The browser has dropped this subscription, so the device was removed."
        )
    return TestResult(False, False, f"Not sent: {delivery.error}.")


def _event_enabled(config, event_key: str) -> bool:
    toggles = {
        "review": config.push_notify_review,
        "completed": config.push_notify_completed,
        "failed": config.push_notify_failed,
    }
    # `is False`, like Discord's: a NULL left by an out-of-band schema change reads as on.
    return event_key in toggles and toggles[event_key] is not False


async def _send_job_event(job_id: int, event_key: str) -> None:
    from app.models.disc_job import DiscJob, DiscTitle
    from app.services.config_service import get_config

    config = await get_config()
    # `is True`: the master switch is opt-in, so a NULL reads as off.
    if getattr(config, "push_enabled", False) is not True:
        return
    if not _event_enabled(config, event_key):
        return
    keys = await get_keys()
    if keys is None:
        return
    now = _now()
    devices = [d for d in await list_devices() if not is_resting(d, now)]
    if not devices:
        return
    async with database.async_session() as session:
        job = await session.get(DiscJob, job_id)
        if job is None:
            return
        titles = list(
            (await session.execute(select(DiscTitle).where(DiscTitle.job_id == job_id)))
            .scalars()
            .all()
        )
    alert = None
    if event_key == "review" and getattr(config, "push_quick_approve", False) is True:
        alert = await _quick_alert(job, titles)
    if alert is None:
        alert = web_push.build_alert(job, titles, event_key)
    if alert is None:
        return
    subject = web_push.vapid_subject(config.dashboard_base_url or "")
    await asyncio.gather(*(_deliver(d, alert, keys, subject) for d in devices))


async def _quick_alert(job, titles) -> Alert | None:
    """The quick-approve alert, when one tap could add this disc now; else None (the usual alert)."""
    from app.core.discord_notifier import review_awaits_rip
    from app.services import quick_approve_service

    if review_awaits_rip(job, titles):
        return None
    try:
        evaluation = await quick_approve_service.evaluate(job.id)
    except Exception as exc:  # noqa: BLE001 - the usual alert still goes out
        logger.warning(f"Job {job.id}: quick approve check failed: {type(exc).__name__}")
        return None
    if evaluation is None or not evaluation.decision.ready:
        return None
    decision = evaluation.decision
    return web_push.quick_alert(job, len(decision.adding), len(decision.skipping))


async def send_job_event(job_id: int, event_key: str) -> None:
    """Alert every device about one job event, if alerts and that event are on. Never raises."""
    if event_key not in web_push.PUSH_EVENT_KEYS:
        return
    try:
        await asyncio.wait_for(_send_job_event(job_id, event_key), EVENT_TIMEOUT_SECONDS)
    except TimeoutError:
        logger.warning(f"Job {job_id}: alerts for {event_key} took too long; gave up")
    except Exception as exc:  # noqa: BLE001 - alerts must never affect a job
        # The type only: a message could quote a request, and with it an endpoint.
        logger.warning(f"Job {job_id}: alerts for {event_key} failed: {type(exc).__name__}")
