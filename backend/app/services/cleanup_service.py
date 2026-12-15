"""Cleanup Service - Handles staging directory cleanup and DiscDB export.

Extracted from JobManager to isolate cleanup concerns.
"""

import asyncio
import logging
import os
import shutil
import time
from pathlib import Path

from sqlmodel import select

from app.database import async_session
from app.models import TERMINAL_JOB_STATES, DiscJob, JobState
from app.models.disc_job import DiscTitle

logger = logging.getLogger(__name__)

# How long after a delete that left something behind to try again, in seconds.
# A file another process still has open cannot be removed for good until that
# process lets go: over NFS the server renames it to ".nfsXXXX" and the folder
# stays "not empty". A player streaming a track can hold one for hours, so the
# waits stretch to about eight hours in all before giving up.
RETRY_DELAYS = (5, 30, 120, 600, 1800, 3600, 7200, 14400)

# A staging folder younger than this is never swept as a leftover: a rip that has
# just started has an empty folder too.
LEFTOVER_MIN_AGE_SECONDS = 600


def _remove_tree(path: Path) -> list[str]:
    """Delete ``path`` and everything in it; return what could not be removed.

    Blocking. Unlike a bare ``rmtree`` it does not stop at the first entry that
    refuses: everything that can go does, so a busy file costs only itself.
    The result is empty when the folder is gone, else up to five names in it.
    """
    shutil.rmtree(path, ignore_errors=True)
    try:
        return sorted(entry.name for entry in os.scandir(path))[:5] or ["(the folder itself)"]
    except FileNotFoundError:
        return []
    except OSError as e:
        return [f"({e})"]


def _holds_only_busy_leftovers(path: Path) -> bool:
    """True when nothing under ``path`` is a real file: only folders and ".nfs*".

    Such a folder is what a delete leaves when a file in it was still open. It
    holds nothing a retry, a recovery or a person could want.
    """
    for _root, _dirs, files in os.walk(path):
        if any(not name.startswith(".nfs") for name in files):
            return False
    return True


