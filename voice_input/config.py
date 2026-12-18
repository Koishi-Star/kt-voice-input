"""Configuration, profiles and per-user secret storage for voice input.

Secrets never leave the backend: the owner RPC and raw API return public
snapshots (masked hints only), while adapter calls resolve keys server-side.

Storage layout inside ``config_dir()``:

- single-user scope ``local``:
  ``voice_input_settings.json`` (settings + profiles, schema v2)
  ``voice_input_secrets.json`` (profile id -> API key, mode 0600)
- multi-user scopes ``u<user_id>`` / ``anonymous``:
  ``voice_input/users/<scope>/settings.json`` and ``secrets.json``

Existing 0.2.x settings files are migrated in place (global recording
settings are preserved and the DeepSeek profile becomes the active profile).
"""

from __future__ import annotations

import ipaddress
import json
import os
import re
import socket
import tempfile
import threading
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

try:
    from kohakuterrarium.utils.config_dir import config_dir as _host_config_dir
except Exception:  # standalone CLI (doctor) without the host package
    _host_config_dir = None


def _config_dir():
    if _host_config_dir is not None:
        return Path(_host_config_dir())
    override = os.environ.get("KT_CONFIG_DIR")
    return Path(override).expanduser() if override else Path.home() / ".kohakuterrarium"

SCHEMA_VERSION = 2
MAX_BYTES = 8 * 1024 * 1024
MAX_DURATION_SECONDS = 120
MIN_DURATION_SECONDS = 5
MIN_SILENCE_MS = 400
MAX_SILENCE_MS = 5000
MAX_PROFILES = 12

PROFILE_KINDS = ("deepseek", "openai", "custom")
PROFILE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
AUTH_TYPES = ("bearer", "header", "query", "none")
BODY_TYPES = ("multipart", "json")
SOURCE_LABELS = ("profile", "env", "host", "none")

DEFAULT_SETTINGS: dict[str, Any] = {
    "max_seconds": MAX_DURATION_SECONDS,
    "auto_stop": True,
    "silence_ms": 1200,
    "trailing_space": False,
}

_PROFILE_DEFAULTS: dict[str, dict[str, Any]] = {
    "deepseek": {
        "name": "DeepSeek",
        "kind": "deepseek",
        "base_url": "https://api.deepseek.com/v1",
        "model": "",
        "language": "auto",
        "timeout_s": 60,
        "api_key_required": True,
        "api_key_env": ["DEEPSEEK_API_KEY"],
    },
    "openai": {
        "name": "OpenAI 兼容",
        "kind": "openai",
        "base_url": "https://api.openai.com/v1",
        "model": "whisper-1",
        "language": "auto",
        "timeout_s": 60,
        "api_key_required": True,
        "api_key_env": ["OPENAI_API_KEY"],
    },
    "custom": {
        "name": "自定义 ASR",
        "kind": "custom",
        "base_url": "",
        "model": "",
        "language": "auto",
        "timeout_s": 60,
        "api_key_required": True,
        "api_key_env": [],
    },
}

_DEFAULT_CUSTOM: dict[str, Any] = {
    "auth_type": "bearer",
    "auth_name": "",
    "auth_prefix": "Bearer ",
    "body_type": "multipart",
    "file_field": "file",
    "model_field": "model",
    "language_field": "",
    "extra_fields": {},
    "response_text_path": "text",
}

_SETTINGS_LOCK = threading.RLock()


# ---------------------------------------------------------------------------
# storage helpers


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        return None


