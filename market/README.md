# Voice Input（语音输入）

KohakuTerrarium 的语音输入插件：在聊天输入框工具栏增加麦克风按钮，录音后交给 DeepSeek、OpenAI 兼容或自定义 HTTP 语音识别服务转写，并把文字插入当前草稿（官方 `ctx.insertText` 会追加到末尾）。

需要 **KohakuTerrarium 2.2.6 或更高兼容版本**（`framework: ">=2.2.6,<3.0.0"`，UI SDK ≥ 1.2）。

## 安装

```bash
kt install https://github.com/Koishi-Star/voice_input.git
```

安装后打开 **设置 → 语音输入** 配置服务。多用户模式下 UI 扩展默认关闭，需要管理员先在 **设置 → 扩展** 中启用本包；配置和密钥按用户隔离。

## 主要功能

- **多服务配置（profile）**：可添加、编辑、删除、切换多个识别服务，保存后点“测试连接”。
  - DeepSeek：`/tools/asr`，Bearer + multipart WAV。
  - OpenAI 兼容：`/audio/transcriptions`，可用于 OpenAI Whisper、Groq、SiliconFlow、自建 faster-whisper / whisper-server 等。
  - 自定义 HTTP：可配置鉴权方式（bearer/header/query/none）、multipart 或 JSON（base64）、文件/模型/语言字段名、额外字段和响应文本点路径。
- **本地服务**：例如 `http://127.0.0.1:8000/v1`；免鉴权服务取消勾选“需要 API Key”即可，取消后不会发送任何鉴权信息。
- **按用户的 API Key 存储**：密钥只保存在插件后端独立文件，前端只显示是否已配置、末四位和来源；不会返回明文。
- **连接测试**：发送一段合成静音 WAV 做真实请求，直接显示鉴权、网络、限流或响应错误。
- **非 DeepSeek 兼容**：统一处理 WAV 校验、超时、失败重试提示（`X-Voice-Retry`）和脱敏错误信息。

## 使用

- 点击输入框工具栏的麦克风图标，或按 `Ctrl+Alt+V` 开始/停止录音。
- 停止后自动上传识别；默认静音约 1.2 秒自动停止，单次最长 120 秒、音频上限 8 MiB。
- 识别结果不会自动发送；官方 `ctx.insertText` 路径会追加到草稿末尾，可点“撤销插入”用 `ctx.setDraft` 还原。
- 浮窗仅在提交 `voice-hud` overlay 后显示；如看不到浮窗，请在 **设置 → Overlays** 中启用“语音输入”。
- 可在 **设置 → 语音输入** 调整语言、最长录音时间、自动停止、静音阈值、尾部空格等。

## 安装后自检（可选）

在安装目录运行：

```bash
python -m voice_input.doctor --json
```

退出码 `0` 可用、`2` 需要配置（通常是缺 API Key 或地址不合规）、`1` 错误。检测不输出 API Key 明文，支持 `--test` 发起一次真实测试请求。

## 密钥与安全说明

- 密钥解析优先级：当前服务保存的密钥 → 配置的环境变量 →（仅单用户模式且服务地址仍为官方 HTTPS 主机时）宿主密钥库。
- 多用户模式不会使用环境变量或宿主密钥库回退；服务地址要求公网 HTTPS 并拒绝 localhost/内网地址，匿名上传和配置操作会被拒绝（需要登录）。
- 单用户模式允许本机/局域网地址，方便连接本地 whisper 服务。
- Base URL 不能包含用户名密码、空白或非法端口。
- 许可证：MIT（许可证全文见 [LICENSE](https://github.com/Koishi-Star/voice_input/blob/v0.3.0/LICENSE)）。
