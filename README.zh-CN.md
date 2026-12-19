# Voice Input（语音输入）

[English](README.md) | **简体中文**

KohakuTerrarium 的语音输入扩展：在聊天输入框工具栏放一个麦克风按钮，录音后交给任意已配置的
ASR 服务转写，并把文字插入当前输入框（官方 `ctx.insertText` 会追加到草稿末尾）。

0.3.0 起支持：

- **每个用户自己的服务配置**（profile）和 **API Key**：密钥只保存在插件后端，浏览器只看到是否已配置与末四位；
- **非 DeepSeek 的语音识别 API**：DeepSeek、OpenAI 兼容（`/audio/transcriptions`，覆盖 OpenAI Whisper、
  Groq、SiliconFlow、本地 faster-whisper / whisper-server 等兼容服务）以及可映射的自定义 HTTP 接口；
- **连接测试**：保存服务后可发一段合成静音 WAV 做一次真实请求，直接看到鉴权/网络/响应错误；
- **AI 辅助安装 + `doctor` 体检命令**：让 AI 安装完插件、运行体检，再提醒用户到设置里填写 Key。

## 安装

需要 KohakuTerrarium 2.2.6 或更高兼容版本（`framework: ">=2.2.6,<3.0.0"`，UI SDK ≥ 1.2）。

```bash
kt install https://github.com/Koishi-Star/kt-voice-input.git
# 或者在本机开发/试用：
kt install <本机插件目录> -e
```

安装位置是 `~/.kohakuterrarium/packages/kt-voice-input/`（Windows 为
`C:\Users\<你>\.kohakuterrarium\packages\kt-voice-input\`）。`kt update kt-voice-input` 可更新 git 安装的版本。
`python_dependencies` 只声明了 `httpx`（应用自带；`kt install` 会按约束检查/安装）。

> 多用户模式下 UI 扩展默认关闭，需要管理员在 **设置 → 扩展** 中为这个包启用；每个用户的配置与密钥按
> `context.user_id` 隔离。

### 让 AI 帮你安装（推荐流程）

把下面这段交给 AI 助手（它能执行终端命令即可）：

```text
请帮我安装 KohakuTerrarium 的语音输入插件：
1. 执行 `kt install https://github.com/Koishi-Star/kt-voice-input.git`（如果已经安装，执行 `kt update kt-voice-input`）。
2. 进入安装目录 `~/.kohakuterrarium/packages/kt-voice-input`，用运行 KohakuTerrarium 的 Python 执行：
   `python -m voice_input.doctor --json`
   （任何 Python 3 都能运行基础检查；不要让我把 API Key 贴进聊天，也不要写入聊天记录。）
3. 如果退出码是 2（needs_config），提醒我打开：设置 → 语音输入，选择/添加识别服务，自己填写 API Key，
   点“测试连接”，然后重启/刷新输入框后点击麦克风或按 Ctrl+Alt+V。
4. 如果退出码是 0，直接提醒我可以开始使用；如果是 1，把 doctor 报出的问题解释给我并帮我修复。
```

AI 不应该向你索要 API Key 明文，也不要把 Key 写进命令行历史或聊天；Key 由你在应用设置页面输入，
只保存到本机插件存储。

## 入口

- **输入框工具栏图标**：会话输入框底部（模型选择器那一行右侧）。悬停显示“语音输入”；
  扩展样式加载前是宿主的脉冲图标，加载后换成麦克风图标。点击开始录音，再点停止并识别。
- **状态栏“语音输入”**：只在「经典」界面底部出现；默认「简洁」界面（包括 Windows 桌面端）没有状态栏，
  不影响输入框图标、快捷键和设置。
- **快捷键 `Ctrl+Alt+V`**：开始/停止录音（`command` 贡献项，可在快捷键列表中修改）。
- **浮窗（overlay `voice-hud`）**：录音、识别、结果、错误和首次配置向导；`surface: app`，应用内浮层，
  无需额外桌面权限。首次点击时若后端/输入框正常，宿主的扩展模块会随点击按需加载。

## 服务类型与适配

每个识别服务（profile）是一组独立配置；在 **设置 → 语音输入** 中可添加多个并切换“当前/设为当前”。

| 类型 | 默认 Endpoint | 请求 | 适用服务 |
| --- | --- | --- | --- |
| `deepseek` | `https://api.deepseek.com/v1` → `/v1/tools/asr` | Bearer + multipart `file` | DeepSeek ASR |
| `openai` | `https://api.openai.com/v1` → `/v1/audio/transcriptions` | Bearer + multipart `file`、`model`、可选 `language` | OpenAI Whisper / `gpt-4o-transcribe`、Groq、SiliconFlow、本地 OpenAI 兼容 whisper-server |
| `custom` | 你填写的完整 endpoint | 可选鉴权方式 + multipart 或 JSON(base64) + 响应点路径 | 其他 HTTP ASR 接口 |

