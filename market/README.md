# Voice Input

**English** | [简体中文](https://github.com/Koishi-Star/kt-voice-input/blob/main/README.zh-CN.md)

A speech-to-text plugin for KohakuTerrarium: adds a microphone button to the chat composer toolbar, sends recordings to a DeepSeek, OpenAI-compatible, or custom HTTP speech recognition service, and inserts the text into the current composer (`ctx.insertText` appends to the end).

Requires **KohakuTerrarium 2.2.6 or a compatible higher version** (`framework: ">=2.2.6,<3.0.0"`, UI SDK ≥ 1.2).

## Installation

```bash
kt install https://github.com/Koishi-Star/kt-voice-input.git
```

After installation open **Settings → Voice input** to configure a service. In multi-user mode UI extensions are disabled by default; an administrator must enable the package in **Settings → Extensions** first, and each user's profiles and keys are isolated.

## Features

- **Multiple service profiles**: add, edit, delete, and switch between several ASR services; click "Test connection" after saving.
  - DeepSeek: `/tools/asr`, Bearer + multipart WAV.
  - OpenAI-compatible: `/audio/transcriptions`, for OpenAI Whisper, Groq, SiliconFlow, self-hosted faster-whisper / whisper-server, and others.
  - Custom HTTP: configurable auth type (bearer/header/query/none), multipart or JSON (base64), file/model/language field names, extra fields, and a response text dot-path.
- **Local services**: e.g. `http://127.0.0.1:8000/v1`; uncheck "API key required" for services without auth, and no auth information will be sent.
- **Per-user API key storage**: keys stay in a separate backend file; the frontend only sees whether a key is configured, its last four characters, and its source; plaintext is never returned.
- **Connection test**: sends a synthetic silent WAV as a real request and shows auth, network, rate-limit, or response errors directly.
- **Non-DeepSeek compatibility**: unified WAV validation, timeouts, retry hints (`X-Voice-Retry`), and redacted error messages.

## Usage

- Click the microphone icon in the composer toolbar, or press `Ctrl+Alt+V` to start/stop recording.
- Stopping uploads the recording for transcription automatically; ~1.2 s of silence stops it by default; maximum 120 s and 8 MiB per recording.
- Recognized text is never sent automatically; the official `ctx.insertText` path appends to the draft, and "Undo insert" restores it with `ctx.setDraft`.
- The overlay only shows while the `voice-hud` overlay contribution is enabled; if you cannot see it, enable "Voice input" in **Settings → Overlays**.
- Language, maximum recording length, auto-stop, silence threshold, and trailing space can be adjusted in **Settings → Voice input**.

## Optional post-install check

From the install directory:

```bash
python -m voice_input.doctor --json
```

Exit codes: `0` ready, `2` needs configuration (usually a missing API key or disallowed address), `1` error. The check never prints plaintext API keys; `--test` sends a real test request.

## Keys and security

- Key resolution order: the key saved for the active service → configured environment variables → (only in single-user mode while the service address is still an official HTTPS host) the host key store.
- Multi-user mode never uses environment variables or the host key store as fallback; service addresses must be public HTTPS, localhost/private addresses are rejected, and anonymous upload/profile calls are rejected (sign-in required).
- Single-user mode allows loopback/LAN addresses so local whisper services work.
- Base URL must not include a username/password, whitespace, or an invalid port.
- License: MIT (full text at [LICENSE](https://github.com/Koishi-Star/kt-voice-input/blob/v0.3.0/LICENSE)).
