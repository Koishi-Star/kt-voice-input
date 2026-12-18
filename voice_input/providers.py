"""ASR adapter layer: DeepSeek, OpenAI-compatible and configurable custom HTTP.

The browser always records one canonical format (16 kHz mono 16-bit WAV) and
posts it to the package backend. Each profile selects one adapter that shapes
the upstream request, parses the transcript and normalizes errors into codes
the UI can localize.
"""

from __future__ import annotations

import base64
import struct
import time
from dataclasses import dataclass
from typing import Any

import httpx

RETRY_HEADER = "X-Voice-Retry"


@dataclass
class Transcript:
    text: str
    provider_id: str
    provider_name: str
    kind: str
    model: str
    upstream_status: int
    elapsed_ms: int


class AsrError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        status_code: int = 502,
        retry: bool = False,
        upstream_status: int | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code
        self.retry = retry
        self.upstream_status = upstream_status


def resolve_endpoint(profile: dict[str, Any]) -> str:
    """Return the concrete endpoint URL for a profile."""
    kind = profile.get("kind", "deepseek")
    base = str(profile.get("base_url") or "").strip().rstrip("/")
    if kind == "deepseek":
        if not base:
            base = "https://api.deepseek.com/v1"
        if base.endswith("/tools/asr"):
            return base
        if base.endswith("/v1"):
            return base + "/tools/asr"
        return base + "/v1/tools/asr"
    if kind == "openai":
        if not base:
            base = "https://api.openai.com/v1"
        if base.endswith("/audio/transcriptions"):
            return base
        return base + "/audio/transcriptions"
    return base


def _check_key(profile: dict[str, Any], key: str) -> None:
    if profile.get("api_key_required", True) and not (key or "").strip():
        raise AsrError(
            "no_key",
            "No API key is configured for this profile",
            status_code=400,
            retry=False,
        )


def _auth_headers_and_params(
    profile: dict[str, Any],
    key: str,
    custom: dict[str, Any] | None = None,
) -> tuple[dict[str, str], dict[str, str]]:
    headers: dict[str, str] = {}
    params: dict[str, str] = {}
    if not key:
        return headers, params
    if custom is None:
        headers["Authorization"] = f"Bearer {key}"
        return headers, params
    auth_type = custom.get("auth_type", "bearer")
    prefix = custom.get("auth_prefix", "Bearer " if auth_type == "bearer" else "")
    value = f"{prefix}{key}"
    if auth_type == "bearer":
        headers["Authorization"] = f"Bearer {key}"
    elif auth_type == "header":
        name = custom.get("auth_name") or "Authorization"
        headers[name] = value
    elif auth_type == "query":
        name = custom.get("auth_name") or "api_key"
        params[name] = value
    return headers, params


def _short(value: Any, limit: int = 240) -> str:
    text = " ".join(str(value or "").split())
    return text[:limit]


def _upstream_error_message(response: httpx.Response, key: str) -> str:
    message = ""
    try:
        data = response.json()
    except ValueError:
        data = None
    if isinstance(data, dict):
        error = data.get("error")
        if isinstance(error, dict):
            message = _short(error.get("message") or error.get("code") or error)
        elif isinstance(error, str):
            message = _short(error)
        if not message:
            message = _short(data.get("message") or data.get("detail") or "")
    if not message:
        message = _short(response.text)
    if key and key in message:
        message = message.replace(key, "[redacted]")
    return message


def _raise_for_upstream(
    response: httpx.Response, profile: dict[str, Any], key: str
) -> None:
    status = response.status_code
    if 200 <= status < 300:
        return
    message = _upstream_error_message(response, key)
    provider = profile.get("name") or profile.get("id") or "ASR"
    detail = f"{provider}: HTTP {status}" + (f" — {message}" if message else "")
    if status in (401, 403):
        raise AsrError(
            "invalid_key",
            f"{provider}: HTTP {status}",
            status_code=502,
            retry=False,
            upstream_status=status,
        )
    if status == 413:
        raise AsrError(
            "too_large", detail, status_code=413, retry=False, upstream_status=status
        )
    if status == 429:
        raise AsrError(
            "rate_limit", detail, status_code=429, retry=True, upstream_status=status
        )
    if 400 <= status < 500:
        raise AsrError(
            "bad_request", detail, status_code=400, retry=False, upstream_status=status
        )
    raise AsrError(
        "upstream", detail, status_code=502, retry=True, upstream_status=status
    )


def _extract_path(data: Any, path: str) -> Any:
    current = data
    for part in str(path or "").split("."):
        if not part:
            continue
        if isinstance(current, list):
            if not part.isdigit():
                return None
            index = int(part)
            if index < 0 or index >= len(current):
                return None
            current = current[index]
        elif isinstance(current, dict):
            if part not in current:
                return None
            current = current[part]
        else:
            return None
    return current