### OpenAI 兼容示例

- **OpenAI**：Base URL `https://api.openai.com/v1`，模型 `whisper-1`（或你账号可用的 `gpt-4o-transcribe`），
  Key 填 OpenAI key。
- **Groq**：Base URL `https://api.groq.com/openai/v1`，模型如 `whisper-large-v3` / `whisper-large-v3-turbo`。
- **SiliconFlow**：Base URL `https://api.siliconflow.cn/v1`，模型填控制台中的语音模型名（如
  `FunAudioLLM/SenseVoiceSmall`，以服务商当前文档为准）。
- **本地服务**：例如 `http://127.0.0.1:8000/v1` + `model: whisper-1`，如果服务不校验鉴权，取消勾选“需要 API Key”即可。
  取消勾选表示完全不发送任何鉴权信息（即使之前存过 Key 也不会发送）。

`language` 填 `auto` 表示不发送语言字段；填 `zh`、`en` 等时，OpenAI 兼容和自定义适配器会在配置了语言字段时发送它
（DeepSeek 适配器忽略语言/模型字段）。Base URL 都可以直接填完整 endpoint（已包含 `/audio/transcriptions`
或 `/v1/tools/asr` 时不会重复拼接）。

### 自定义 HTTP（custom）

当服务既不是 DeepSeek 格式也不是 OpenAI 兼容时使用，字段含义：

- **鉴权方式**：`bearer`（`Authorization: Bearer <key>`）、`header`（字段名 + 前缀 + Key）、
  `query`（URL 参数名 + 前缀 + Key）、`none`（不发送 Key）。前缀在 Bearer 时默认 `Bearer `，切换为
  header/query 时界面会自动清空该默认前缀（通常留空，直接把 Key 放进字段；需要其它前缀再手填）。
- **请求体类型**：`multipart`（文件字段 multipart 上传）或 `json`（文件字段放入 base64 字符串）。
- **文件字段名 / 模型字段名 / 语言字段名**：模型或语言字段留空则不发送。
- **额外表单字段（JSON）**：合并进表单/JSON 请求体的固定键值对，例如 `{"response_format":"json"}`。
- **响应文本路径**：JSON 响应的点路径，如 `text`、`result.transcript`、`data.0.words.0`。

## 录音与插入行为

- AudioWorklet（不可用时回退 ScriptProcessor）采集，停止后重采样为 16 kHz 单声道，编码为 16-bit PCM WAV 上传；
  单次上限 8 MiB。
- 默认“停顿自动停止”：静音约 1.2 秒自动识别；最长 120 秒，到点停止并识别已录内容。全程无语音超过 15 秒
  自动停止且不调用识别。
- 插入优先调用宿主 composer 提供的官方 `ctx.insertText(text)`（宿主 2.2.6/2.2.7 的实现是追加到草稿末尾，
  不读取选区）；找不到官方上下文时回退到可见输入框 DOM 操作，DOM 路径按开始时/识别时的光标与选区插入。
  找不到输入框时结果显示在浮窗，可复制并可稍后点“插入到输入框”。
- “撤销插入”：官方路径下用 `ctx.setDraft(原文本)` 还原（仅当草稿未被继续修改），并尽力恢复原选区；
  DOM 回退还原文本并恢复光标。
- 识别完成后不会自动发送消息。`Esc` 在录音/等待权限时取消录音，在识别中取消识别。
- 错误按统一错误码本地化（中/英文）：`no_key` / `invalid_key` / `rate_limit` / `too_large` / `too_long` /
  `bad_request` / `timeout` / `unreachable` / `bad_response` / `upstream` 等；响应头 `X-Voice-Retry: 1|0`
  表示是否可重试（前端据此显示“重试”并保留本次录音）。

## 设置、存储与密钥

**设置 → 语音输入**：

- 识别服务列表：添加 DeepSeek / OpenAI 兼容 / 自定义，编辑、设为当前、删除（删除会同时清除该服务的密钥；
  至少保留一个服务）；
