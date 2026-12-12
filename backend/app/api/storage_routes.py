"""Free space on the volumes Engram writes to: staging and the two libraries.

The v2 dashboard shows it in its header and warns on a disc whose rip will
not fit. Folder paths are not sent back (the settings screen has them); each
volume is named by its role.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import shutil
from dataclasses import dataclass
from typing import Literal

from fastapi import APIRouter
from pydantic import BaseModel

router = APIRouter(prefix="/api", tags=["v2"])

Role = Literal["staging", "movies", "tv"]


@dataclass(frozen=True)
class Usage:
    """Space on the filesystem holding a folder."""

    free_bytes: int
    total_bytes: int
    # The filesystem's device id: two folders with the same one share free space.
    device: int


def volume_usage(path: str) -> Usage | None:
    """Free and total space where ``path`` lives, or None when it can't be read.

    A folder that doesn't exist yet is measured at its nearest existing parent,
    since that is where its files will land.
    """
    if not path or not path.strip():
        return None
    current = os.path.abspath(os.path.expanduser(path.strip().strip('"')))
    while True:
        with contextlib.suppress(OSError):
            if os.path.isdir(current):
                usage = shutil.disk_usage(current)
                return Usage(usage.free, usage.total, os.stat(current).st_dev)
        parent = os.path.dirname(current)
        if parent == current:
            return None
        current = parent


class StorageVolumeResponse(BaseModel):
    """One folder Engram writes to, and the space left where it lives."""

    role: Role
    configured: bool
    free_bytes: int | None = None
    total_bytes: int | None = None
    # Another role on the same filesystem (sharing its free space), if any.
    same_volume_as: Role | None = None


class StorageResponse(BaseModel):
    volumes: list[StorageVolumeResponse]


def describe_storage(paths: dict[Role, str]) -> list[StorageVolumeResponse]:
    """Measure each role's folder; roles that share a filesystem say so."""
    seen: dict[int, Role] = {}
    volumes: list[StorageVolumeResponse] = []
    for role, path in paths.items():
        usage = volume_usage(path)
        if usage is None:
            volumes.append(StorageVolumeResponse(role=role, configured=bool(path and path.strip())))
            continue
        volumes.append(
            StorageVolumeResponse(
                role=role,
                configured=True,
                free_bytes=usage.free_bytes,
                total_bytes=usage.total_bytes,
                same_volume_as=seen.get(usage.device),
            )
        )
        seen.setdefault(usage.device, role)
    return volumes


async def configured_paths() -> dict[Role, str]:
    from app.services.config_service import get_config

    config = await get_config()
    return {
        "staging": config.staging_path or "",
        "movies": config.library_movies_path or "",
        "tv": config.library_tv_path or "",
    }


@router.get("/storage", response_model=StorageResponse)
async def get_storage() -> StorageResponse:
    """Free space for staging and the movie and TV libraries.

    Measured off the event loop: a sleeping network share can block a
    disk_usage call for seconds.
    """
    paths = await configured_paths()
    return StorageResponse(volumes=await asyncio.to_thread(describe_storage, paths))
