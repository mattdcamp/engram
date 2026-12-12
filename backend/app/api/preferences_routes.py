"""Interface preferences: a small key/value store the v2 interface reads and merges.

``GET /api/preferences`` returns every stored key as one object.
``PUT /api/preferences`` merges: only the keys sent change, and a ``null``
value deletes its key. Values are any JSON. Defaults stay in the frontend, so
an absent key means "use the default".

Unguarded like ``GET/PUT /api/config``: these are display choices, not
settings that make the server act, and every device of the install shares them.
"""

from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import JsonValue, RootModel
from sqlalchemy.ext.asyncio import AsyncSession
from sqlmodel import select

from app.database import get_session
from app.models.ui_preference import UiPreference

router = APIRouter(prefix="/api", tags=["preferences"])

# Dotted lowercase names such as "settings.last_section".
KEY_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_.-]{0,99}$")
# A preference is a small display choice; a cap keeps a buggy client from
# turning the table into a blob store.
MAX_VALUE_BYTES = 16 * 1024
MAX_KEYS_PER_REQUEST = 50


class Preferences(RootModel[dict[str, JsonValue]]):
    """Every stored preference, by key."""


class PreferencesUpdate(RootModel[dict[str, JsonValue]]):
    """The keys to change. A ``null`` value deletes the key."""


async def _all(session: AsyncSession) -> dict[str, JsonValue]:
    rows = (await session.execute(select(UiPreference))).scalars().all()
    return {row.key: json.loads(row.value) for row in rows}


@router.get("/preferences", response_model=Preferences)
async def get_preferences(
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Preferences:
    """Every stored interface preference, as one object."""
    return Preferences(await _all(session))


@router.put("/preferences", response_model=Preferences)
async def update_preferences(
    update: PreferencesUpdate,
    session: Annotated[AsyncSession, Depends(get_session)],
) -> Preferences:
    """Merge the keys sent into the stored preferences and return them all.

    Keys not in the body are left alone; a ``null`` value deletes its key.
    """
    changes = update.root
    if len(changes) > MAX_KEYS_PER_REQUEST:
        raise HTTPException(status_code=422, detail="Too many preferences in one request.")
    encoded: dict[str, str | None] = {}
    for key, value in changes.items():
        if not KEY_PATTERN.match(key):
            raise HTTPException(
                status_code=422,
                detail=f"{key!r} is not a preference name (lowercase letters, digits, '.', '_', '-').",
            )
        if value is None:
            encoded[key] = None
            continue
        text = json.dumps(value, separators=(",", ":"))
        if len(text.encode()) > MAX_VALUE_BYTES:
            raise HTTPException(status_code=422, detail=f"The value of {key!r} is too large.")
        encoded[key] = text

    now = datetime.now(UTC)
    for key, text in encoded.items():
        row = await session.get(UiPreference, key)
        if text is None:
            if row is not None:
                await session.delete(row)
        elif row is None:
            session.add(UiPreference(key=key, value=text, updated_at=now))
        else:
            row.value = text
            row.updated_at = now
    await session.commit()
    return Preferences(await _all(session))
