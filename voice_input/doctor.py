"""Health check / onboarding CLI for voice_input.

Exit codes:
  0  ready to record (active service is configured)
  2  needs configuration (missing API key or an invalid service profile)
  1  error (unreadable configuration, failed connection test, etc.)

Run it from the installed package with the app's Python (see README):

    python -m voice_input.doctor --json
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import Any

if __package__ in (None, ""):  # direct script execution
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from voice_input import config as cfg
else:
    from . import config as cfg

EXIT_READY = 0
EXIT_ERROR = 1
EXIT_NEEDS_CONFIG = 2


def _json_object_problem(path: Path, label: str) -> str | None:
    if not path.exists():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except OSError as exc:
        return f"{label}: cannot read {path} ({exc})"
    except ValueError as exc:
        return f"{label}: invalid JSON in {path} ({exc})"
    if not isinstance(value, dict):
        return f"{label}: {path} must contain a JSON object"
    return None


def _scope_for(args: argparse.Namespace) -> tuple[str, bool]:
    if args.user_id is not None:
        return f"u{int(args.user_id)}", False
    return "local", True


def run_doctor(args: argparse.Namespace) -> dict[str, Any]:
    scope, allow_shared = _scope_for(args)
    settings_file = cfg.settings_path(scope)
    secrets_file = cfg.secrets_path(scope)
    report: dict[str, Any] = {
        "version": "0.3.0",
        "scope": scope,
        "status": "error",
        "ready": False,
        "active_profile": "",
        "profiles": [],
        "issues": [],
        "test": None,
        "config": {"settings": str(settings_file), "secrets": str(secrets_file)},
    }

    for problem in (
        _json_object_problem(settings_file, "settings"),
        _json_object_problem(secrets_file, "secrets"),
    ):
        if problem:
            report["issues"].append(problem)

    if report["issues"]:
        return report

    state = cfg.public_state(scope, allow_shared=allow_shared, migrate=False)
    report["active_profile"] = state.get("active_profile", "")
    report["profiles"] = [
        {
            "id": p["id"],
            "name": p["name"],
            "kind": p["kind"],
            "base_url": p["base_url"],
            "model": p.get("model", ""),
            "api_key_required": p["api_key_required"],
            "key_present": p["key_present"],
            "key_source": p["key_source"],
            "key_source_detail": p["key_source_detail"],
            "ready": p["ready"],
        }
        for p in state.get("profiles", [])
    ]

    raw_profiles = {
        p["id"]: p for p in cfg.load_settings(scope, migrate=False)["profiles"]
    }
    allow_private = scope == "local"
    invalid: dict[str, list[str]] = {}
    for item in report["profiles"]:
        raw = raw_profiles.get(item["id"], {})
        errors = cfg.validate_profile(raw, allow_private=allow_private)
        if errors:
            invalid[item["id"]] = errors

    active = next(
        (p for p in report["profiles"] if p["id"] == report["active_profile"]),
        None,
    )
    if active is None:
        report["issues"].append("no active service profile")
        return report
    if active["id"] in invalid:
        report["issues"].extend(
            f"active service: {message}" for message in invalid[active["id"]]
        )
        report["status"] = "needs_config"
        return report
    for item in report["profiles"]:
        if item["id"] in invalid:
            report["issues"].extend(
                f"service {item['id']}: {message}" for message in invalid[item["id"]]
            )
    # Non-active invalid profiles are a configuration error worth fixing too.
    if invalid:
        report["status"] = "needs_config"
        return report

    tested = active
    if args.profile_id:
        wanted = args.profile_id.strip().lower()
        tested = next(
            (p for p in report["profiles"] if p["id"] == wanted), None
        )
        if tested is None:
            report["issues"].append(f"profile not found: {args.profile_id}")
            return report

    if not tested["ready"]:
        report["issues"].append(
            "API key missing for active service"
            if tested["id"] == report["active_profile"]
            else "API key missing for selected service"
        )
        report["status"] = "needs_config"
        return report

    if args.test:
        try:
            from . import providers  # type: ignore
        except Exception:
            try:
                from voice_input import providers  # type: ignore
            except Exception as exc:  # pragma: no cover - missing optional dep
                report["issues"].append(
                    f"connection test unavailable: {exc}"
                )
                return report
        raw = raw_profiles[tested["id"]]
        key, source, _ = cfg.resolve_key(
            raw, scope, allow_shared=allow_shared
        )
        result = asyncio.run(providers.test_profile(raw, key))
        report["test"] = {**result, "profile_id": tested["id"], "key_source": source}
        if result.get("ok"):
            report["status"] = "ready"
            report["ready"] = True
            return report
        if result.get("code") == "no_key":
            report["status"] = "needs_config"
            return report
        report["issues"].append(
            f"connection test failed: {result.get('code') or 'error'}"
        )
        return report

    report["status"] = "ready" if tested["ready"] else "needs_config"
    report["ready"] = bool(tested["ready"])
    return report


def _human(report: dict[str, Any]) -> str:
    lines = [
        f"voice_input {report['version']} [{report['scope']}] {report['status'].upper()}",
        f"Active service: {report['active_profile'] or '(none)'}",
    ]
    for item in report.get("profiles", []):
        key = "configured" if item["key_present"] else "missing"
        if item["ready"] and not item["key_present"]:
            key = "not required"
        marker = "*" if item["id"] == report["active_profile"] else "-"
        lines.append(
            f" {marker} {item['id']} ({item['kind']}) — {item['base_url'] or '(no URL)'} — key: {key} [{item['key_source']}]"
        )
    for issue in report.get("issues", []):
        lines.append(f"! {issue}")
    test = report.get("test")
    if test:
        lines.append(
            f"Connection test: {'OK' if test.get('ok') else 'FAILED'}"
            + (f" ({test.get('code')})" if test.get("code") else "")
        )
    if report["status"] == "needs_config":
        lines.append(
            "Next: open Settings → Voice input (语音输入), add or select a service, enter its API key and run Test connection."
        )
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="voice_input.doctor",
        description="Check whether the voice_input plugin has a usable ASR service and key.",
    )
    parser.add_argument(
        "--json", action="store_true", help="print a machine-readable JSON report"
    )
    parser.add_argument(
        "--test",
        action="store_true",
        help="also run a real transcription of synthetic silence against the service",
    )
    parser.add_argument(
        "--profile-id", default="", help="test/inspect a specific profile instead of the active one"
    )
    parser.add_argument(
        "--user-id",
        type=int,
        default=None,
        help="inspect a multi-user scope u<id> instead of the single-user local scope",
    )
    args = parser.parse_args(argv)
    try:
        report = run_doctor(args)
    except Exception as exc:  # noqa: BLE001 - CLI top-level guard
        report = {
            "version": "0.3.0",
            "scope": _scope_for(args)[0],
            "status": "error",
            "ready": False,
            "active_profile": "",
            "profiles": [],
            "issues": [f"{type(exc).__name__}: {exc}"],
            "test": None,
        }
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(_human(report))
    if report["status"] == "ready":
        return EXIT_READY
    if report["status"] == "needs_config":
        return EXIT_NEEDS_CONFIG
    return EXIT_ERROR


if __name__ == "__main__":
    raise SystemExit(main())
