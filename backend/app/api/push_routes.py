"""Alerts on a phone (Web Push), v2.

- ``GET /api/push``: whether alerts are on and the server's public key (null
  until alerts are first turned on).
- ``POST /api/push/start``: turn alerts on. Makes the key pair the first time
  and switches ``push_enabled`` on; answers the public key to subscribe with.
- ``GET /api/push/devices``: the devices that get alerts.
- ``POST /api/push/devices``: save this browser's subscription.
- ``PATCH /api/push/devices/{id}``: rename a device.
- ``DELETE /api/push/devices/{id}``: stop alerts to a device.
- ``POST /api/push/devices/{id}/test``: send it a test alert now.
- ``GET /api/jobs/{id}/quick-approve``: whether one tap can add the disc to
  the library, and what it would add and skip (``app.core.quick_approve``).
- ``POST /api/jobs/{id}/quick-approve``: decide again and add it. 409 with a
  short reason when it can't (or ``push_quick_approve`` is off).

The private key never leaves the server, and neither does a device's endpoint
or keys: the list carries a fingerprint (``endpoint_tag``) so a browser can
find its own row. State-changing requests are covered by the app-wide
``CrossSiteGuardMiddleware``.
"""

from __future__ import annotations

from dataclasses import asdict
from datetime import datetime
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from app.core import web_push
from app.core.web_push import EndpointRefused
from app.models.push import PushDevice
from app.services import push_service, quick_approve_service

router = APIRouter(prefix="/api", tags=["v2"])


class PushStateResponse(BaseModel):
    enabled: bool = Field(description="The master switch (push_enabled).")
    public_key: str | None = Field(
        description="The VAPID application server key (base64url); null until alerts are first on."
    )
    device_count: int


class PushDeviceResponse(BaseModel):
    id: int
    label: str
    service: str = Field(description="Whose push service delivers it: Apple, Google, Mozilla, ...")
    endpoint_tag: str = Field(
        description="First 16 hex digits of the SHA-256 of the endpoint, to recognise this browser."
    )
    created_at: datetime
    last_success_at: datetime | None
    consecutive_failures: int


class PushKeysBody(BaseModel):
    p256dh: str = Field(max_length=200)
    auth: str = Field(max_length=100)


class PushSubscribeBody(BaseModel):
    """A browser's ``PushSubscription.toJSON()``, optionally with a name."""

    endpoint: str = Field(max_length=web_push.MAX_ENDPOINT_LENGTH)
    keys: PushKeysBody
    label: str | None = Field(default=None, max_length=200)


class PushRenameBody(BaseModel):
    label: str = Field(max_length=200)


class PushTestResponse(BaseModel):
    sent: bool
    removed: bool = Field(description="The push service said the device is gone; it was removed.")
    message: str


def _device(device: PushDevice) -> PushDeviceResponse:
    return PushDeviceResponse(
        id=device.id,
        label=device.label,
        service=web_push.service_name(device.endpoint),
        endpoint_tag=web_push.endpoint_tag(device.endpoint),
        created_at=device.created_at,
        last_success_at=device.last_success_at,
        consecutive_failures=device.consecutive_failures or 0,
    )


async def _state() -> PushStateResponse:
    from app.services.config_service import get_config

    config = await get_config()
    return PushStateResponse(
        enabled=config.push_enabled is True,
        public_key=await push_service.get_public_key(),
        device_count=len(await push_service.list_devices()),
    )


@router.get("/push", response_model=PushStateResponse)
async def get_push_state() -> PushStateResponse:
    return await _state()


@router.post("/push/start", response_model=PushStateResponse)
async def start_push() -> PushStateResponse:
    from app.services.config_service import update_config

    await push_service.ensure_keys()
    await update_config(push_enabled=True)
    return await _state()


@router.get("/push/devices", response_model=list[PushDeviceResponse])
async def list_push_devices() -> list[PushDeviceResponse]:
    return [_device(d) for d in await push_service.list_devices()]


@router.post("/push/devices", response_model=PushDeviceResponse, status_code=201)
async def subscribe_push_device(body: PushSubscribeBody, request: Request) -> PushDeviceResponse:
    if await push_service.get_public_key() is None:
        raise HTTPException(status_code=409, detail="Turn alerts on first.")
    try:
        device = await push_service.save_device(
            body.endpoint,
            body.keys.p256dh,
            body.keys.auth,
            request.headers.get("user-agent"),
            body.label,
        )
    except EndpointRefused as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return _device(device)


