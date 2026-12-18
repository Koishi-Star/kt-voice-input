"""Raw package API: the multipart WAV upload proxy.

Everything that can be expressed as JSON (profiles, keys, connection tests)
lives in the package owner RPC (``owner.py``). Audio uploads need multipart
streaming, so this router keeps the single ``POST /transcribe`` endpoint and
resolves the caller's per-user scope from the host auth helpers.
"""

from __future__ import annotations

import struct
from typing import Any

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile

from kohakuterrarium.api.ext import require_user

from . import config as cfg
from . import providers

router = APIRouter()

_WAV_CONTENT_TYPES = {
    "audio/wav",
    "audio/x-wav",
    "audio/wave",
    "audio/vnd.wave",
    "application/octet-stream",
    "application/wav",
    "",
}


def _fail(
    status_code: int,
    code: str,
    message: str,
    *,
    retry: bool = False,
    upstream_status: int | None = None,
) -> HTTPException:
    detail: dict[str, Any] = {"code": code, "message": message}
    if upstream_status is not None:
        detail["upstream_status"] = upstream_status
    return HTTPException(
        status_code=status_code,
        detail=detail,
        headers={providers.RETRY_HEADER: "1" if retry else "0"},
    )


def _parse_wav(content: bytes) -> tuple[int, int, float]:
    """Validate a mono 16-bit PCM WAV and return (channels, rate, seconds)."""
    if len(content) < 44 or content[:4] != b"RIFF" or content[8:12] != b"WAVE":
        raise ValueError("Not a valid WAV file.")
    offset = 12
    fmt: tuple[int, int, int, int, int] | None = None
    data_size: int | None = None
    while offset + 8 <= len(content):
        chunk_id = content[offset : offset + 4]
        chunk_size = struct.unpack_from("<I", content, offset + 4)[0]
        payload = offset + 8
        if chunk_id == b"fmt ":
            if chunk_size < 16 or payload + 16 > len(content):
                raise ValueError("Incomplete WAV fmt chunk.")
            fmt = struct.unpack_from("<HHIIHH", content, payload)
        elif chunk_id == b"data":
            data_size = max(0, min(chunk_size, len(content) - payload))
            break
        next_offset = payload + chunk_size + (chunk_size & 1)
        if next_offset <= offset:
            break
        offset = next_offset
    if fmt is None or data_size is None:
        raise ValueError("WAV file is missing a fmt or data chunk.")
    audio_format, channels, sample_rate, byte_rate, block_align, bits = fmt
    if audio_format != 1:
        raise ValueError("Only PCM WAV audio is supported.")
    if channels != 1:
        raise ValueError("Only mono WAV audio is supported.")
    if bits != 16:
        raise ValueError("Only 16-bit PCM WAV audio is supported.")
    if sample_rate < 8000 or sample_rate > 96000:
        raise ValueError("Unsupported WAV sample rate.")
    expected_byte_rate = sample_rate * channels * (bits // 8)
    if byte_rate != expected_byte_rate or block_align != channels * (bits // 8):
        raise ValueError("WAV byte rate or block alignment does not match the format.")
    if data_size <= 0:
        raise ValueError("WAV audio is empty.")
    return channels, sample_rate, data_size / float(expected_byte_rate)


def _caller_scope(request: Request, user: Any) -> tuple[str, bool]:
    """Return ``(scope, allow_shared_fallbacks)`` for this upload."""
    if user is not None:
        return f"u{user.id}", False
    state = getattr(getattr(request, "app", None), "state", None)
    auth = getattr(state, "auth_config", None) if state is not None else None
    if auth is None:
        # Fail closed if the host has not exposed its auth configuration.
        return "anonymous", False
    if bool(getattr(auth, "multi_user_enabled", False)):
        raise _fail(
            401,
            "auth_required",
            "Sign in is required in multi-user mode.",
        )
    return "local", True


@router.post("/transcribe")
async def transcribe(
    request: Request,
    file: UploadFile = File(...),
    profile_id: str = Form(""),
    user: Any = Depends(require_user),
) -> dict[str, Any]:
    scope, allow_shared = _caller_scope(request, user)

    content_type = (file.content_type or "").split(";", 1)[0].strip().lower()
    if content_type not in _WAV_CONTENT_TYPES:
        raise _fail(400, "invalid_audio", "Only WAV audio (audio/wav) is supported.")

    content = await file.read(cfg.MAX_BYTES + 1)
    if len(content) > cfg.MAX_BYTES:
        raise _fail(
            413, "too_large", "Recording exceeds the 8 MiB upload limit."
        )

    try:
        _, sample_rate, duration = _parse_wav(content)
    except ValueError as exc:
        raise _fail(400, "invalid_audio", str(exc)) from exc

    settings = cfg.load_settings(scope)
    max_seconds = int(settings.get("max_seconds") or cfg.MAX_DURATION_SECONDS)
    if duration > max_seconds + 2.0:
        raise _fail(
            400,
            "too_long",
            f"Recording is {duration:.1f}s, above the current {max_seconds}s limit.",
        )

    wanted = (profile_id or "").strip().lower() or settings["active_profile"]
    profile = next((p for p in settings["profiles"] if p["id"] == wanted), None)
    if profile is None:
        raise _fail(400, "profile_not_found", "Profile not found.")

    errors = cfg.validate_profile(profile, allow_private=allow_shared)
    if errors:
        raise _fail(400, "profile_invalid", "; ".join(errors))

    key, _source, _detail = cfg.resolve_key(
        profile, scope, allow_shared=allow_shared
    )
    try:
        transcript = await providers.transcribe_audio(
            profile,
            key,
            content,
            filename=file.filename or "speech.wav",
        )
    except providers.AsrError as exc:
        raise _fail(
            exc.status_code,
            exc.code,
            exc.message,
            retry=exc.retry,
            upstream_status=exc.upstream_status,
        ) from exc

    return {
        "text": transcript.text,
        "profile_id": transcript.provider_id,
        "provider": {
            "id": transcript.provider_id,
            "name": transcript.provider_name,
            "kind": transcript.kind,
        },
        "model": transcript.model,
        "audio_seconds": round(duration, 2),
        "sample_rate": sample_rate,
        "elapsed_ms": transcript.elapsed_ms,
        "upstream_status": transcript.upstream_status,
    }