def _write_json(path: Path, data: Any, *, private: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if private:
        try:
            os.chmod(path.parent, 0o700)
        except OSError:
            pass
    fd, tmp = tempfile.mkstemp(
        dir=str(path.parent), prefix=".voice_input_", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chmod(tmp, 0o600 if private else 0o644)
        except OSError:
            pass
        os.replace(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def _scope_dir(scope: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_-]+", "_", scope)[:48] or "anonymous"
    return _config_dir() / "voice_input" / "users" / safe


def _paths(scope: str) -> tuple[Path, Path]:
    if scope == "local":
        base = _config_dir()
        return base / "voice_input_settings.json", base / "voice_input_secrets.json"
    base = _scope_dir(scope)
    return base / "settings.json", base / "secrets.json"


def settings_path(scope: str = "local") -> Path:
    return _paths(scope)[0]


def secrets_path(scope: str = "local") -> Path:
    return _paths(scope)[1]


# ---------------------------------------------------------------------------
# normalization


def _text(value: Any, limit: int) -> str:
    if value is None:
        return ""
    return str(value).strip()[:limit]


def _bool(value: Any, default: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        lowered = value.strip().lower()
        if lowered in ("1", "true", "yes", "on"):
            return True
        if lowered in ("0", "false", "no", "off", ""):
            return False
    return default


def _int(value: Any, default: int, lo: int, hi: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, number))


def _env_list(value: Any, default: list[str] | None = None) -> list[str]:
    if value is None:
        value = default or []
    if isinstance(value, str):
        parts: list[Any] = re.split(r"[\s,]+", value)
    elif isinstance(value, (list, tuple)):
        parts = list(value)
    else:
        parts = []
    names: list[str] = []
    for part in parts:
        name = str(part or "").strip()
        if name and ENV_NAME_RE.match(name) and name not in names:
            names.append(name)
        if len(names) >= 4:
            break
    return names


def _normalize_custom(raw: Any) -> dict[str, Any]:
    data = raw if isinstance(raw, dict) else {}
    auth_type = _text(data.get("auth_type"), 16).lower()
    if auth_type not in AUTH_TYPES:
        auth_type = "bearer"
    body_type = _text(data.get("body_type"), 16).lower()
    if body_type not in BODY_TYPES:
        body_type = "multipart"
    extra: dict[str, str] = {}
    raw_extra = data.get("extra_fields")
    if isinstance(raw_extra, dict):
        for key, value in list(raw_extra.items())[:20]:
            clean_key = _text(key, 80)
            if clean_key:
                extra[clean_key] = _text(value, 500)
    raw_prefix = data.get("auth_prefix")
    if raw_prefix is None:
        auth_prefix = "Bearer " if auth_type == "bearer" else ""
    else:
        auth_prefix = str(raw_prefix)[:80]
    return {
        "auth_type": auth_type,
        "auth_name": _text(data.get("auth_name"), 80),
        "auth_prefix": auth_prefix,
        "body_type": body_type,
        "file_field": _text(data.get("file_field"), 80) or "file",
        "model_field": _text(data.get("model_field"), 80) or "model",
        "language_field": _text(data.get("language_field"), 80),
        "extra_fields": extra,
        "response_text_path": _text(data.get("response_text_path"), 120) or "text",
    }


def _slug_id(raw: str, fallback: str) -> str:
    value = re.sub(r"[^a-z0-9_-]+", "-", raw.strip().lower()).strip("-_")
    value = re.sub(r"-{2,}", "-", value)[:32].strip("-_")
    if value and PROFILE_ID_RE.match(value):
        return value
    return fallback


def normalize_profile(raw: Any, *, index: int = 0) -> dict[str, Any]:
    data = raw if isinstance(raw, dict) else {}
    kind = _text(data.get("kind"), 16).lower()
    if kind not in PROFILE_KINDS:
        kind = "deepseek"
    defaults = _PROFILE_DEFAULTS[kind]
    name = _text(data.get("name"), 60) or defaults["name"]
    profile_id = _text(data.get("id"), 32).lower()
    if not PROFILE_ID_RE.match(profile_id):
        profile_id = _slug_id(name, f"profile-{index + 1}")
    profile: dict[str, Any] = {
        "id": profile_id,
        "name": name,
        "kind": kind,
        "base_url": _text(data.get("base_url"), 500) or defaults["base_url"],
        "model": _text(data.get("model"), 120)
        if "model" in data
        else defaults["model"],
        "language": _text(data.get("language"), 16) or "auto",
        "timeout_s": _int(data.get("timeout_s"), defaults["timeout_s"], 5, 180),
        "api_key_required": _bool(
            data.get("api_key_required"), defaults["api_key_required"]
        ),
        "api_key_env": _env_list(data.get("api_key_env"), defaults["api_key_env"]),
    }
    if kind == "custom":
        profile["custom"] = _normalize_custom(data.get("custom"))
    return profile


def _default_profile() -> dict[str, Any]:
    return normalize_profile({"id": "deepseek", **_PROFILE_DEFAULTS["deepseek"]})


def normalize_settings(raw: Any) -> dict[str, Any]:
    data = raw if isinstance(raw, dict) else {}
    profiles: list[dict[str, Any]] = []
    raw_profiles = data.get("profiles")
    if isinstance(raw_profiles, list):
        for index, item in enumerate(raw_profiles[:MAX_PROFILES]):
            profile = normalize_profile(item, index=index)
            used = {p["id"] for p in profiles}
            if profile["id"] in used:
                base = profile["id"][:26]
                suffix = index + 2
                candidate = f"{base}-{suffix}"
                while candidate in used:
                    suffix += 1
                    candidate = f"{base}-{suffix}"
                profile["id"] = candidate
            profiles.append(profile)
    if not profiles:
        profiles = [_default_profile()]

    active = _text(data.get("active_profile"), 32).lower()
    if active not in {p["id"] for p in profiles}:
        active = profiles[0]["id"]

    return {
        "schema_version": SCHEMA_VERSION,
        "max_seconds": _int(
            data.get("max_seconds"), DEFAULT_SETTINGS["max_seconds"],
            MIN_DURATION_SECONDS, MAX_DURATION_SECONDS,
        ),
        "auto_stop": _bool(data.get("auto_stop"), DEFAULT_SETTINGS["auto_stop"]),
        "silence_ms": _int(
            data.get("silence_ms"), DEFAULT_SETTINGS["silence_ms"],
            MIN_SILENCE_MS, MAX_SILENCE_MS,
        ),
        "trailing_space": _bool(
            data.get("trailing_space"), DEFAULT_SETTINGS["trailing_space"]
        ),
        "active_profile": active,
        "profiles": profiles,
    }


_PROXY_FAKE_IP = ipaddress.ip_network("198.18.0.0/15")


def _is_public_ip(ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip in _PROXY_FAKE_IP:
        # Clash/VPN fake-IP mode resolves public hosts into 198.18.0.0/15; the
        # connection is still sent to the proxy, not to a local service.
        return True
    return ip.is_global


def _url_errors(url: str, *, allow_private: bool) -> list[str]:
    errors: list[str] = []
    if not url or any(ch.isspace() or ord(ch) < 32 for ch in url):
        return ["base_url must be an absolute http(s) URL without whitespace"]
    try:
        parts = urlsplit(url)
    except ValueError as exc:
        return [f"base_url is not a valid URL: {exc}"]
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return ["base_url must be an absolute http(s) URL"]
    if parts.username is not None or parts.password is not None:
        errors.append("base_url must not contain credentials")
    port: int | None = None
    try:
        port = parts.port
    except ValueError:
        errors.append("base_url has an invalid port")
    if not allow_private:
        if parts.scheme != "https":
            errors.append("base_url must use https in multi-user mode")
        host = parts.hostname.lower().rstrip(".")
        if host == "localhost" or host.endswith(".localhost"):
            errors.append("base_url must be a public address in multi-user mode")
        else:
            resolved: list[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
            try:
                infos = socket.getaddrinfo(
                    host, port or 443, type=socket.SOCK_STREAM
                )
                for info in infos:
                    addr = str(info[4][0]).split("%", 1)[0]
                    resolved.append(ipaddress.ip_address(addr))
            except (OSError, ValueError):
                errors.append(
                    "base_url host could not be resolved to a public address"
                )
            else:
                if not resolved or any(not _is_public_ip(ip) for ip in resolved):
                    errors.append(
                        "base_url must resolve to a public address in multi-user mode"
                    )
    return errors


def validate_profile(
    profile: dict[str, Any], *, allow_private: bool = True
) -> list[str]:
    errors: list[str] = _url_errors(
        str(profile.get("base_url") or ""), allow_private=allow_private
    )
    if profile.get("kind") == "custom":
        custom = profile.get("custom") if isinstance(profile.get("custom"), dict) else {}
        auth_type = custom.get("auth_type", "bearer")
        if auth_type in ("header", "query") and not custom.get("auth_name"):
            errors.append("custom auth requires auth_name")
        if not custom.get("file_field"):
            errors.append("custom request requires file_field")
        if not custom.get("response_text_path"):
            errors.append("custom request requires response_text_path")
    return errors


# ---------------------------------------------------------------------------
# settings


def load_settings(scope: str = "local", *, migrate: bool = True) -> dict[str, Any]:
    """Load and normalize settings for one user scope, migrating old files."""
    with _SETTINGS_LOCK:
        path, _ = _paths(scope)
        raw = _read_json(path)
        if raw is None and path.exists():
            # Keep a corrupt settings file untouched for diagnosis/repair.
            return normalize_settings({})
        normalized = normalize_settings(raw)
        if migrate and (
            not isinstance(raw, dict) or raw.get("schema_version") != SCHEMA_VERSION
        ):
            _write_json(path, normalized)
        return normalized


def save_settings(scope: str, data: Any) -> dict[str, Any]:
    normalized = normalize_settings(data)
    with _SETTINGS_LOCK:
        path, _ = _paths(scope)
        _write_json(path, normalized)
    return normalized


def save_profile(
    scope: str,
    raw_profile: Any,
    *,
    make_active: bool | None = None,
    allow_private: bool = True,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Create or update a profile; returns ``(settings, profile)``."""
    with _SETTINGS_LOCK:
        settings = load_settings(scope)
        data = raw_profile if isinstance(raw_profile, dict) else {}
        profiles: list[dict[str, Any]] = settings["profiles"]
        ids = [p["id"] for p in profiles]
        raw_id = _text(data.get("id"), 32).lower()
        index = next((i for i, p in enumerate(profiles) if p["id"] == raw_id), -1)
        if index < 0 and raw_id and not PROFILE_ID_RE.match(raw_id):
            index = -2  # signal invalid explicit id
        if index == -2:
            from kohakuterrarium.modules.ui_owner import OwnerArgumentError

            raise OwnerArgumentError(
                "profile id must match [a-z0-9][a-z0-9_-]{0,31}"
            )
        is_new = index < 0
        if is_new and len(profiles) >= MAX_PROFILES:
            from kohakuterrarium.modules.ui_owner import OwnerArgumentError

            raise OwnerArgumentError(f"at most {MAX_PROFILES} profiles are supported")
        profile = normalize_profile({**data, "id": raw_id}, index=len(profiles))
        if is_new:
            base = profile["id"]
            candidate = base
            suffix = 2
            while candidate in ids:
                candidate = f"{base[:26]}-{suffix}"
                suffix += 1
            profile["id"] = candidate
        else:
            existing_id = profiles[index]["id"]
            if profile["id"] != existing_id:
                # Never rename an existing profile through save; keep id stable.
                profile["id"] = existing_id
        errors = validate_profile(profile, allow_private=allow_private)
        if errors:
            from kohakuterrarium.modules.ui_owner import OwnerArgumentError

            raise OwnerArgumentError("; ".join(errors))
        if is_new:
            profiles.append(profile)
        else:
            profiles[index] = profile
        if make_active is True or (is_new and make_active is None):
            settings["active_profile"] = profile["id"]
        elif settings["active_profile"] not in {p["id"] for p in profiles}:
            settings["active_profile"] = profiles[0]["id"]
        _write_json(_paths(scope)[0], settings)
        return settings, profile


def delete_profile(scope: str, profile_id: str) -> dict[str, Any]:
    from kohakuterrarium.modules.ui_owner import OwnerArgumentError

    with _SETTINGS_LOCK:
        settings = load_settings(scope)
        profiles = settings["profiles"]
        target = next((p for p in profiles if p["id"] == profile_id), None)
        if target is None:
            raise OwnerArgumentError("profile not found")
        if len(profiles) <= 1:
            raise OwnerArgumentError("at least one profile is required")
        profiles = [p for p in profiles if p["id"] != profile_id]
        settings["profiles"] = profiles
        if settings["active_profile"] == profile_id:
            settings["active_profile"] = profiles[0]["id"]
        _write_json(_paths(scope)[0], settings)
        secrets = _read_secrets_unlocked(scope)
        if profile_id in secrets:
            secrets.pop(profile_id, None)
            _write_json(_paths(scope)[1], secrets, private=True)
        return settings


def set_active_profile(scope: str, profile_id: str) -> dict[str, Any]:
    from kohakuterrarium.modules.ui_owner import OwnerArgumentError

    with _SETTINGS_LOCK:
        settings = load_settings(scope)
        if profile_id not in {p["id"] for p in settings["profiles"]}:
            raise OwnerArgumentError("profile not found")
        settings["active_profile"] = profile_id
        _write_json(_paths(scope)[0], settings)
        return settings


def update_global_settings(scope: str, patch: Any) -> dict[str, Any]:
    data = patch if isinstance(patch, dict) else {}
    with _SETTINGS_LOCK:
        settings = load_settings(scope)
        merged = {**settings, **{k: v for k, v in data.items() if k in DEFAULT_SETTINGS}}
        normalized = normalize_settings(merged)
        _write_json(_paths(scope)[0], normalized)
        return normalized


# ---------------------------------------------------------------------------
# secrets


def _read_secrets_unlocked(scope: str) -> dict[str, str]:
    raw = _read_json(_paths(scope)[1])
    if not isinstance(raw, dict):
        return {}
    return {
        str(key): str(value)
        for key, value in raw.items()
        if isinstance(key, str) and isinstance(value, str) and value.strip()
    }


def load_secrets(scope: str) -> dict[str, str]:
    with _SETTINGS_LOCK:
        return _read_secrets_unlocked(scope)


def set_secret(scope: str, profile_id: str, key: str) -> None:
    value = str(key or "").strip()
    if not value:
        raise ValueError("empty secret")
    with _SETTINGS_LOCK:
        secrets = _read_secrets_unlocked(scope)
        secrets[profile_id] = value
        _write_json(_paths(scope)[1], secrets, private=True)


def clear_secret(scope: str, profile_id: str) -> None:
    with _SETTINGS_LOCK:
        secrets = _read_secrets_unlocked(scope)
        if profile_id in secrets:
            secrets.pop(profile_id, None)
            _write_json(_paths(scope)[1], secrets, private=True)


def mask_key(key: str) -> str:
    key = (key or "").strip()
    if not key:
        return ""
    if len(key) <= 4:
        return "••••"
    return "…" + key[-4:]


def _official_host(profile: dict[str, Any]) -> bool:
    """Whether shared env/host keys may be sent to this profile's URL."""
    kind = profile.get("kind", "")
    if kind == "custom":
        return True
    expected = {"deepseek": "api.deepseek.com", "openai": "api.openai.com"}.get(kind)
    if not expected:
        return False
    try:
        parts = urlsplit(str(profile.get("base_url") or ""))
    except ValueError:
        return False
    if parts.scheme != "https":
        return False
    host = (parts.hostname or "").lower()
    return host == expected


def resolve_key(
    profile: dict[str, Any], scope: str, *, allow_shared: bool = True
) -> tuple[str, str, str]:
    """Return ``(key, source_kind, source_detail)`` for one profile.

    Stored per-profile secrets always apply when ``api_key_required`` is true.
    Shared environment/host fallbacks are only consulted in single-user mode,
    only when the profile is marked as requiring a key, and (for built-in
    adapters) only when its base_url still points at the official provider host.
    Profiles with ``api_key_required`` false never receive any auth material.
    """
    if not profile.get("api_key_required", True):
        return "", "none", ""
    secrets = load_secrets(scope)
    stored = (secrets.get(profile["id"]) or "").strip()
    if stored:
        return stored, "profile", ""
    if not allow_shared:
        return "", "none", ""
    if not _official_host(profile):
        return "", "none", ""
    for env_name in profile.get("api_key_env") or []:
        value = (os.environ.get(env_name) or "").strip()
        if value:
            return value, "env", env_name
    provider = {"deepseek": "deepseek", "openai": "openai"}.get(
        profile.get("kind", "")
    )
    if provider:
        try:
            from kohakuterrarium.llm.profiles.api_keys import get_api_key

            key = (get_api_key(provider) or "").strip()
            if key:
                return key, "host", provider
        except Exception:
            pass
    return "", "none", ""


# ---------------------------------------------------------------------------
# public snapshot


def public_state(
    scope: str, *, allow_shared: bool = True, migrate: bool = True
) -> dict[str, Any]:
    """Settings + profiles with masked key status; never includes secrets."""
    settings = load_settings(scope, migrate=migrate)
    profiles: list[dict[str, Any]] = []
    for profile in settings["profiles"]:
        key, source, detail = resolve_key(profile, scope, allow_shared=allow_shared)
        ready = bool(key) or not profile["api_key_required"]
        profiles.append(
            {
                **profile,
                "key_present": bool(key),
                "key_hint": mask_key(key) if key else "",
                "key_source": source,
                "key_source_detail": detail,
                "ready": ready,
            }
        )
    active = next(
        (p for p in profiles if p["id"] == settings["active_profile"]),
        profiles[0],
    )
    return {
        "schema_version": SCHEMA_VERSION,
        "settings": {key: settings[key] for key in DEFAULT_SETTINGS},
        "active_profile": active["id"],
        "profiles": profiles,
        "active": active,
        "ready": bool(active["ready"]),
        "limits": {
            "min_seconds": MIN_DURATION_SECONDS,
            "max_seconds": MAX_DURATION_SECONDS,
            "min_silence_ms": MIN_SILENCE_MS,
            "max_silence_ms": MAX_SILENCE_MS,
            "max_bytes": MAX_BYTES,
        },
    }
