"""Package owner: per-user profile/key management and connection tests.

Package owners are host-wide, so every method accepts the host's UICallContext
and resolves a per-user scope (``local`` on a single-user host, ``u<id>`` under
multi-user mode). Secrets stay on disk and are never returned to the UI.
"""

from __future__ import annotations

from typing import Any

from kohakuterrarium.modules.ui_owner import (
    OwnerArgumentError,
    OwnerForbiddenError,
    UIOwnerMixin,
)

from . import config as cfg
from . import providers


def _context_scope(context: Any) -> str:
    if context is not None and getattr(context, "multi_user", False):
        uid = getattr(context, "user_id", None)
        if uid is None:
            # Avoid a shared anonymous scope: profiles/keys must belong to an
            # authenticated user when the host runs in multi-user mode.
            raise OwnerForbiddenError(
                "Sign in is required to use voice input in multi-user mode."
            )
        return f"u{uid}"
    return "local"


def _is_multi(context: Any) -> bool:
    return bool(context is not None and getattr(context, "multi_user", False))


def _allow_shared(context: Any) -> bool:
    return not _is_multi(context)


def _allow_private(context: Any) -> bool:
    return not _is_multi(context)


def _arg_id(args: dict[str, Any], key: str = "id") -> str:
    value = str(args.get(key) or "").strip().lower()
    if not value:
        raise OwnerArgumentError(f"{key} is required")
    return value


class VoiceInputOwner(UIOwnerMixin):
    """Package owner behind ``useOwner()`` in the UI."""

    def _state(self, scope: str, allow_shared: bool) -> dict[str, Any]:
        return cfg.public_state(scope, allow_shared=allow_shared)

    def _push_state(
        self, scope: str, allow_shared: bool, context: Any
    ) -> dict[str, Any]:
        state = self._state(scope, allow_shared)
        if context is not None and getattr(context, "multi_user", False):
            uid = getattr(context, "user_id", None)
            if uid is not None:
                self.ui_emit("state", state, user_id=uid)
        else:
            self.ui_emit("state", state)
        return state

    def _find_profile(self, scope: str, profile_id: str) -> dict[str, Any]:
        settings = cfg.load_settings(scope)
        profile = next(
            (p for p in settings["profiles"] if p["id"] == profile_id), None
        )
        if profile is None:
            raise OwnerArgumentError("profile not found")
        return profile

    def ui_state(self, context: Any = None) -> dict[str, Any]:
        scope = _context_scope(context)
        return self._state(scope, _allow_shared(context))

    async def ui_call(
        self, action: str, args: Any = None, context: Any = None
    ) -> Any:
        scope = _context_scope(context)
        allow_shared = _allow_shared(context)
        data = args if isinstance(args, dict) else {}

        if action == "save_settings":
            cfg.update_global_settings(scope, data)
            self._push_state(scope, allow_shared, context)
            return {"ok": True}

        if action == "save_profile":
            raw_profile = data.get("profile")
            if not isinstance(raw_profile, dict):
                raise OwnerArgumentError("profile is required")
            make_active = data.get("make_active")
            _, saved = cfg.save_profile(
                scope,
                raw_profile,
                make_active=make_active if isinstance(make_active, bool) else None,
                allow_private=_allow_private(context),
            )
            self._push_state(scope, allow_shared, context)
            return {"ok": True, "id": saved["id"]}

        if action == "delete_profile":
            cfg.delete_profile(scope, _arg_id(data))
            self._push_state(scope, allow_shared, context)
            return {"ok": True}

        if action == "set_active_profile":
            cfg.set_active_profile(scope, _arg_id(data))
            self._push_state(scope, allow_shared, context)
            return {"ok": True}

        if action == "set_key":
            profile_id = _arg_id(data)
            self._find_profile(scope, profile_id)
            key = str(data.get("key") or "").strip()
            if not key:
                raise OwnerArgumentError("API key must not be empty")
            if len(key) > 20000 or any(ch in key for ch in "\r\n\x00"):
                raise OwnerArgumentError("API key is not valid")
            cfg.set_secret(scope, profile_id, key)
            self._push_state(scope, allow_shared, context)
            return {"ok": True}

        if action == "clear_key":
            profile_id = _arg_id(data)
            self._find_profile(scope, profile_id)
            cfg.clear_secret(scope, profile_id)
            self._push_state(scope, allow_shared, context)
            return {"ok": True}

        if action == "test_profile":
            profile_id = _arg_id(data)
            profile = self._find_profile(scope, profile_id)
            allow_private = _allow_private(context)
            errors = cfg.validate_profile(profile, allow_private=allow_private)
            if errors:
                return {
                    "ok": False,
                    "code": "profile_invalid",
                    "message": "; ".join(errors),
                    "retry": False,
                    "profile_id": profile_id,
                    "key_source": "none",
                }
            key, source, _ = cfg.resolve_key(
                profile, scope, allow_shared=allow_shared
            )
            result = await providers.test_profile(profile, key)
            result["profile_id"] = profile_id
            result["key_source"] = source
            return result

        raise OwnerArgumentError(f"unknown action: {action}")
