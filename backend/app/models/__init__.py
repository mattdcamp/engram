"""Data models for UMA."""

from sqlmodel import SQLModel

from app.db_portable import make_portable
from app.models.app_config import AppConfig
from app.models.auth_session import AuthSession
from app.models.box_set import BoxSet
from app.models.disc_job import (
    TERMINAL_JOB_STATES,
    ContentType,
    DiscJob,
    DiscTitle,
    JobState,
    TitleState,
)
from app.models.fingerprint import DiscContribution, FingerprintContribution
from app.models.history_edit import HistoryEdit
from app.models.push import PushDevice, PushVapidKeys
from app.models.rip_sample import RipSample
from app.models.show_ordering import ShowOrderingPreference
from app.models.ui_preference import UiPreference

# After every model module is imported: make the SQLite-flavoured column
# defaults and types work on Postgres too. A no-op for SQLite's DDL and values;
# see app/db_portable.py.
make_portable(SQLModel.metadata)

__all__ = [
    "DiscJob",
    "DiscTitle",
    "JobState",
    "TERMINAL_JOB_STATES",
    "TitleState",
    "ContentType",
    "AppConfig",
    "AuthSession",
    "BoxSet",
    "DiscContribution",
    "FingerprintContribution",
    "HistoryEdit",
    "PushDevice",
    "PushVapidKeys",
    "RipSample",
    "ShowOrderingPreference",
    "UiPreference",
]
