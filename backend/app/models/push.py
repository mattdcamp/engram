"""Alerts on a phone (Web Push): the devices that asked for them, and the server's key.

A device is one browser's push subscription: the push service's endpoint URL
and the two keys the browser made for encrypting messages to it. The server's
own VAPID key pair signs every request so the push service knows the messages
come from the server the browser subscribed to.

The key pair lives in its own table, not in ``app_config``, so no settings
read, export or log line can carry the private key by accident.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import text
from sqlmodel import Field, SQLModel


class PushVapidKeys(SQLModel, table=True):
    """The server's VAPID key pair; one row, made the first time alerts are turned on."""

    __tablename__ = "push_vapid_keys"

    id: int | None = Field(default=None, primary_key=True)
    # The application server key browsers subscribe with: base64url of the
    # uncompressed P-256 point, no padding. Public.
    public_key: str
    # PKCS#8 PEM. Secret: never returned by an API, exported or logged.
    private_key_pem: str
    created_at: datetime


class PushDevice(SQLModel, table=True):
    """One browser on one device that receives alerts."""

    __tablename__ = "push_devices"

    id: int | None = Field(default=None, primary_key=True)
    # The push service URL the server POSTs to. Its path identifies the
    # browser, so it is never logged in full or returned by the API.
    endpoint: str = Field(index=True, unique=True)
    # The browser's encryption keys (base64url), for aes128gcm.
    p256dh: str
    auth: str
    # "iPhone · Safari", from the user agent; the user can rename it.
    label: str
    created_at: datetime
    last_success_at: datetime | None = None
    last_failure_at: datetime | None = None
    # Failed deliveries in a row (not counting 404/410, which remove the
    # device). Sending backs off as this grows; a success resets it.
    consecutive_failures: int = Field(default=0, sa_column_kwargs={"server_default": text("0")})