@router.patch("/push/devices/{device_id}", response_model=PushDeviceResponse)
async def rename_push_device(device_id: int, body: PushRenameBody) -> PushDeviceResponse:
    try:
        device = await push_service.rename_device(device_id, body.label)
    except EndpointRefused as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    if device is None:
        raise HTTPException(status_code=404, detail="No such device.")
    return _device(device)


@router.delete("/push/devices/{device_id}", status_code=204)
async def remove_push_device(device_id: int) -> Response:
    if not await push_service.remove_device(device_id):
        raise HTTPException(status_code=404, detail="No such device.")
    return Response(status_code=204)


@router.post("/push/devices/{device_id}/test", response_model=PushTestResponse)
async def test_push_device(device_id: int) -> PushTestResponse:
    result = await push_service.send_test(device_id)
    if result is None:
        raise HTTPException(status_code=404, detail="No such device.")
    return PushTestResponse(sent=result.sent, removed=result.removed, message=result.message)


# --- Quick approve from the review alert ----------------------------------------

QUICK_OFF = "Quick approve is off. Turn it on in Settings, Notifications."


class QuickItemResponse(BaseModel):
    title_id: int
    title_index: int
    label: str = Field(description='"S01E03", "Extra", "The film", "Discarded", "Not added".')
    why: str = Field(description="Why it is skipped; empty for one that is added.")


class QuickApproveResponse(BaseModel):
    """What one tap would do for a disc, or why it can't."""

    job_id: int
    name: str = Field(description='The disc as the alert names it ("Show S1 disc 2").')
    enabled: bool = Field(description="The push_quick_approve setting.")
    ready: bool = Field(description="One tap can add it now.")
    reason: str | None = Field(description="Why not, in a short sentence; null when ready.")
    kind: Literal["movie", "tv"] | None
    adding: list[QuickItemResponse]
    skipping: list[QuickItemResponse]
    deletes_rips: int = Field(description="A film: other rips the add deletes from staging.")
    digest: str = Field(
        description="Changes when what the tap sends changes; pass it back as `expect`."
    )


class QuickApproveBody(BaseModel):
    expect: str | None = Field(
        default=None,
        max_length=64,
        description="The digest the screen showed. If the disc changed since, nothing is added.",
    )


class QuickApproveResult(BaseModel):
    job_id: int
    name: str
    added: int
    skipped: int
    message: str


def _items(rows) -> list[QuickItemResponse]:
    return [QuickItemResponse(**asdict(row)) for row in rows]


def _quick_response(evaluation, enabled: bool) -> QuickApproveResponse:
    decision = evaluation.decision
    ready = enabled and decision.ready
    return QuickApproveResponse(
        job_id=evaluation.job.id,
        name=web_push.disc_name(evaluation.job),
        enabled=enabled,
        ready=ready,
        reason=None if ready else (decision.reason if enabled else QUICK_OFF),
        kind=decision.kind,
        adding=_items(decision.adding),
        skipping=_items(decision.skipping),
        deletes_rips=decision.deletes_rips,
        digest=decision.digest,
    )


async def _quick_enabled() -> bool:
    from app.services.config_service import get_config

    return getattr(await get_config(), "push_quick_approve", False) is True


@router.get("/jobs/{job_id}/quick-approve", response_model=QuickApproveResponse)
async def get_quick_approve(job_id: int) -> QuickApproveResponse:
    """Whether one tap can add this disc to the library, and what it adds and skips. Read-only."""
    evaluation = await quick_approve_service.evaluate(job_id)
    if evaluation is None:
        raise HTTPException(status_code=404, detail="Job not found")
    return _quick_response(evaluation, await _quick_enabled())


@router.post(
    "/jobs/{job_id}/quick-approve",
    response_model=QuickApproveResult,
    responses={409: {"description": "Not added: the reason is in `detail`."}},
)
async def post_quick_approve(
    job_id: int, body: QuickApproveBody | None = None
) -> QuickApproveResult:
    """Add the disc to the library exactly as the review page's approve-all would.

    Decides again first. Episodes already in the library are skipped, never
    replaced; anything that wants a look is refused with 409.
    """
    if not await _quick_enabled():
        raise HTTPException(status_code=409, detail=QUICK_OFF)
    try:
        evaluation = await quick_approve_service.approve(job_id, body.expect if body else None)
    except quick_approve_service.QuickRefused as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if evaluation is None:
        raise HTTPException(status_code=404, detail="Job not found")
    decision = evaluation.decision
    added, skipped = len(decision.adding), len(decision.skipping)
    message = f"Added {added} track{'s' if added != 1 else ''} to the library"
    message += f", skipped {skipped}." if skipped else "."
    return QuickApproveResult(
        job_id=job_id,
        name=web_push.disc_name(evaluation.job),
        added=added,
        skipped=skipped,
        message=message,
    )