def _build_request(
    profile: dict[str, Any], key: str, wav_bytes: bytes, filename: str
) -> tuple[str, str, dict[str, Any]]:
    kind = profile.get("kind", "deepseek")
    url = resolve_endpoint(profile)
    language = str(profile.get("language") or "").strip()
    model = str(profile.get("model") or "").strip()
    custom = profile.get("custom") if isinstance(profile.get("custom"), dict) else None

    if kind == "deepseek":
        headers, params = _auth_headers_and_params(profile, key)
        request: dict[str, Any] = {
            "headers": headers,
            "params": params,
            "files": {"file": (filename, wav_bytes, "audio/wav")},
        }
        return "POST", url, request

    if kind == "openai":
        headers, params = _auth_headers_and_params(profile, key)
        data: dict[str, str] = {}
        if model:
            data["model"] = model
        if language and language.lower() != "auto":
            data["language"] = language
        request = {
            "headers": headers,
            "params": params,
            "data": data,
            "files": {"file": (filename, wav_bytes, "audio/wav")},
        }
        return "POST", url, request

    # custom declarative adapter
    cfg = custom or {}
    headers, params = _auth_headers_and_params(profile, key, cfg)
    fields: dict[str, str] = {
        str(k): str(v) for k, v in (cfg.get("extra_fields") or {}).items()
    }
    model_field = str(cfg.get("model_field") or "").strip()
    if model_field and model:
        fields[model_field] = model
    language_field = str(cfg.get("language_field") or "").strip()
    if language_field and language and language.lower() != "auto":
        fields[language_field] = language
    file_field = str(cfg.get("file_field") or "file")
    if cfg.get("body_type", "multipart") == "json":
        payload: dict[str, Any] = dict(fields)
        payload[file_field] = base64.b64encode(wav_bytes).decode("ascii")
        headers = {**headers, "Content-Type": "application/json"}
        request = {"headers": headers, "params": params, "json": payload}
    else:
        request = {
            "headers": headers,
            "params": params,
            "data": fields,
            "files": {file_field: (filename, wav_bytes, "audio/wav")},
        }
    return "POST", url, request


async def _transcribe(
    client: httpx.AsyncClient,
    profile: dict[str, Any],
    key: str,
    wav_bytes: bytes,
    filename: str,
) -> Transcript:
    started = time.perf_counter()
    _check_key(profile, key)
    method, url, request = _build_request(profile, key, wav_bytes, filename)
    if not url:
        raise AsrError("bad_request", "Profile has no endpoint URL", status_code=400)
    try:
        response = await client.request(method, url, **request)
    except httpx.TimeoutException as exc:
        raise AsrError(
            "timeout",
            f"Upstream request timed out: {_short(exc)}",
            status_code=504,
            retry=True,
        ) from exc
    except (httpx.InvalidURL, ValueError) as exc:
        raise AsrError(
            "bad_request",
            "Upstream URL is invalid",
            status_code=400,
            retry=False,
        ) from exc
    except httpx.HTTPError as exc:
        raise AsrError(
            "unreachable",
            f"Could not reach upstream: {_short(exc)}",
            status_code=502,
            retry=True,
        ) from exc

    _raise_for_upstream(response, profile, key)
    kind = profile.get("kind", "deepseek")
    custom = profile.get("custom") if isinstance(profile.get("custom"), dict) else {}
    try:
        data = response.json()
    except ValueError as exc:
        raise AsrError(
            "bad_response",
            "Upstream returned a non-JSON response",
            status_code=502,
            retry=True,
            upstream_status=response.status_code,
        ) from exc

    if kind == "custom":
        path = str(custom.get("response_text_path") or "text")
        value = _extract_path(data, path)
    else:
        value = (
            data.get("text")
            if isinstance(data, dict)
            else (data if isinstance(data, str) else None)
        )
    if not isinstance(value, str):
        raise AsrError(
            "bad_response",
            "Upstream response did not contain a text transcript",
            status_code=502,
            retry=True,
            upstream_status=response.status_code,
        )
    elapsed_ms = round((time.perf_counter() - started) * 1000)
    return Transcript(
        text=value.strip(),
        provider_id=str(profile.get("id") or ""),
        provider_name=str(profile.get("name") or profile.get("id") or "ASR"),
        kind=kind,
        model=str(profile.get("model") or ""),
        upstream_status=response.status_code,
        elapsed_ms=elapsed_ms,
    )


async def transcribe_audio(
    profile: dict[str, Any],
    key: str,
    wav_bytes: bytes,
    *,
    filename: str = "speech.wav",
    client: httpx.AsyncClient | None = None,
) -> Transcript:
    """Transcribe WAV bytes with the adapter selected by the profile."""
    timeout_s = float(profile.get("timeout_s") or 60)
    timeout = httpx.Timeout(timeout_s, connect=min(10.0, timeout_s))
    if client is not None:
        return await _transcribe(client, profile, key, wav_bytes, filename)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as owned:
        return await _transcribe(owned, profile, key, wav_bytes, filename)


def silence_wav(seconds: float = 0.4, sample_rate: int = 16000) -> bytes:
    """Generate a small valid 16-bit mono PCM WAV of silence for tests."""
    frames = max(1, int(seconds * sample_rate))
    data = b"\x00\x00" * frames
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(data),
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        len(data),
    )
    return header + data


async def test_profile(
    profile: dict[str, Any],
    key: str,
    *,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """Run one real transcription of synthetic silence; never raises AsrError."""
    started = time.perf_counter()
    try:
        transcript = await transcribe_audio(
            profile,
            key,
            silence_wav(),
            filename="voice-input-test.wav",
            client=client,
        )
    except AsrError as exc:
        return {
            "ok": False,
            "code": exc.code,
            "message": exc.message,
            "retry": exc.retry,
            "upstream_status": exc.upstream_status,
            "latency_ms": round((time.perf_counter() - started) * 1000),
        }
    except Exception as exc:  # never leak internals/keys from an unexpected failure
        return {
            "ok": False,
            "code": "bad_request",
            "message": f"Could not build or send the upstream request ({type(exc).__name__})",
            "retry": False,
            "upstream_status": None,
            "latency_ms": round((time.perf_counter() - started) * 1000),
        }
    return {
        "ok": True,
        "code": "ok",
        "message": "",
        "retry": False,
        "upstream_status": transcript.upstream_status,
        "latency_ms": transcript.elapsed_ms,
    }
