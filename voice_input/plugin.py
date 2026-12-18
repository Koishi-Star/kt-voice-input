"""Compatibility shim for older imports.

Runtime code now lives in ``config.py`` (profiles, settings, secrets),
``providers.py`` (ASR adapters), ``owner.py`` (package owner RPC) and
``api.py`` (raw WAV upload route).
"""

from .config import (  # noqa: F401
    DEFAULT_SETTINGS,
    MAX_BYTES,
    MAX_DURATION_SECONDS,
    MIN_DURATION_SECONDS,
    load_settings,
    normalize_settings,
    public_state,
    save_settings,
    settings_path,
)