class CleanupService:
    """Manages staging cleanup policies and auto-export."""

    def __init__(self) -> None:
        # Folders a delete could not finish, each with the task retrying it.
        self._retries: dict[Path, asyncio.Task] = {}

    async def on_job_terminal(self, job_id: int, state: JobState) -> None:
        """Called by state machine when a job reaches COMPLETED or FAILED."""
        from app.services.config_service import get_config

        config = await get_config()
        policy = config.staging_cleanup_policy

        # "manual" and "after_days" need no action here ("after_days" is handled
        # by a background task).
        if policy == "on_completion" or (policy == "on_success" and state == JobState.COMPLETED):
            await self.delete_staging(job_id)

        # Auto-export for TheDiscDB contributions
        from app.core.features import DISCDB_CONTRIBUTIONS_ENABLED

        if (
            DISCDB_CONTRIBUTIONS_ENABLED
            and state == JobState.COMPLETED
            and config.discdb_contributions_enabled
        ):
            await self.auto_export_for_discdb(job_id, config)

    async def delete_staging(self, job_id: int) -> None:
        """Delete the staging directory for a job.

        For a disc rip, staging_path is a regenerable temp dir under the
        staging root, so deleting it just reclaims space. For a manual import
        (drive_id == "import"), staging_path is the user's *original*
        source folder on disk (the folder they picked, or a subfolder of it).
        Successfully imported files are *moved* out of it, so cleanup has
        nothing legitimate to reclaim — and an rmtree would destroy whatever
        remains, including content the importer never scanned (e.g. Season
        subfolders skipped by the flat-file scan). Never delete an import
        source.
        """
        async with async_session() as session:
            job = await session.get(DiscJob, job_id)
            if not job or not job.staging_path:
                return

            if job.drive_id == "import":
                logger.info(
                    "Skipping staging cleanup for import job %s: %s is the user's "
                    "source directory, not regenerable staging",
                    job_id,
                    job.staging_path,
                )
                return

            staging_path = Path(job.staging_path)

        # Off the event loop, and outside the session: deleting tens of gigabytes
        # from a network share takes a while.
        if not await asyncio.to_thread(staging_path.exists):
            return
        left = await asyncio.to_thread(_remove_tree, staging_path)
        if not left:
            logger.info(f"Cleaned up staging directory: {staging_path}")
            return

        # Something in it is still open somewhere (a player streaming a track, an
        # FFmpeg run): the space is only freed, and the folder only removable,
        # once that lets go. One failed attempt used to leave the folder for good.
        logger.info(
            f"Staging for job {job_id} is still in use ({', '.join(left)} left in "
            f"{staging_path}); trying again in {RETRY_DELAYS[0]}s"
        )
        self._retry_later(job_id, staging_path)

    def _retry_later(self, job_id: int, staging_path: Path) -> None:
        running = self._retries.get(staging_path)
        if running is not None and not running.done():
            return
        task = asyncio.create_task(
            self._retry_delete(job_id, staging_path), name=f"staging-cleanup-retry-{job_id}"
        )
        self._retries[staging_path] = task
        task.add_done_callback(lambda done: self._retry_finished(staging_path, done))

    def _retry_finished(self, staging_path: Path, task: asyncio.Task) -> None:
        if self._retries.get(staging_path) is task:
            del self._retries[staging_path]
        if not task.cancelled() and (error := task.exception()) is not None:
            logger.error(f"Staging cleanup retry for {staging_path} failed", exc_info=error)

    async def _retry_delete(self, job_id: int, staging_path: Path) -> None:
        """Keep trying to delete a staging folder a delete left behind."""
        left: list[str] = []
        for delay in RETRY_DELAYS:
            await asyncio.sleep(delay)
            if not await self._still_wants_deleting(job_id, staging_path):
                return
            left = await asyncio.to_thread(_remove_tree, staging_path)
            if not left:
                logger.info(f"Cleaned up staging directory: {staging_path} (after a retry)")
                return
        logger.warning(
            f"Failed to clean staging for job {job_id}: {', '.join(left)} still in "
            f"{staging_path} after {len(RETRY_DELAYS)} retries. It is removed at the "
            f"next start once nothing holds it."
        )

    async def _still_wants_deleting(self, job_id: int, staging_path: Path) -> bool:
        """False once the folder is gone, or the job is using it again.

        A failed job can be retried from its staging folder, which makes the job
        live again; a folder it is working in must not be deleted under it.
        """
        if not await asyncio.to_thread(staging_path.exists):
            return False
        async with async_session() as session:
            job = await session.get(DiscJob, job_id)
        if job is None:
            return True
        return (
            job.state in TERMINAL_JOB_STATES
            and job.drive_id != "import"
            and bool(job.staging_path)
            and Path(job.staging_path) == staging_path
        )

    async def cancel_retries(self) -> None:
        """Stop the retry tasks (shutdown). What they left is swept at the next start."""
        tasks = [task for task in self._retries.values() if not task.done()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)

    async def sweep_leftovers(self, staging_root: str) -> int:
        """Remove what interrupted deletes left under the staging root; return how many.

        A delete that met an open file leaves the folder behind, empty or holding
        only ".nfs*" names, and a restart forgets the retry. This removes those:
        ``job_*`` folders directly inside the staging root that hold no real file,
        are not brand new, and are not the folder of a job still in progress.
        The staging cleanup policy is not consulted: there is nothing in them to keep.
        """
        root = Path(staging_root)
        async with async_session() as session:
            rows = await session.execute(
                select(DiscJob.staging_path).where(
                    DiscJob.state.notin_(list(TERMINAL_JOB_STATES)),  # type: ignore[attr-defined]
                    DiscJob.staging_path.is_not(None),  # type: ignore[union-attr]
                )
            )
            in_use = {Path(path) for (path,) in rows if path}

        def sweep() -> list[Path]:
            removed: list[Path] = []
            try:
                candidates = [d for d in root.iterdir() if d.is_dir() and d.name.startswith("job_")]
            except OSError:
                return removed
            cutoff = time.time() - LEFTOVER_MIN_AGE_SECONDS
            for folder in candidates:
                try:
                    if folder in in_use or folder.stat().st_mtime > cutoff:
                        continue
                    if not _holds_only_busy_leftovers(folder):
                        continue
                except OSError:
                    continue
                if not _remove_tree(folder):
                    removed.append(folder)
            return removed

        removed = await asyncio.to_thread(sweep)
        for folder in removed:
            logger.info(f"Removed leftover staging folder: {folder}")
        return len(removed)

    async def auto_export_for_discdb(self, job_id: int, config) -> None:
        """Auto-export disc data for TheDiscDB contribution."""
        # Brief delay to let MakeMKV log files flush to disk
        await asyncio.sleep(2)
        try:
            from app.core.discdb_exporter import generate_export, mark_exported

            async with async_session() as session:
                job = await session.get(DiscJob, job_id)
                if not job or not job.content_hash:
                    return

                stmt = select(DiscTitle).where(DiscTitle.job_id == job_id)
                titles = list((await session.execute(stmt)).scalars().all())

                from app import __version__

                export_dir = generate_export(job, titles, config, app_version=__version__)
                if export_dir:
                    await mark_exported(job_id, session)
                    logger.info(f"Job {job_id}: Auto-exported disc data to {export_dir}")
        except Exception as e:
            logger.warning(f"Job {job_id}: Failed to auto-export disc data: {e}")

    async def run_timed_cleanup(self, staging_root: str, max_age_days: int) -> None:
        """Background task: periodically delete staging dirs older than max_age_days."""
        interval = 3600  # Check every hour
        while True:
            try:
                await asyncio.sleep(interval)
                root = Path(staging_root)
                if not root.exists():
                    continue

                now = time.time()
                cutoff = now - (max_age_days * 86400)

                for d in root.iterdir():
                    # This path does its own rmtree without the import guard in
                    # delete_staging, so it relies on a structural invariant to
                    # never touch a user's import source: it only deletes dirs
                    # that are (a) directly inside the managed staging_root and
                    # (b) named "job_*". Import sources are the user's chosen
                    # import folder (or a subfolder of it), which is neither
                    # under staging_root nor named "job_*" — disc-rip staging
                    # dirs are the only things created with that prefix here. If
                    # that convention ever changes, add a drive_id == "import"
                    # DB cross-check before deleting.
                    if not d.is_dir() or not d.name.startswith("job_"):
                        continue
                    try:
                        mtime = d.stat().st_mtime
                        if mtime < cutoff:
                            shutil.rmtree(d)
                            logger.info(
                                f"Timed cleanup: deleted staging dir {d.name} "
                                f"(age: {(now - mtime) / 86400:.1f} days)"
                            )
                    except Exception as e:
                        logger.warning(f"Timed cleanup: failed to delete {d}: {e}")
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error(f"Timed cleanup error: {e}", exc_info=True)