- 服务编辑：名称、类型、Base URL、模型、语言、超时、是否需要 API Key、可选环境变量名、API Key
  （已保存时留空保持不变，可“清除密钥”），以及自定义映射（鉴权/请求体/字段名/额外字段/响应路径）；
- 保存并测试：先保存服务/密钥，再用一段 0.4 秒合成静音 WAV 发一次真实请求，显示“测试通过（延迟）”或失败原因；
- 录音行为：最长时长（5–120 秒）、停顿自动停止、停顿阈值（400–5000 ms）、插入后补空格。

**保存位置**（`KT_CONFIG_DIR` 可覆盖根目录）：

- 单用户：`~/.kohakuterrarium/voice_input_settings.json`（设置与服务，schema v2）和
  `voice_input_secrets.json`（服务 ID → API Key，尽可能设为 0600）；
- 多用户：`~/.kohakuterrarium/voice_input/users/u<user_id>/settings.json` 与 `secrets.json`，按用户隔离；
- 0.2.x 的旧设置文件会在首次读取时自动迁移为 schema v2（DeepSeek 成为默认服务），旧录音行为保留。

**Key 解析顺序**（仅当服务勾选“需要 API Key”时）：

1. 该用户为该服务保存的密钥（后端文件，明文不返回前端；owner RPC 只返回 `key_present`、`key_hint` 末四位、`key_source`）；
2. 服务配置的环境变量名（默认 DeepSeek 为 `DEEPSEEK_API_KEY`，OpenAI 为 `OPENAI_API_KEY`；可填多个逗号分隔）；
3. 单用户模式下回退到宿主密钥库（设置 → API Keys 的 `deepseek` / `openai`）。

共享回退规则：多用户模式**不会**使用环境变量或宿主密钥库，避免把宿主的 Key 给其他用户；单用户模式下，
内置 DeepSeek/OpenAI 类型的第 2/3 步只在其 Base URL 仍指向官方 HTTPS 主机（`https://api.deepseek.com` / `https://api.openai.com`）时生效，
改为第三方、http 或自建地址后只用该服务自己保存的 Key（自定义 `custom` 类型可显式填写环境变量名作为单用户回退）。
取消勾选“需要 API Key”时上述所有步骤都不执行，请求不带鉴权头。

实际请求由插件后端发起，上游错误信息会隐藏/脱敏 Key；401/403 只返回状态码，不把上游错误体（可能回显 Key）
传给前端。Base URL 不能包含用户名/密码，含空白或非法端口的地址会被拒绝。多用户模式下服务地址必须为
`https` 且解析到公网地址（禁止 localhost、内网 IP、内网主机名），单用户模式允许本机/局域网地址以便连接本地
whisper 服务。旧版本读取的桌面兼容文件路径已经移除。

**敏感数据**：服务配置与密钥不进入 `kt.storage` / `kt.preferences` / 前端存储。

## Doctor 体检命令

在安装目录 `~/.kohakuterrarium/packages/kt-voice-input` 下：

```bash
# 基础检查（任何 Python 3 均可；单用户检查不访问网络、不写入/创建配置）
python -m voice_input.doctor --json

# 用合成静音做一次真实转写测试（需要安装了 httpx 的应用 Python）
python -m voice_input.doctor --test --json

# 指定服务 / 多用户作用域
python -m voice_input.doctor --profile-id local-whisper --json
python -m voice_input.doctor --user-id 5 --json

# 也可以直接跑脚本
python voice_input/doctor.py --json
```

退出码：`0` 可用（当前服务已配置好）；`2` 需要配置（通常是缺 API Key、服务 URL 无效，或多用户下地址不合规）；
`1` 错误（配置文件损坏、连接测试失败等）。JSON 中只包含公开状态与掩码提示，不含 API Key 明文。
`--user-id` 会按多用户地址规则检查（可能做一次 DNS 解析）。
Windows 桌面端若 PATH 没有 `python`，可使用应用自带的 Python：
`"%LOCALAPPDATA%\KohakuTerrarium\python\python.exe" -m voice_input.doctor --json`。

## 多用户说明

