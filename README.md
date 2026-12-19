# Voice Input

**English** | [简体中文](README.zh-CN.md)

A speech-to-text extension for KohakuTerrarium: adds a microphone button to the chat composer toolbar, records audio, sends it to any configured ASR service for transcription, and inserts the text into the current composer (the official `ctx.insertText` appends to the end of the draft).

Since 0.3.0 it supports:

- **Per-user service profiles and API keys**: keys stay in the plugin backend; the browser only sees whether a key is configured and its last four characters.
- **Non-DeepSeek speech recognition APIs**: DeepSeek, OpenAI-compatible (`/audio/transcriptions`, covering OpenAI Whisper, Groq, SiliconFlow, local faster-whisper / whisper-server and other compatible services), and customizable HTTP endpoints.
- **Connection test**: after saving a service profile, send a synthetic silent WAV as a real request and see auth, network, or response errors directly.
- **AI-assisted installation + `doctor` check command**: let an AI install the plugin, run the check, and remind you to enter your key in Settings.

## Installation

Requires KohakuTerrarium 2.2.6 or a compatible higher version (`framework: ">=2.2.6,<3.0.0"`, UI SDK ≥ 1.2).

```bash
kt install https://github.com/Koishi-Star/kt-voice-input.git
# Or for local development/trying it out:
kt install <local-plugin-directory> -e
```

