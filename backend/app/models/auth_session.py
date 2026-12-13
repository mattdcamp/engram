"""Signed-in browser sessions for the built-in sign-in (``app.auth``).

The browser's cookie holds only a signed, random session id; everything else
lives here, so the cookie stays small (the WebSocket handshake carries it) and
a session can be ended on the server. The id itself is never stored: the row
is keyed by its SHA-256, so reading the database does not yield a usable
cookie.
"""

from __future__ import annotations

from datetime import datetime

from sqlalchemy import Column, Text
from sqlmodel import Field, SQLModel


class AuthSession(SQLModel, table=True):
    """One signed-in browser."""

    __tablename__ = "auth_sessions"

    # sha256 hex of the random session id in the cookie
    id_hash: str = Field(primary_key=True)
    subject: str
    name: str = ""
    email: str = ""
    # json.dumps of the user's groups, as the provider sent them
    groups_json: str = "[]"
    # The provider's ID token, kept only as the id_token_hint for signing out at
    # the provider. Never sent to the browser.
    id_token: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    # Which provider and client signed this session in ("<issuer> <client id>").
    # A session from another provider or client is not accepted.
    provider_key: str = ""
    created_at: datetime
    expires_at: datetime = Field(index=True)