- 扩展是 `isolation: inline` 的包 UI 扩展，录音用页面麦克风，ASR 调用走后端；
- 包 owner（`voice_input.owner:VoiceInputOwner`）的每个方法都接收宿主的 `UICallContext`，按 `user_id`
  确定存储作用域；前端只调用 owner RPC（`ui_state` / `ui_call`），唯一原始 HTTP 路由是 multipart 上传
  `POST /api/ext/kt-voice-input/transcribe`；
- 多用户下该上传路由通过宿主 `require_user` 认证，并把调用者映射到自己的存储作用域；匿名或未授权调用
  会被拒绝（上传 401 `auth_required`，owner RPC 403），避免共享匿名作用域，不会读取别人的配置；
  服务地址需为公网 HTTPS，保存/测试/上传时都会校验，降低后端被当作内网代理的风险；
- 管理员需在 设置 → 扩展 中启用 UI 扩展后，用户才能在 设置 → 语音输入 中看到配置页。

## 故障排查

- **输入框没有麦克风图标**：确认扩展已启用/安装；点击后若扩展模块尚未加载，宿主会先加载再执行，样式随后生效。
  图标在样式加载前使用宿主自带的 `i-carbon-activity` 兜底。
- **点击后看不到录音/结果浮窗**：在 设置 → Overlays 中确认“语音输入”浮窗没有被关闭（本扩展的状态提示依赖
  `voice-hud` overlay）；重新启用后再点麦克风/按快捷键。
- **点击后显示“语音输入尚未配置”**：打开 设置 → 语音输入，选择服务并填 Key，点“保存并测试”。
- **“API Key 被服务拒绝”**：检查服务类型是否选对（DeepSeek 与 OpenAI 兼容的 endpoint/格式不同）、Key 是否属于该服务、
  Base URL 是否正确；用“保存并测试”能立即看到失败阶段。
- **“识别服务配置无效或地址不被允许”**：检查 Base URL（多用户需公网 HTTPS，不能带用户名密码/空格/非法端口）；
  自定义类型还需填文件字段名和响应文本路径。
- **“无法连接识别服务”**：检查 Base URL、代理/网络，以及本地服务是否允许本机访问；本地免鉴权服务请取消
  “需要 API Key”（取消后完全不发送鉴权）。
- **“没有识别到语音内容”**：麦克风输入音量太小/未授权/被占用；`Esc` 可随时取消。
- **首次录音没声音**：浏览器/系统麦克风权限需要允许；`[录音权限被拒绝]` 对应系统权限设置。
- **配置损坏**：`doctor` 会返回退出码 1 并指出文件；损坏的设置文件不会被静默覆盖。

## 开发备注

- 不依赖构建工具：`ui/index.js` 直接使用宿主 import map 的 `vue`、`@kohakuterrarium/ui-sdk` 和模板编译器；
  词典在 `ui/strings.js`（`zh-CN` / `en`），样式在 `ui/style.css`（manifest `styles` 注入）。
- `kohaku.yaml`：`ui.sdk: ">=1.2,<2"`、`entry: ui/index.js`、`handler: voice_input.owner:VoiceInputOwner`、
  `api: voice_input.api:router`；贡献项为 `action voice-input`（图标 `voice-input-icon i-carbon-activity` 兜底）、
  `overlay voice-hud`、`status-item voice-status`、`command voice-input-toggle`（`Ctrl+Alt+V`）和
  `settings settings`。
- `useOwner()` 只能在被宿主 `ExtensionContribution` 包裹的贡献组件中调用（`VoiceHud`、`VoiceSettingsSection`）；
  overlay controller 没有 owner 上下文（只有 `useExtension()`），所以本包不注册 controller，而是在操作/快捷键时先
  `showOverlay(voice-hud)` 挂载 `VoiceHud`，再等待其 owner 状态就绪；插入/撤销直接调用 action context 的
  `insertText` / `setDraft`（保留原 context 对象以维持方法绑定）。
- owners 方法：`save_settings`、`save_profile`、`delete_profile`、`set_active_profile`、`set_key`、`clear_key`、
  `test_profile`；后端模块：`voice_input/config.py`（配置/密钥/迁移）、`providers.py`（适配器）、`owner.py`
  （包 owner RPC）、`api.py`（上传路由）、`doctor.py`（体检 CLI）。
- 修改后自测：`node --input-type=module --check < ui/index.js`（语法）、后端 `pytest`/内置脚本（适配器 mock）
  以及 Playwright 回归（官方 `ctx.insertText`/`useOwner` mock），再重启宿主后手工测试。

## License

MIT（见 `LICENSE`）。