The install location is `~/.kohakuterrarium/packages/kt-voice-input/` (on Windows:
`C:\Users\<you>\.kohakuterrarium\packages\kt-voice-input\`). `kt update kt-voice-input` updates a git-installed copy.
`python_dependencies` only declares `httpx` (shipped with the app; `kt install` checks/installs it against the constraint).

> In multi-user mode UI extensions are disabled by default. An administrator must enable this package in **Settings → Extensions**; each user's profiles and keys are isolated by `context.user_id`.

### Let AI install it for you (recommended flow)

Give the following to an AI assistant (it only needs terminal access):

```text
Please install the KohakuTerrarium Voice Input plugin:
1. Run `kt install https://github.com/Koishi-Star/kt-voice-input.git` (if it is already installed, run `kt update kt-voice-input`).
2. Enter the install directory `~/.kohakuterrarium/packages/kt-voice-input` and run the following with the Python that runs KohakuTerrarium:
   `python -m voice_input.doctor --json`
   (Any Python 3 can run the basic check; do not ask me to paste an API key into the chat, and do not write it to chat history.)
3. If the exit code is 2 (needs_config), remind me to open Settings → Voice input, select/add an ASR service, enter my API key, click "Test connection", then reload/refresh the composer and click the microphone or press Ctrl+Alt+V.
4. If the exit code is 0, tell me I can start using it; if it is 1, explain the issue reported by doctor and help me fix it.
```

The AI should not ask you for a plaintext API key, and should not put the key into shell history or chat. Enter the key in the app's Settings page; it is stored only in the local plugin store.

## Entry points

- **Composer toolbar icon**: at the bottom of the session composer (to the right of the model selector). Hover shows "Voice input"; before the extension styles load it falls back to the host's pulse icon, then switches to a microphone icon. Click to start recording, then click again to stop and transcribe.
- **Status bar "Voice input"**: only appears at the bottom of the "Classic" layout. The default "Compact" layout (including the Windows desktop app) has no status bar; this does not affect the composer icon, shortcut, or settings.
- **Shortcut `Ctrl+Alt+V`**: start/stop recording (a `command` contribution, editable in the shortcuts list).
- **Overlay (`voice-hud`)**: recording, transcribing, result, errors, and the first-run setup prompt; `surface: app`, an in-app floating layer requiring no extra desktop permission. On first click, if the backend and composer are healthy, the host loads the extension module on demand.

## Service types and adapters

Each ASR service (profile) is an independent configuration. In **Settings → Voice input** you can add multiple profiles and switch the active one with "Set active".

| Type | Default endpoint | Request | Compatible services |
| --- | --- | --- | --- |
| `deepseek` | `https://api.deepseek.com/v1` → `/v1/tools/asr` | Bearer + multipart `file` | DeepSeek ASR |
| `openai` | `https://api.openai.com/v1` → `/v1/audio/transcriptions` | Bearer + multipart `file`, `model`, optional `language` | OpenAI Whisper / `gpt-4o-transcribe`, Groq, SiliconFlow, local OpenAI-compatible whisper-server |
| `custom` | Complete endpoint entered by you | Optional auth mode + multipart or JSON (base64) + response dot-path | Other HTTP ASR endpoints |

### OpenAI-compatible examples

- **OpenAI**: Base URL `https://api.openai.com/v1`, model `whisper-1` (or `gpt-4o-transcribe` if available to your account), key is your OpenAI key.
- **Groq**: Base URL `https://api.groq.com/openai/v1`, models such as `whisper-large-v3` / `whisper-large-v3-turbo`.
- **SiliconFlow**: Base URL `https://api.siliconflow.cn/v1`; enter the speech model name from the console (e.g. `FunAudioLLM/SenseVoiceSmall`, subject to the provider's current documentation).
- **Local service**: e.g. `http://127.0.0.1:8000/v1` + `model: whisper-1`; if the service does not check auth, uncheck "API key required". Unchecking means no auth information is sent at all (even if a key was previously saved).

Setting `language` to `auto` omits the language field; setting `zh`, `en`, etc. sends it in the OpenAI-compatible and custom adapters when a language field name is configured (the DeepSeek adapter ignores language/model fields). Base URL may also be the complete endpoint (no duplicate `/audio/transcriptions` or `/v1/tools/asr` is appended).

### Custom HTTP (`custom`)

Use this when a service is neither DeepSeek-format nor OpenAI-compatible. Field meanings:

- **Auth type**: `bearer` (`Authorization: Bearer <key>`), `header` (field name + prefix + key), `query` (URL parameter name + prefix + key), or `none` (send no key). The prefix defaults to `Bearer ` for bearer; switching to header/query clears that default prefix in the UI (usually leave it empty and put the key in the field directly; enter another prefix if needed).
- **Request body type**: `multipart` (upload the file under the file field) or `json` (put the file as a base64 string under the file field).
- **File field / model field / language field**: leave model or language empty to omit them.
- **Extra form fields (JSON)**: fixed key/value pairs merged into the form/JSON body, e.g. `{"response_format":"json"}`.
- **Response text path**: dot-path in the JSON response, e.g. `text`, `result.transcript`, `data.0.words.0`.

## Recording and insertion behavior

- Capture uses AudioWorklet (falling back to ScriptProcessor), resamples to 16 kHz mono on stop, and uploads 16-bit PCM WAV; the upload limit is 8 MiB per recording.
- "Auto-stop on pause" is on by default: ~1.2 s of silence triggers transcription; maximum length is 120 s, at which point recording stops and the recorded part is transcribed. If no speech occurs for more than 15 s, recording stops and no ASR call is made.
- Insertion prefers the official `ctx.insertText(text)` exposed by the host composer context (in host 2.2.6/2.2.7 it appends to the end of the draft and does not read the selection). If no official context is available it falls back to DOM operations on the visible composer, inserting at the saved caret/selection. If no composer is found, the result stays in the overlay where it can be copied or inserted later with "Insert into composer".
- "Undo insert": on the official path it restores the original draft with `ctx.setDraft(original)` (only if the draft was not edited afterward) and restores the original selection when possible; the DOM fallback restores the text and caret.
- A recognized transcript is never sent automatically. `Esc` cancels recording while recording/waiting for permission, and cancels transcription while transcribing.
- Errors are localized (zh/en) with unified codes: `no_key` / `invalid_key` / `rate_limit` / `too_large` / `too_long` / `bad_request` / `timeout` / `unreachable` / `bad_response` / `upstream`, etc. The response header `X-Voice-Retry: 1|0` indicates whether retrying makes sense (the frontend shows "Retry" and keeps the recording accordingly).

## Settings, storage and keys

**Settings → Voice input**:

- Service list: add DeepSeek / OpenAI-compatible / Custom, edit, set active, delete (deleting also clears that service's key; at least one service is kept);
- Service editor: name, type, Base URL, model, language, timeout, whether an API key is required, optional environment variable names, API key (leave empty while saved to keep it unchanged; use "Clear key" to remove it), and custom mapping (auth / body type / field names / extra fields / response path);
- Save and test: saves the service/key first, then sends a real request with a 0.4 s synthetic silent WAV and shows "Test passed (latency)" or the failure reason;
- Recording behavior: maximum duration (5–120 s), auto-stop on pause, pause threshold (400–5000 ms), trailing space after insertion.

**Storage locations** (`KT_CONFIG_DIR` overrides the root directory):

- Single-user: `~/.kohakuterrarium/voice_input_settings.json` (settings and services, schema v2) and `voice_input_secrets.json` (service ID → API key, chmod 0600 where possible);
- Multi-user: `~/.kohakuterrarium/voice_input/users/u<user_id>/settings.json` and `secrets.json`, isolated per user;
- Legacy 0.2.x settings are migrated to schema v2 on first read (DeepSeek becomes the default service) while keeping the old recording behavior.

**Key resolution order** (only when the service has "API key required" checked):

1. The key that this user saved for this service (backend file; plaintext never returns to the frontend; owner RPC only returns `key_present`, last-four `key_hint`, and `key_source`);
2. Environment variable names configured on the service (default: `DEEPSEEK_API_KEY` for DeepSeek, `OPENAI_API_KEY` for OpenAI; multiple names can be comma-separated);
3. Single-user mode falls back to the host key store (`deepseek` / `openai` in Settings → API Keys).

Shared fallback rules: in multi-user mode environment variables and the host key store are **never** used, so the host's key cannot leak to other users. In single-user mode, steps 2/3 for built-in DeepSeek/OpenAI types only apply while the Base URL still points at the official HTTPS host (`https://api.deepseek.com` / `https://api.openai.com`). After changing it to a third-party, http, or self-hosted address, only the key saved for that service is used (the `custom` type allows an explicitly configured environment variable name as a single-user fallback). When "API key required" is unchecked, none of the steps above runs and the request carries no auth header.

Requests are made by the plugin backend; upstream error text has keys hidden/redacted; 401/403 only returns the status code and does not forward the upstream error body (which might echo the key) to the frontend. Base URL must not contain a username/password, and addresses with whitespace or an invalid port are rejected. In multi-user mode the service address must be `https` and resolve to a public address (localhost, private IPs, and private hostnames are rejected); single-user mode allows loopback/LAN addresses so local whisper services work. The old desktop compatibility file path read by earlier versions has been removed.

**Sensitive data**: service profiles and keys never enter `kt.storage` / `kt.preferences` / frontend storage.

## Doctor health check

From the install directory `~/.kohakuterrarium/packages/kt-voice-input`:

```bash
# Basic check (any Python 3; single-user checks do not access the network or write/create config)
python -m voice_input.doctor --json

# Real transcription test with synthetic silence (requires the app Python with httpx)
python -m voice_input.doctor --test --json

# Specific service / multi-user scope
python -m voice_input.doctor --profile-id local-whisper --json
python -m voice_input.doctor --user-id 5 --json

# Or run the script directly
python voice_input/doctor.py --json
```

Exit codes: `0` ready (the active service is configured); `2` needs configuration (usually a missing API key, invalid service URL, or a disallowed address in multi-user mode); `1` error (corrupt config file, failed connection test, etc.). The JSON only contains public status and masked hints, never plaintext API keys. `--user-id` checks against multi-user address rules (may perform one DNS lookup).

If `python` is not on PATH in the Windows desktop app, use the app's bundled Python:
`"%LOCALAPPDATA%\KohakuTerrarium\python\python.exe" -m voice_input.doctor --json`.

## Multi-user notes

- The extension is an `isolation: inline` package UI extension: recording uses the page microphone and ASR calls go through the backend.
- Every package owner method (`voice_input.owner:VoiceInputOwner`) receives the host `UICallContext` and resolves its storage scope by `user_id`. The frontend only calls owner RPC (`ui_state` / `ui_call`); the only raw HTTP route is the multipart upload `POST /api/ext/kt-voice-input/transcribe`.
- In multi-user mode the upload route is authenticated by the host `require_user` and maps the caller to their own storage scope; anonymous or unauthorized calls are rejected (upload 401 `auth_required`, owner RPC 403), avoiding a shared anonymous scope and never reading another user's config. Service addresses must be public HTTPS; this is validated on save/test/upload, reducing the risk of the backend being abused as an internal proxy.
- An administrator must enable the UI extension in Settings → Extensions before users can see the Settings → Voice input page.

## Troubleshooting

- **No microphone icon in the composer**: make sure the extension is enabled/installed. If the extension module is not loaded yet when you click, the host loads it first and then runs the action; styles apply right after. Before styles load, the icon falls back to the host's `i-carbon-activity`.
- **No recording/result overlay after clicking**: check Settings → Overlays and make sure the "Voice input" overlay is not turned off (this extension's status HUD depends on the `voice-hud` overlay); re-enable it and click the microphone or use the shortcut again.
- **"Voice input is not configured" after clicking**: open Settings → Voice input, choose a service, enter a key, and click "Save and test".
- **"The service rejected the API key"**: check that the service type is correct (DeepSeek and OpenAI-compatible have different endpoints/formats), that the key belongs to that service, and that the Base URL is right; "Save and test" shows the failing stage immediately.
- **"This service profile or its address is not allowed"**: check the Base URL (multi-user requires public HTTPS with no username/password, whitespace, or invalid port); the custom type also needs a file field name and response text path.
- **"Could not reach the speech service"**: check the Base URL, proxy/network, and whether the local service allows loopback access. For a local service without auth, uncheck "API key required" (unchecked sends no auth at all).
- **"No speech was recognized"**: microphone input is too quiet, permission was denied, or the device is busy; `Esc` cancels at any time.
- **No sound on the first recording**: allow microphone permission in the browser/system; `[Microphone permission denied]` corresponds to system permission settings.
- **Corrupt config**: `doctor` exits with code 1 and points at the file; a corrupt settings file is never silently overwritten.

## Development notes

- No build tools required: `ui/index.js` directly uses the host import map's `vue`, `@kohakuterrarium/ui-sdk`, and template compiler; dictionaries live in `ui/strings.js` (`zh-CN` / `en`), styles in `ui/style.css` (injected via manifest `styles`).
- `kohaku.yaml`: `ui.sdk: ">=1.2,<2"`, `entry: ui/index.js`, `handler: voice_input.owner:VoiceInputOwner`, `api: voice_input.api:router`; contributions are `action voice-input` (fallback icon `voice-input-icon i-carbon-activity`), `overlay voice-hud`, `status-item voice-status`, `command voice-input-toggle` (`Ctrl+Alt+V`), and `settings settings`.
- `useOwner()` may only be called inside a contribution component wrapped by the host's `ExtensionContribution` (`VoiceHud`, `VoiceSettingsSection`). The overlay controller has no owner context (only `useExtension()`), so this package registers no controller; instead, on action/shortcut it first calls `showOverlay(voice-hud)` to mount `VoiceHud`, then waits for its owner state to be ready. Insert/undo calls the action context's `insertText` / `setDraft` directly (keeping the original context object to preserve method binding).
- Owner methods: `save_settings`, `save_profile`, `delete_profile`, `set_active_profile`, `set_key`, `clear_key`, `test_profile`. Backend modules: `voice_input/config.py` (config/keys/migration), `providers.py` (adapters), `owner.py` (package owner RPC), `api.py` (upload route), `doctor.py` (health-check CLI).
- Self-checks after edits: `node --input-type=module --check < ui/index.js` (syntax), backend `pytest`/built-in scripts (adapter mocks), and a Playwright regression (mocking the official `ctx.insertText`/`useOwner`), then restart the host for a manual check.

## License

MIT (see `LICENSE`).
