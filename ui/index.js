// Voice input UI extension: composer mic button + status indicator + HUD + settings.
// No build step: the dashboard supplies `vue`, the SDK and a template compiler.
import { computed, nextTick, onMounted, onUnmounted, reactive, watch } from "vue"
import { ActionButton, SettingsGroup, SettingsRow, confirm, defineExtension, notify, openTab, useOwner } from "@kohakuterrarium/ui-sdk"
import { tr, useVoiceText } from "./strings.js"

const PACKAGE = "kt-voice-input"
const HUD_ID = "voice-hud"
const ACTION_ID = "voice-input"
const STATUS_ID = "voice-status"
const COMMAND_ID = "voice-input-toggle"
const SHORTCUT = "Ctrl+Alt+V"

const TARGET_RATE = 16000
const MAX_HARD_BYTES = 8 * 1024 * 1024
const BARS = 22
const SPEECH_ON = 0.012
const SPEECH_OFF = 0.006
const EMPTY_STOP_MS = 15000

const DEFAULT_SETTINGS = { max_seconds: 120, auto_stop: true, silence_ms: 1200, trailing_space: false }

const state = reactive({
  phase: "idle", // idle | setup | requesting | recording | transcribing | done | error
  elapsedMs: 0,
  level: 0,
  bars: new Array(BARS).fill(0),
  message: "",
  error: "",
  errorRetry: false,
  text: "",
  inserted: false,
  canUndo: false,
})

const settings = reactive({ ...DEFAULT_SETTINGS })

const ownerStore = reactive({
  status: "idle",
  error: "",
  state: null,
  ready: false,
  active: null,
  profiles: [],
})

let host = null
let ownerApi = null
let ownerWaiters = []
let capture = null
let tickTimer = null
let startToken = 0
let transcribeController = null
let lastClip = null
let lastText = ""
let lastInsertion = null
let lastActionButton = null

const WORKLET_SOURCE = `
class VoiceCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    var size = Number(options && options.processorOptions && options.processorOptions.chunkSize) || 1024
    this.frameSize = Math.max(256, Math.min(8192, size))
    this.frame = new Float32Array(this.frameSize)
    this.offset = 0
  }
  process(inputs) {
    var input = inputs[0]
    if (input && input[0]) {
      var channel = input[0]
      for (var i = 0; i < channel.length; i += 1) {
        this.frame[this.offset++] = channel[i]
        if (this.offset >= this.frameSize) {
          this.port.postMessage(this.frame, [this.frame.buffer])
          this.frame = new Float32Array(this.frameSize)
          this.offset = 0
        }
      }
    }
    return true
  }
}
registerProcessor("voice-capture", VoiceCaptureProcessor)
`

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value))
}

function formatTime(ms) {
  const total = Math.max(0, Math.round(Number(ms || 0) / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, "0")}`
}

function stopStream(stream) {
  try {
    stream?.getTracks?.().forEach((track) => track.stop())
  } catch {}
}

function isUsableTextarea(ta) {
  if (!ta || ta.tagName !== "TEXTAREA" || !ta.isConnected || ta.disabled || ta.readOnly) return false
  if (!ta.closest(".kt-chat-composer")) return false
  if (ta.getClientRects().length === 0) return false
  const style = window.getComputedStyle(ta)
  return style.display !== "none" && style.visibility !== "hidden"
}

function pickComposerTextarea(button = null) {
  if (button && button.isConnected) {
    const root = button.closest(".kt-chat-composer")
    const ta = root?.querySelector?.("textarea")
    if (isUsableTextarea(ta)) return ta
  }
  const active = document.activeElement
  if (isUsableTextarea(active)) return active
  const all = Array.from(document.querySelectorAll(".kt-chat-composer textarea")).filter(isUsableTextarea)
  if (!all.length) return null
  return all[all.length - 1]
}

function snapshotOrigin(context, button = null) {
  const ta = pickComposerTextarea(button)
  const contextDraft = typeof context?.draft === "string" ? context.draft : ""
  const startValue = ta ? ta.value : contextDraft
  let selStart = startValue.length
  let selEnd = startValue.length
  if (ta) {
    const len = ta.value.length
    const s = Number.isFinite(ta.selectionStart) ? ta.selectionStart : len
    const e = Number.isFinite(ta.selectionEnd) ? ta.selectionEnd : s
    selStart = clamp(s, 0, len)
    selEnd = clamp(Math.max(s, e), selStart, len)
  }
  let ctx = null
  if (context && typeof context === "object") ctx = context
  return { textarea: ta, startValue, selStart, selEnd, context: ctx }
}

function setPhase(phase, patch = {}) {
  state.phase = phase
  Object.assign(state, patch)
}

function showHud() {
  try {
    host?.showOverlay(HUD_ID)
  } catch {}
}

function hideHud() {
  try {
    host?.hideOverlay(HUD_ID)
  } catch {}
}

function resetBars() {
  state.level = 0
  state.bars.fill(0)
}

function failWith(message, retryable = false) {
  const text = String(message || tr("hud.failed"))
  setPhase("error", {
    error: text,
    errorRetry: !!retryable,
    message: "",
    text: "",
    inserted: false,
    canUndo: false,
  })
  showHud()
  notify(text, "error")
}

function clearResultPatch() {
  return { elapsedMs: 0, error: "", errorRetry: false, text: "", inserted: false, canUndo: false, message: "" }
}

function micErrorMessage(error) {
  const name = error?.name || ""
  if (name === "NotAllowedError" || name === "SecurityError") return tr("mic.denied")
  if (name === "NotFoundError" || name === "DevicesNotFoundError") return tr("mic.notFound")
  if (name === "NotReadableError" || name === "TrackStartError") return tr("mic.notReadable")
  if (name === "OverconstrainedError") return tr("mic.overconstrained")
  if (name === "AbortError") return tr("mic.aborted")
  return tr("mic.unknown", { detail: error?.message || error || "" })
}

function describeError(error) {
  const response = error?.response
  const status = response?.status
  const data = response?.data
  const retryHeader = response?.headers?.["x-voice-retry"]
  let code = ""
  let serverMessage = ""
  const detail = data?.detail
  if (detail && typeof detail === "object") {
    code = String(detail.code || "")
    serverMessage = String(detail.message || "")
  } else if (typeof detail === "string") {
    serverMessage = detail
  } else if (typeof data?.code === "string") {
    code = data.code
    serverMessage = String(data.message || "")
  }
  if (!code) {
    const message = String(error?.message || "")
    if (error?.code === "ECONNABORTED" || /timeout/i.test(message)) code = "timeout"
    else if (status === 413) code = "too_large"
    else if (status === 429) code = "rate_limit"
    else if (status >= 500) code = "upstream"
    else if (status) code = "http"
    else code = "network"
  }
  const retry =
    retryHeader != null ? retryHeader === "1" : !status || status === 429 || status >= 500
  let message
  if (code === "http") {
    message = tr("err.http", { detail: serverMessage || status || "" })
  } else {
    const known = tr(`err.${code}`)
    message =
      known !== `err.${code}`
        ? known
        : tr("err.unknown", { detail: serverMessage || status || error?.message || "" })
  }
  return { code, message, retry, detail: serverMessage }
}

function settleOwnerWaiters(value) {
  for (const waiter of ownerWaiters.splice(0)) waiter(value)
}

function applyOwnerState(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return false
  ownerStore.state = snapshot
  ownerStore.status = "ready"
  ownerStore.error = ""
  ownerStore.ready = !!snapshot.ready
  ownerStore.active = snapshot.active && typeof snapshot.active === "object" ? snapshot.active : null
  ownerStore.profiles = Array.isArray(snapshot.profiles) ? snapshot.profiles : []
  Object.assign(settings, DEFAULT_SETTINGS, snapshot.settings || {})
  settleOwnerWaiters(snapshot)
  return true
}

function waitForOwnerState(timeoutMs = 2500) {
  if (ownerStore.state) return Promise.resolve(ownerStore.state)
  if (ownerStore.status === "error" || ownerStore.status === "absent") return Promise.resolve(null)
  return new Promise((resolve) => {
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value || null)
    }
    const timer = setTimeout(() => finish(ownerStore.state), timeoutMs)
    ownerWaiters.push(finish)
  })
}

function ownerErrorMessage(error) {
  return String(error?.message || error || "") || tr("err.owner_unavailable")
}

async function refreshOwnerState(owner = ownerApi) {
  const client = owner || ownerApi
  if (!client) return ownerStore.state
  try {
    const returned = await client.refresh?.()
    const current = client.state?.value ?? (returned && typeof returned === "object" ? returned.state ?? returned : null)
    if (current && typeof current === "object") applyOwnerState(current)
    return current && typeof current === "object" ? current : ownerStore.state
  } catch (error) {
    if (!ownerStore.state) {
      ownerStore.status = "error"
      ownerStore.error = ownerErrorMessage(error)
      settleOwnerWaiters(null)
    }
    return ownerStore.state
  }
}

function waitForOwnerClient(timeoutMs = 3000) {
  if (ownerApi) return Promise.resolve(ownerApi)
  return new Promise((resolve) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (ownerApi || Date.now() - started >= timeoutMs) {
        clearInterval(timer)
        resolve(ownerApi)
      }
    }, 20)
  })
}

async function ensureReadyBeforeRecord() {
  showHud()
  let snapshot = ownerStore.state
  // First use has no cached state, so wait for the HUD contribution to attach
  // its owner client. Later calls should not stall if the overlay is slow or
  // disabled: refresh when possible, otherwise reuse the cached snapshot.
  const client = await waitForOwnerClient(snapshot ? 600 : 3000)
  if (client) {
    const refreshed = await refreshOwnerState(client)
    snapshot = refreshed || ownerStore.state
  }
  if (!snapshot) snapshot = await waitForOwnerState(2500)
  if (!snapshot) {
    showHud()
    failWith(ownerStore.error || tr("err.owner_unavailable"))
    return false
  }
  if (!snapshot.ready) {
    promptSetup()
    return false
  }
  return true
}

function promptSetup(message = "") {
  setPhase("setup", { ...clearResultPatch(), message })
  showHud()
}

function openVoiceSettings() {
  try {
    openTab({ kind: "settings", id: "settings", section: `ext:${PACKAGE}/settings` })
  } catch (error) {
    notify(String(error?.message || error), "error")
  }
}

function onCaptureChunk(target, data) {
  if (!target || !target.active) return
  const chunk = data instanceof Float32Array ? data : new Float32Array(data)
  if (!chunk.length) return
  target.chunks.push(chunk)
  let sum = 0
  for (let i = 0; i < chunk.length; i += 1) {
    const value = chunk[i]
    sum += value * value
  }
  const rms = Math.sqrt(sum / chunk.length)
  const db = 20 * Math.log10(rms + 1e-6)
  target.level = clamp((db + 55) / 50, 0, 1)
  const now = Date.now()
  const gate = target.voiceActive ? SPEECH_OFF : SPEECH_ON
  if (rms >= gate) {
    target.voiceActive = true
    target.lastVoiceAt = now
    if (!target.hasSpeech && now - target.startedAt >= 120) target.hasSpeech = true
  } else {
    target.voiceActive = false
  }
  target.lastRms = rms
}

function tickRecording() {
  const current = capture
  if (!current || !current.active) return
  const now = Date.now()
  const elapsed = now - current.startedAt
  state.elapsedMs = elapsed
  state.level = current.level
  state.bars.push(Math.max(0.04, clamp(current.level, 0, 1)))
  state.bars.shift()

  const silenceMs = settings.auto_stop ? clamp(Math.round(Number(settings.silence_ms) || 1200), 400, 5000) : 0
  if (silenceMs > 0) {
    if (current.hasSpeech && now - current.lastVoiceAt >= silenceMs) {
      void stopRecording("auto")
      return
    }
    if (!current.hasSpeech && elapsed >= EMPTY_STOP_MS) {
      void stopRecording("empty")
      return
    }
  }
  const limitMs = clamp(Math.round(Number(settings.max_seconds) || 120), 5, 120) * 1000
  if (elapsed >= limitMs) void stopRecording("max")
}

async function createCapture(origin, stream) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  if (!AudioCtx) throw new Error("当前环境不支持 Web Audio")
  const ctx = new AudioCtx()
  if (ctx.state === "suspended") await ctx.resume().catch(() => {})
  const source = ctx.createMediaStreamSource(stream)
  const zero = ctx.createGain()
  zero.gain.value = 0
  const target = {
    active: true,
    context: origin || null,
    stream,
    ctx,
    source,
    zero,
    node: null,
    sampleRate: ctx.sampleRate,
    chunks: [],
    level: 0,
    voiceActive: false,
    hasSpeech: false,
    lastVoiceAt: Date.now(),
    startedAt: Date.now(),
    lastRms: 0,
  }
  let node = null
  try {
    if (ctx.audioWorklet && typeof AudioWorkletNode !== "undefined" && typeof Blob !== "undefined" && window.URL?.createObjectURL) {
      const blobUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }))
      try {
        await ctx.audioWorklet.addModule(blobUrl)
      } finally {
        URL.revokeObjectURL(blobUrl)
      }
      node = new AudioWorkletNode(ctx, "voice-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { chunkSize: 1024 },
      })
      node.port.onmessage = (event) => onCaptureChunk(target, event.data)
    }
  } catch (error) {
    console.warn("[kt-voice-input] AudioWorklet unavailable, falling back to ScriptProcessor", error)
    node = null
  }
  if (!node) {
    node = ctx.createScriptProcessor(2048, 1, 1)
    node.onaudioprocess = (event) => {
      const input = event.inputBuffer
      const channel = input.numberOfChannels > 0 ? input.getChannelData(0) : null
      if (channel) onCaptureChunk(target, new Float32Array(channel))
    }
  }
  target.node = node
  source.connect(node)
  node.connect(zero)
  zero.connect(ctx.destination)
  return target
}

function teardownCapture(target) {
  try {
    target.node?.port && (target.node.port.onmessage = null)
    if (target.node && "onaudioprocess" in target.node) target.node.onaudioprocess = null
    target.node?.disconnect?.()
    target.source?.disconnect?.()
    target.zero?.disconnect?.()
  } catch {}
  try {
    target.ctx?.close?.().catch?.(() => {})
  } catch {}
  stopStream(target.stream)
}

async function resampleTo16k(chunks, inputRate) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const merged = new Float32Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.length
  }
  if (inputRate === TARGET_RATE || total === 0) return merged
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext
  if (Offline) {
    try {
      const length = Math.max(1, Math.ceil((total / inputRate) * TARGET_RATE))
      const offline = new Offline(1, length, TARGET_RATE)
      const buffer = offline.createBuffer(1, total, inputRate)
      if (typeof buffer.copyToChannel === "function") buffer.copyToChannel(merged, 0)
      else buffer.getChannelData(0).set(merged)
      const source = offline.createBufferSource()
      source.buffer = buffer
      source.connect(offline.destination)
      source.start(0)
      const rendered = await offline.startRendering()
      return rendered.getChannelData(0)
    } catch (error) {
      console.warn("[kt-voice-input] OfflineAudioContext resample failed, using linear fallback", error)
    }
  }
  const ratio = inputRate / TARGET_RATE
  const output = new Float32Array(Math.max(1, Math.floor(total / ratio)))
  for (let i = 0; i < output.length; i += 1) {
    const position = i * ratio
    const index = Math.floor(position)
    const fraction = position - index
    const a = merged[index] ?? 0
    const b = merged[Math.min(index + 1, total - 1)] ?? a
    output[i] = a + (b - a) * fraction
  }
  return output
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i))
}

function encodeWav(samples, sampleRate) {
  const pcmBytes = samples.length * 2
  const buffer = new ArrayBuffer(44 + pcmBytes)
  const view = new DataView(buffer)
  writeAscii(view, 0, "RIFF")
  view.setUint32(4, 36 + pcmBytes, true)
  writeAscii(view, 8, "WAVE")
  writeAscii(view, 12, "fmt ")
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(view, 36, "data")
  view.setUint32(40, pcmBytes, true)
  let out = 44
  for (let i = 0; i < samples.length; i += 1) {
    const sample = clamp(samples[i], -1, 1)
    view.setInt16(out, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
    out += 2
  }
  return new Blob([buffer], { type: "audio/wav" })
}

async function startRecording(origin) {
  if (state.phase === "recording" || state.phase === "requesting" || state.phase === "transcribing") return
  if (!ownerStore.ready) {
    promptSetup()
    return
  }
  const token = ++startToken
  lastInsertion = null
  lastClip = null
  lastText = ""
  showHud()
  resetBars()
  setPhase("requesting", { ...clearResultPatch(), elapsedMs: 0 })

  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    failWith(tr("notify.noMic"))
    return
  }
  let stream = null
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
  } catch (error) {
    if (token !== startToken) return
    failWith(micErrorMessage(error))
    return
  }
  if (token !== startToken) {
    stopStream(stream)
    return
  }

  let target = null
  try {
    target = await createCapture(origin, stream)
  } catch (error) {
    stopStream(stream)
    if (token !== startToken) return
    failWith(tr("notify.captureFailed", { detail: error?.message || error || "" }))
    return
  }
  if (token !== startToken) {
    teardownCapture(target)
    return
  }
  target.startedAt = Date.now()
  target.lastVoiceAt = target.startedAt
  capture = target
  for (const track of stream.getAudioTracks?.() || []) {
    track.addEventListener?.("ended", () => {
      if (capture === target && target.active) void stopRecording("ended")
    })
  }
  resetBars()
  state.phase = "recording"
  state.elapsedMs = 0
  if (tickTimer) clearInterval(tickTimer)
  tickTimer = window.setInterval(tickRecording, 100)
}

async function stopRecording(reason) {
  const target = capture
  if (!target || !target.active) return
  target.active = false
  capture = null
  if (tickTimer) {
    clearInterval(tickTimer)
    tickTimer = null
  }
  teardownCapture(target)

  const elapsed = Date.now() - target.startedAt
  if (reason === "cancel") {
    setPhase("idle", { ...clearResultPatch() })
    notify(tr("notify.cancelled"), "info")
    return
  }
  if (reason === "empty") {
    setPhase("idle", { ...clearResultPatch() })
    notify(tr("notify.noSpeech"), "warning")
    return
  }
  if (elapsed < 350 || target.chunks.length === 0) {
    failWith(tr("notify.tooShort"))
    return
  }
  const maxSeconds = clamp(Math.round(Number(settings.max_seconds) || 120), 5, 120)
  const notes = {
    auto: tr("notify.silenceDetected"),
    max: tr("notify.maxReached", { max: maxSeconds }),
    ended: tr("notify.micEnded"),
    user: tr("notify.recognizing"),
  }
  setPhase("transcribing", {
    elapsedMs: elapsed,
    message: notes[reason] || tr("notify.recognizing"),
    error: "",
    errorRetry: false,
    text: "",
    inserted: false,
    canUndo: false,
  })

  let blob = null
  try {
    const samples = await resampleTo16k(target.chunks, target.sampleRate)
    blob = encodeWav(samples, TARGET_RATE)
  } catch (error) {
    failWith(tr("notify.encodeFailed", { detail: error?.message || error || "" }))
    return
  }
  if (!blob || blob.size === 0) {
    failWith(tr("notify.emptyRecording"))
    return
  }
  if (blob.size > MAX_HARD_BYTES) {
    failWith(tr("notify.tooBig"))
    return
  }
  // The user may have cancelled while the clip was being resampled/encoded.
  if (state.phase !== "transcribing") return
  const clip = { blob, origin: target.context, durationMs: elapsed }
  lastClip = clip
  await transcribeClip(clip)
}

async function transcribeClip(clip) {
  if (!host) return
  if (transcribeController) {
    try {
      transcribeController.abort()
    } catch {}
  }
  const controller = new AbortController()
  transcribeController = controller
  showHud()
  setPhase("transcribing", {
    elapsedMs: clip.durationMs,
    message: tr("notify.recognizing"),
    error: "",
    errorRetry: false,
    text: "",
    inserted: false,
    canUndo: false,
  })
  const form = new FormData()
  form.append("file", clip.blob, "speech.wav")
  const profileId = ownerStore.state?.active_profile || ownerStore.active?.id || ""
  if (profileId) form.append("profile_id", profileId)
  try {
    const response = await host.api.post("/transcribe", form, {
      timeout: 195000,
      signal: controller.signal,
    })
    if (transcribeController !== controller || controller.signal.aborted) return
    const text = String(response?.data?.text ?? "").trim()
    if (!text) {
      failWith(tr("notify.noSpeechContent"))
      return
    }
    lastText = text
    await applyTranscript(clip, text)
  } catch (error) {
    if (controller.signal.aborted || transcribeController !== controller) return
    const info = describeError(error)
    if (info.code === "no_key" || info.code === "invalid_key" || info.code === "profile_not_found") {
      promptSetup(info.message)
      return
    }
    failWith(info.message, !!info.retry && !!lastClip)
  } finally {
    if (transcribeController === controller) transcribeController = null
  }
}

function insertIntoTextarea(ta, text, origin) {
  const before = ta.value
  let savedPosition =
    !!(origin && origin.textarea === ta && Number.isFinite(origin.selStart) && before === origin.startValue)
  if (savedPosition && document.activeElement === ta) {
    // The user moved the caret in the same, unchanged draft while recording.
    const currentStart = Number.isFinite(ta.selectionStart) ? ta.selectionStart : origin.selStart
    const currentEnd = Number.isFinite(ta.selectionEnd) ? ta.selectionEnd : currentStart
    if (currentStart !== origin.selStart || currentEnd !== (origin.selEnd ?? origin.selStart)) {
      savedPosition = false
    }
  }
  let start
  let end
  if (savedPosition) {
    start = clamp(origin.selStart, 0, before.length)
    end = clamp(Number.isFinite(origin.selEnd) ? origin.selEnd : start, start, before.length)
  } else {
    const s = Number.isFinite(ta.selectionStart) ? ta.selectionStart : before.length
    const e = Number.isFinite(ta.selectionEnd) ? ta.selectionEnd : s
    start = clamp(s, 0, before.length)
    end = clamp(Math.max(s, e), start, before.length)
  }
  try {
    ta.focus({ preventScroll: true })
  } catch {
    try {
      ta.focus()
    } catch {}
  }
  const expected = before.slice(0, start) + text + before.slice(end)
  ta.setRangeText(text, start, end, "end")
  ta.dispatchEvent(new Event("input", { bubbles: true }))
  const caret = start + text.length
  void nextTick(() => {
    if (!ta.isConnected) return
    try {
      ta.setSelectionRange(caret, caret)
    } catch {}
  })
  return { kind: "dom", canUndo: true, textarea: ta, valueBefore: before, valueAfter: expected, selStart: start, selEnd: end, caret }
}

async function insertViaContext(context, text) {
  const ta = pickComposerTextarea()
  const before = ta ? ta.value : typeof context.draft === "string" ? context.draft : ""
  let selStart = before.length
  let selEnd = before.length
  if (ta) {
    const len = ta.value.length
    const s = Number.isFinite(ta.selectionStart) ? ta.selectionStart : len
    const e = Number.isFinite(ta.selectionEnd) ? ta.selectionEnd : s
    selStart = clamp(s, 0, len)
    selEnd = clamp(Math.max(s, e), selStart, len)
  }
  context.insertText(text)
  await nextTick()
  const after = ta && ta.isConnected ? ta.value : null
  const canUndo = !!(
    typeof context.setDraft === "function" &&
    ta &&
    ta.isConnected &&
    after !== null &&
    after !== before
  )
  return { kind: "context", context, textarea: ta || null, valueBefore: before, valueAfter: after, selStart, selEnd, canUndo }
}

async function applyTranscript(clip, rawText) {
  showHud()
  let text = rawText
  if (settings.trailing_space && text && !/\s$/.test(text)) text += " "
  let inserted = false
  let note = ""
  const context = clip?.origin?.context
  const target = pickComposerTextarea()
  if (context && typeof context.insertText === "function") {
    try {
      lastInsertion = await insertViaContext(context, text)
      inserted = true
    } catch (error) {
      note = error?.message || String(error)
      lastInsertion = null
    }
  }
  if (!inserted && target) {
    lastInsertion = insertIntoTextarea(target, text, clip?.origin || null)
    inserted = true
    note = ""
  }
  if (!inserted) note = note || tr("hud.noInput")
  state.text = rawText
  state.inserted = inserted
  state.canUndo = !!(inserted && lastInsertion?.canUndo)
  state.message = inserted ? "" : note
  state.error = ""
  state.errorRetry = false
  state.phase = "done"
  if (inserted) notify(tr("notify.recognizedInserted"), "success")
  else notify(tr("notify.recognizedNoInput"), "info")
}

async function insertAgain() {
  if (!lastClip || !lastText) return
  await applyTranscript(lastClip, lastText)
}

async function undoInsertion() {
  const ins = lastInsertion
  if (!ins) {
    state.canUndo = false
    return
  }
  if (ins.kind === "context") {
    const ctx = ins.context
    const ta = ins.textarea
    if (!ctx || typeof ctx.setDraft !== "function") {
      state.canUndo = false
      return
    }
    if (ta && ta.isConnected && ins.valueAfter !== null && ta.value !== ins.valueAfter) {
      notify(tr("notify.undoChanged"), "warning")
      state.canUndo = false
      return
    }
    try {
      ctx.setDraft(ins.valueBefore)
    } catch (error) {
      notify(String(error?.message || error), "error")
      return
    }
    await nextTick()
    if (ta && ta.isConnected) {
      try {
        ta.focus({ preventScroll: true })
        ta.setSelectionRange(ins.selStart, ins.selEnd)
      } catch {}
    }
    lastInsertion = null
    state.canUndo = false
    state.inserted = false
    state.message = tr("hud.undone")
    notify(tr("notify.undone"), "info")
    return
  }
  if (!ins.textarea?.isConnected) {
    state.canUndo = false
    return
  }
  const ta = ins.textarea
  if (ta.value !== ins.valueAfter) {
    notify(tr("notify.undoChanged"), "warning")
    state.canUndo = false
    return
  }
  try {
    ta.focus({ preventScroll: true })
  } catch {}
  ta.setRangeText("", 0, ta.value.length, "end")
  ta.setRangeText(ins.valueBefore, 0, 0, "end")
  ta.dispatchEvent(new Event("input", { bubbles: true }))
  void nextTick(() => {
    if (!ta.isConnected) return
    try {
      ta.setSelectionRange(ins.selStart, ins.selEnd)
    } catch {}
  })
  lastInsertion = null
  state.canUndo = false
  state.inserted = false
  state.message = tr("hud.undone")
  notify(tr("notify.undone"), "info")
}

async function copyTranscript() {
  const text = state.text || ""
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    notify(tr("notify.copied"), "success")
    return
  } catch {}
  try {
    const helper = document.createElement("textarea")
    helper.value = text
    helper.style.position = "fixed"
    helper.style.opacity = "0"
    document.body.appendChild(helper)
    helper.select()
    document.execCommand("copy")
    helper.remove()
    notify(tr("notify.copied"), "success")
  } catch (error) {
    notify(tr("notify.copyFailed"), "error")
  }
}

function cancelTranscribe() {
  const controller = transcribeController
  transcribeController = null
  try {
    controller?.abort()
  } catch {}
  setPhase("idle", { ...clearResultPatch(), elapsedMs: 0 })
  notify(tr("notify.transcribeCancelled"), "info")
}

function cancelCurrent() {
  if (state.phase === "requesting") {
    startToken += 1
    setPhase("idle", { ...clearResultPatch(), elapsedMs: 0 })
    notify(tr("notify.cancelled"), "info")
    return
  }
  if (state.phase === "recording") {
    void stopRecording("cancel")
    return
  }
  if (state.phase === "transcribing") cancelTranscribe()
}

function stopCurrent() {
  if (state.phase === "recording") void stopRecording("user")
}

async function toggleRecording() {
  if (state.phase === "recording") {
    showHud()
    void stopRecording("user")
    return
  }
  if (state.phase === "requesting") {
    showHud()
    cancelCurrent()
    return
  }
  if (state.phase === "transcribing") {
    showHud()
    notify(tr("notify.transcribingBusy"), "info")
    return
  }
  if (!(await ensureReadyBeforeRecord())) return
  showHud()
  void startRecording(snapshotOrigin(null, null))
}

async function retryLast() {
  if (state.errorRetry && lastClip) {
    void transcribeClip(lastClip)
    return
  }
  if (!(await ensureReadyBeforeRecord())) return
  void startRecording(snapshotOrigin(null, null))
}

function handleStatusClick(event) {
  event?.stopPropagation?.()
  toggleRecording()
}

function closeHud() {
  hideHud()
}

function findActionButton() {
  const buttons = Array.from(document.querySelectorAll('[data-test="ext-action-voice-input"]'))
  return buttons.find((button) => button.offsetParent !== null || button.getClientRects().length > 0) || buttons[0] || null
}

function onDocumentPointerDown(event) {
  const button = event.target?.closest?.('[data-test="ext-action-voice-input"]')
  if (button) lastActionButton = button
}

function onGlobalKeydown(event) {
  if (event.key !== "Escape") return
  if (state.phase === "recording" || state.phase === "requesting") {
    event.preventDefault()
    event.stopPropagation?.()
    cancelCurrent()
  } else if (state.phase === "transcribing") {
    event.preventDefault()
    event.stopPropagation?.()
    cancelTranscribe()
  }
}

const VoiceHud = {
  name: "VoiceInputHud",
  setup() {
    useVoiceText()
    const owner = useOwner()
    ownerApi = owner
    const apply = (snapshot) => {
      if (snapshot && typeof snapshot === "object") applyOwnerState(snapshot)
    }
    watch(owner.state, apply, { immediate: true, flush: "sync" })
    watch(
      owner.status,
      (status) => {
        const value = String(status || "idle")
        ownerStore.status = value
        if (value === "error" || value === "absent") {
          ownerStore.error = tr("err.owner_unavailable")
          if (!ownerStore.state) settleOwnerWaiters(null)
        }
      },
      { immediate: true, flush: "sync" },
    )
    onMounted(() => {
      if (owner.state?.value) apply(owner.state.value)
      Promise.resolve(owner.refresh?.()).catch((error) => {
        if (!ownerStore.state) {
          ownerStore.status = "error"
          ownerStore.error = ownerErrorMessage(error)
          settleOwnerWaiters(null)
        }
      })
    })
    onUnmounted(() => {
      if (ownerApi === owner) ownerApi = null
    })
    const elapsedText = computed(() => formatTime(state.elapsedMs))
    const limitText = computed(() => formatTime(clamp(Math.round(Number(settings.max_seconds) || 120), 5, 120) * 1000))
    const activeName = computed(() => ownerStore.active?.name || "")
    const recHint = computed(() => {
      if (settings.auto_stop) return tr("hud.recHintAuto", { ms: settings.silence_ms })
      return tr("hud.recHint")
    })
    const barStyle = (value) => ({ height: `${Math.max(8, Math.round(clamp(Number(value) || 0, 0, 1) * 100))}%` })
    return {
      tr,
      state,
      settings,
      shortcut: SHORTCUT,
      activeName,
      elapsedText,
      limitText,
      recHint,
      barStyle,
      startFromHud: async () => {
        if (state.phase === "idle" || state.phase === "done" || state.phase === "error") {
          if (!(await ensureReadyBeforeRecord())) return
          void startRecording(snapshotOrigin(null, null))
        }
      },
      stop: stopCurrent,
      cancel: cancelCurrent,
      retry: retryLast,
      undo: undoInsertion,
      copy: copyTranscript,
      insertAgain,
      close: closeHud,
      openSettings: openVoiceSettings,
    }
  },
  template: `
    <div class="voice-hud">
      <template v-if="state.phase === 'idle'">
        <div class="voice-hud-idle">
          <button type="button" class="voice-mic-btn" :title="tr('hud.startAria')" :aria-label="tr('hud.startAria')" @click="startFromHud">
            <span class="voice-input-icon" aria-hidden="true"></span>
          </button>
          <div class="voice-hud-copy">
            <div class="voice-hud-title">{{ tr('hud.startTitle') }}</div>
            <div class="voice-hud-hint">{{ tr('hud.idleHint', { shortcut }) }}</div>
            <div v-if="activeName" class="voice-hud-hint">{{ tr('hud.profile', { name: activeName }) }}</div>
          </div>
        </div>
      </template>
      <template v-else-if="state.phase === 'setup'">
        <div class="voice-hud-row">
          <div class="voice-hud-copy voice-hud-flex">
            <div class="voice-hud-title">{{ tr('hud.setupTitle') }}</div>
            <div class="voice-hud-hint">{{ state.message || tr('hud.setupHint') }}</div>
          </div>
        </div>
        <div class="voice-hud-row">
          <button type="button" class="voice-btn voice-btn-primary" @click="openSettings">{{ tr('hud.openSettings') }}</button>
          <button type="button" class="voice-btn" @click="close">{{ tr('common.close') }}</button>
        </div>
      </template>
      <template v-else-if="state.phase === 'requesting'">
        <div class="voice-hud-center">
          <span class="voice-spinner" aria-hidden="true"></span>
          <span class="voice-hud-flex">{{ tr('hud.requesting') }}</span>
          <button type="button" class="voice-btn" @click="cancel">{{ tr('hud.cancel') }}</button>
        </div>
      </template>
      <template v-else-if="state.phase === 'recording'">
        <div class="voice-hud-row">
          <span class="voice-dot" aria-hidden="true"></span>
          <span class="voice-timer">{{ elapsedText }}</span>
          <span class="voice-limit">/ {{ limitText }}</span>
          <span class="voice-hud-flex"></span>
          <button type="button" class="voice-btn voice-btn-primary" @click="stop">{{ tr('hud.stopAndTranscribe') }}</button>
          <button type="button" class="voice-btn" @click="cancel">{{ tr('hud.cancel') }}</button>
        </div>
        <div class="voice-meter" aria-hidden="true">
          <span v-for="(value, index) in state.bars" :key="index" class="voice-meter-bar" :style="barStyle(value)"></span>
        </div>
        <div class="voice-hud-hint">{{ recHint }}</div>
      </template>
      <template v-else-if="state.phase === 'transcribing'">
        <div class="voice-hud-center">
          <span class="voice-spinner" aria-hidden="true"></span>
          <span class="voice-hud-flex">{{ state.message || tr('hud.transcribing') }}</span>
          <button type="button" class="voice-btn" @click="cancel">{{ tr('hud.cancel') }}</button>
        </div>
      </template>
      <template v-else-if="state.phase === 'done'">
        <div class="voice-hud-row">
          <span class="voice-hud-ok">{{ state.inserted ? tr('hud.doneInserted') : tr('hud.done') }}</span>
          <span class="voice-hud-flex"></span>
          <button v-if="state.canUndo" type="button" class="voice-btn" @click="undo">{{ tr('hud.undo') }}</button>
          <button type="button" class="voice-btn" @click="copy">{{ tr('hud.copy') }}</button>
          <button v-if="!state.inserted" type="button" class="voice-btn voice-btn-primary" @click="insertAgain">{{ tr('hud.insert') }}</button>
          <button type="button" class="voice-btn" @click="close">{{ tr('common.done') }}</button>
        </div>
        <div class="voice-result">{{ state.text }}</div>
        <div v-if="state.message" class="voice-hud-hint">{{ state.message }}</div>
      </template>
      <template v-else>
        <div class="voice-hud-row">
          <span class="voice-error-text">{{ state.error || tr('hud.failed') }}</span>
        </div>
        <div class="voice-hud-row">
          <button v-if="state.errorRetry" type="button" class="voice-btn voice-btn-primary" @click="retry">{{ tr('hud.retry') }}</button>
          <button type="button" class="voice-btn" @click="openSettings">{{ tr('hud.openSettings') }}</button>
          <button type="button" class="voice-btn" @click="close">{{ tr('common.close') }}</button>
          <button type="button" class="voice-btn" @click="startFromHud">{{ tr('hud.recordAgain') }}</button>
        </div>
      </template>
    </div>
  `,
}

const VoiceStatusItem = {
  name: "VoiceInputStatusItem",
  setup() {
    useVoiceText()
    const label = computed(() => {
      switch (state.phase) {
        case "requesting":
          return tr("status.requesting")
        case "recording":
          return tr("status.recording", { time: formatTime(state.elapsedMs) })
        case "transcribing":
          return tr("status.transcribing")
        case "error":
          return tr("status.error")
        default:
          return tr("status.idle")
      }
    })
    const hint = computed(() => tr("status.hint", { label: label.value, shortcut: SHORTCUT }))
    return { state, label, hint, onClick: handleStatusClick, tr }
  },
  template: `
    <button type="button" class="voice-status" :class="'is-' + state.phase" :title="hint" :aria-label="hint" @click="onClick">
      <span class="voice-input-icon voice-status-icon" aria-hidden="true"></span>
      <span class="voice-status-label">{{ label }}</span>
    </button>
  `,
}

const VoiceSettingsSection = {
  name: "VoiceInputSettings",
  components: { ActionButton, SettingsGroup, SettingsRow },
  setup() {
    useVoiceText()
    const owner = useOwner()
    if (!ownerApi) ownerApi = owner
    const snapshot = computed(() => owner.state?.value || ownerStore.state || {})
    const profiles = computed(() => {
      const list = snapshot.value?.profiles
      return Array.isArray(list) ? list : ownerStore.profiles || []
    })
    const activeId = computed(() => snapshot.value?.active_profile || ownerStore.state?.active_profile || "")
    const loaded = computed(() => !!(snapshot.value && snapshot.value.settings))
    const loadFailed = computed(() => {
      const status = String(owner.status?.value || "")
      return (status === "error" || status === "absent") && !loaded.value
    })
    const form = reactive({ ...DEFAULT_SETTINGS })
    const local = reactive({
      busy: false,
      editor: null,
      editorError: "",
      test: null,
      settingsDirty: false,
      error: "",
    })

    function actionError(error) {
      const detail = error?.response?.data?.detail
      if (detail && typeof detail === "object") return String(detail.message || detail.code || error?.message || "")
      if (typeof detail === "string" && detail) return detail
      return String(error?.message || error || "")
    }

    function currentState() {
      return owner.state?.value || ownerStore.state || {}
    }

    function findProfile(id) {
      return (currentState().profiles || []).find((p) => p.id === id) || null
    }

    function syncEditorKey(ed, state) {
      if (!ed || !ed.id) return
      const current = (state.profiles || []).find((p) => p.id === ed.id)
      if (!current) return
      ed.key_present = !!current.key_present
      ed.key_hint = current.key_hint || ""
      ed.key_source = current.key_source || "none"
      ed.key_source_detail = current.key_source_detail || ""
    }

    watch(
      snapshot,
      (state) => {
        if (!state || typeof state !== "object") return
        applyOwnerState(state)
        if (state.settings && !local.settingsDirty) Object.assign(form, DEFAULT_SETTINGS, state.settings)
        if (local.editor?.id) syncEditorKey(local.editor, state)
      },
      { immediate: true, deep: true, flush: "sync" },
    )

    function sourceText(p) {
      if (p?.key_source === "profile") return tr("settings.sourceProfile")
      if (p?.key_source === "env") return tr("settings.sourceEnv", { name: p.key_source_detail || "" })
      if (p?.key_source === "host") return tr("settings.sourceHost", { name: p.key_source_detail || "" })
      return tr("settings.sourceNone")
    }

    function profileHint(p) {
      const kind = tr(`kind.${p.kind}`)
      let status
      if (p.ready) {
        if (p.key_present) status = tr("settings.keyStored", { hint: p.key_hint || "••••", source: sourceText(p) })
        else status = tr("settings.noKeyNeeded")
      } else {
        status = tr("settings.keyMissing")
      }
      return `${kind} · ${status}${p.base_url ? ` · ${p.base_url}` : ""}`
    }

    function newCustom() {
      return {
        auth_type: "bearer",
        auth_name: "",
        auth_prefix: "Bearer ",
        body_type: "multipart",
        file_field: "file",
        model_field: "model",
        language_field: "",
        extra_fields_text: "",
        response_text_path: "text",
      }
    }

    function toEditor(profile) {
      const custom = profile.custom && typeof profile.custom === "object" ? profile.custom : {}
      let extraText = ""
      if (custom.extra_fields && typeof custom.extra_fields === "object" && Object.keys(custom.extra_fields).length) {
        try {
          extraText = JSON.stringify(custom.extra_fields, null, 2)
        } catch {
          extraText = ""
        }
      }
      return {
        id: profile.id || "",
        existing: !!profile.id,
        is_new: !profile.id,
        name: profile.name || "",
        kind: profile.kind || "deepseek",
        base_url: profile.base_url || "",
        model: profile.model || "",
        language: profile.language || "auto",
        timeout_s: Number(profile.timeout_s) || 60,
        api_key_required: profile.api_key_required !== false,
        api_key_env_text: Array.isArray(profile.api_key_env) ? profile.api_key_env.join(", ") : String(profile.api_key_env || ""),
        custom: { ...newCustom(), ...custom, extra_fields_text: extraText },
        key: "",
        key_present: !!profile.key_present,
        key_hint: profile.key_hint || "",
        key_source: profile.key_source || "none",
        key_source_detail: profile.key_source_detail || "",
      }
    }

    function startNew(kind) {
      const templates = {
        deepseek: {
          name: tr("kind.deepseek"),
          kind: "deepseek",
          base_url: "https://api.deepseek.com/v1",
          model: "",
          api_key_env_text: "DEEPSEEK_API_KEY",
        },
        openai: {
          name: tr("kind.openai"),
          kind: "openai",
          base_url: "https://api.openai.com/v1",
          model: "whisper-1",
          api_key_env_text: "OPENAI_API_KEY",
        },
        custom: {
          name: tr("kind.custom"),
          kind: "custom",
          base_url: "",
          model: "",
          api_key_env_text: "",
        },
      }
      const template = templates[kind] || templates.deepseek
      local.editor = {
        id: "",
        existing: false,
        is_new: true,
        name: template.name,
        kind: template.kind,
        base_url: template.base_url,
        model: template.model,
        language: "auto",
        timeout_s: 60,
        api_key_required: true,
        api_key_env_text: template.api_key_env_text,
        custom: newCustom(),
        key: "",
        key_present: false,
        key_hint: "",
        key_source: "none",
        key_source_detail: "",
      }
      local.editorError = ""
      local.test = null
    }

    function edit(profile) {
      local.editor = toEditor(profile)
      local.editorError = ""
      local.test = null
    }

    function cancelEdit() {
      local.editor = null
      local.editorError = ""
      local.test = null
    }

    const editorTitle = computed(() => {
      const ed = local.editor
      if (!ed) return ""
      return ed.is_new ? tr("settings.editorNew") : tr("settings.editorEdit", { name: ed.name || ed.id })
    })

    const editorKeyHint = computed(() => {
      const ed = local.editor
      if (!ed) return ""
      if (ed.key_present) return tr("settings.keyStored", { hint: ed.key_hint || "••••", source: sourceText(ed) })
      if (!ed.api_key_required) return tr("settings.noKeyNeeded")
      return tr("settings.keyMissing")
    })

    function testFailure(result) {
      const code = result?.code || "unknown"
      if (code === "http") {
        return tr("err.http", { detail: result?.upstream_status || result?.message || "" })
      }
      const known = tr(`err.${code}`)
      if (known !== `err.${code}`) return known
      return tr("err.unknown", {
        detail: result?.message || result?.upstream_status || code,
      })
    }

    function onAuthTypeChange() {
      const ed = local.editor
      if (!ed) return
      const prefix = String(ed.custom?.auth_prefix ?? "")
      if (ed.custom?.auth_type === "bearer") {
        if (!prefix) ed.custom.auth_prefix = "Bearer "
      } else if (prefix === "Bearer ") {
        ed.custom.auth_prefix = ""
      }
    }

    const testText = computed(() => {
      const result = local.test
      if (!result) return ""
      if (result.loading) return tr("settings.testing")
      if (result.ok) return tr("settings.testOk", { ms: result.latency_ms ?? 0 })
      return tr("notify.testFail", { message: testFailure(result) })
    })

    async function refreshLocal(applySettings = false) {
      const returned = await owner.refresh?.()
      const state =
        owner.state?.value ||
        (returned && typeof returned === "object" ? returned.state ?? returned : null)
      if (state && typeof state === "object") {
        applyOwnerState(state)
        if (applySettings && state.settings && !local.settingsDirty) {
          Object.assign(form, DEFAULT_SETTINGS, state.settings)
        }
      }
      return state
    }

    async function retry() {
      local.error = ""
      try {
        if (!ownerApi) ownerApi = owner
        await refreshLocal(true)
      } catch (error) {
        local.error = actionError(error)
      }
    }

    async function setActive(id) {
      if (local.busy) return
      local.busy = true
      local.error = ""
      try {
        await owner.call("set_active_profile", { id })
        await refreshLocal(false)
        notify(tr("notify.activeChanged"), "success")
      } catch (error) {
        local.error = actionError(error)
      } finally {
        local.busy = false
      }
    }

    async function removeProfile(profile) {
      if (local.busy) return
      let approved = true
      try {
        approved = await confirm(
          tr("settings.deleteConfirm", { name: profile.name || profile.id }),
          tr("settings.deleteTitle"),
        )
      } catch {}
      if (!approved) return
      local.busy = true
      local.error = ""
      try {
        await owner.call("delete_profile", { id: profile.id })
        if (local.editor?.id === profile.id) cancelEdit()
        await refreshLocal(false)
        notify(tr("notify.profileDeleted"), "success")
      } catch (error) {
        local.error = actionError(error)
      } finally {
        local.busy = false
      }
    }

    async function clearKey() {
      const ed = local.editor
      if (!ed?.id || local.busy) return
      local.busy = true
      local.editorError = ""
      try {
        await owner.call("clear_key", { id: ed.id })
        await refreshLocal(false)
        ed.key = ""
        ed.key_present = false
        ed.key_hint = ""
        ed.key_source = "none"
        ed.key_source_detail = ""
        notify(tr("notify.keyCleared"), "success")
      } catch (error) {
        local.editorError = actionError(error)
      } finally {
        local.busy = false
      }
    }

    async function runTest(id) {
      local.test = { loading: true }
      try {
        const result = await owner.call("test_profile", { id })
        local.test = result && typeof result === "object" ? result : { ok: false, code: "unknown", message: "" }
      } catch (error) {
        local.test = { ok: false, code: "unknown", message: actionError(error) }
      }
    }

    async function saveEditor(testAfter) {
      const ed = local.editor
      if (!ed || local.busy) return
      local.editorError = ""
      local.test = null
      if (!String(ed.name || "").trim()) {
        local.editorError = tr("settings.invalidProfile")
        return
      }
      let custom = null
      if (ed.kind === "custom") {
        let extra = {}
        const raw = String(ed.custom?.extra_fields_text || "").trim()
        if (raw) {
          try {
            extra = JSON.parse(raw)
          } catch {
            local.editorError = tr("settings.extraInvalid")
            return
          }
          if (!extra || typeof extra !== "object" || Array.isArray(extra)) {
            local.editorError = tr("settings.extraInvalid")
            return
          }
        }
        custom = {
          auth_type: ed.custom?.auth_type || "bearer",
          auth_name: String(ed.custom?.auth_name || "").trim(),
          auth_prefix: String(ed.custom?.auth_prefix ?? ""),
          body_type: ed.custom?.body_type || "multipart",
          file_field: String(ed.custom?.file_field || "").trim(),
          model_field: String(ed.custom?.model_field || "").trim(),
          language_field: String(ed.custom?.language_field || "").trim(),
          extra_fields: extra,
          response_text_path: String(ed.custom?.response_text_path || "").trim(),
        }
      }
      const profile = {
        name: String(ed.name || "").trim(),
        kind: ed.kind,
        base_url: String(ed.base_url || "").trim(),
        model: String(ed.model || "").trim(),
        language: String(ed.language || "auto").trim() || "auto",
        timeout_s: clamp(Math.round(Number(ed.timeout_s) || 60), 5, 180),
        api_key_required: !!ed.api_key_required,
        api_key_env: String(ed.api_key_env_text || "").trim(),
      }
      if (ed.id) profile.id = ed.id
      if (ed.kind === "custom") profile.custom = custom
      local.busy = true
      try {
        const saved = await owner.call("save_profile", {
          profile,
          make_active: !!ed.is_new,
        })
        const savedId = String(saved?.id || ed.id || "")
        if (!savedId) throw new Error("profile id missing")
        await refreshLocal(false)
        const fresh = findProfile(savedId)
        if (fresh) {
          const typedKey = ed.key
          Object.assign(ed, toEditor(fresh), { key: typedKey })
        } else {
          ed.id = savedId
          ed.existing = true
          ed.is_new = false
        }
        const typedKey = String(ed.key || "").trim()
        if (typedKey) {
          await owner.call("set_key", { id: savedId, key: typedKey })
          ed.key = ""
          await refreshLocal(false)
          const afterKey = findProfile(savedId)
          if (afterKey) syncEditorKey(ed, { profiles: [afterKey] })
          notify(tr("notify.keySaved"), "success")
        }
        if (testAfter) {
          await runTest(savedId)
          if (local.test?.ok) notify(tr("notify.testOk", { ms: local.test.latency_ms ?? 0 }), "success")
          else notify(tr("notify.testFail", { message: testFailure(local.test) }), "error")
        } else {
          notify(tr("notify.profileSaved"), "success")
        }
        await refreshLocal(false)
        syncEditorKey(local.editor, currentState())
      } catch (error) {
        local.editorError = actionError(error)
      } finally {
        local.busy = false
      }
    }

    async function saveRecording() {
      if (local.busy) return
      local.busy = true
      local.error = ""
      try {
        await owner.call("save_settings", {
          max_seconds: clamp(Math.round(Number(form.max_seconds) || 120), 5, 120),
          auto_stop: !!form.auto_stop,
          silence_ms: clamp(Math.round(Number(form.silence_ms) || 1200), 400, 5000),
          trailing_space: !!form.trailing_space,
        })
        local.settingsDirty = false
        await refreshLocal(true)
        notify(tr("notify.settingsSaved"), "success")
      } catch (error) {
        notify(tr("notify.saveFailed", { message: actionError(error) }), "error")
      } finally {
        local.busy = false
      }
    }

    onMounted(() => {
      if (!ownerApi) ownerApi = owner
      if (!owner.state?.value) {
        Promise.resolve(owner.refresh?.()).catch((error) => {
          local.error = actionError(error)
        })
      }
    })

    return {
      tr,
      SHORTCUT,
      profiles,
      activeId,
      loaded,
      loadFailed,
      form,
      local,
      editorTitle,
      editorKeyHint,
      testText,
      profileHint,
      onAuthTypeChange,
      setActive,
      edit,
      removeProfile,
      startNew,
      saveEditor,
      clearKey,
      cancelEdit,
      saveRecording,
      retry,
    }
  },
  template: `
    <section class="voice-settings" :aria-busy="local.busy">
      <p class="voice-settings-note">{{ tr('settings.intro', { shortcut: SHORTCUT }) }}</p>
      <p v-if="loadFailed" class="voice-settings-error" role="alert">
        <span>{{ tr('settings.loadFailed') }}</span>
        <ActionButton size="sm" @click="retry">{{ tr('common.retry') }}</ActionButton>
      </p>
      <p v-else-if="!loaded" class="voice-settings-note" role="status">{{ tr('settings.loading') }}</p>
      <template v-else>
        <p v-if="local.error" class="voice-settings-error" role="alert">{{ local.error }}</p>
        <SettingsGroup :title="tr('settings.services')" :description="tr('settings.servicesHint')">
          <SettingsRow
            v-for="p in profiles"
            :key="p.id"
            :title="p.name + (p.id === activeId ? ' · ' + tr('settings.active') : '')"
            :hint="profileHint(p)"
          >
            <div class="voice-settings-actions">
              <ActionButton v-if="p.id !== activeId" size="sm" :disabled="local.busy" @click="setActive(p.id)">{{ tr('settings.makeActive') }}</ActionButton>
              <ActionButton size="sm" :disabled="local.busy" @click="edit(p)">{{ tr('common.edit') }}</ActionButton>
              <ActionButton size="sm" variant="danger" :disabled="local.busy || profiles.length <= 1" @click="removeProfile(p)">{{ tr('common.delete') }}</ActionButton>
            </div>
          </SettingsRow>
          <SettingsRow :title="tr('settings.addProfile')" :hint="tr('settings.addProfileHint')">
            <div class="voice-settings-actions">
              <ActionButton size="sm" :disabled="local.busy" @click="startNew('deepseek')">{{ tr('settings.addDeepseek') }}</ActionButton>
              <ActionButton size="sm" :disabled="local.busy" @click="startNew('openai')">{{ tr('settings.addOpenai') }}</ActionButton>
              <ActionButton size="sm" :disabled="local.busy" @click="startNew('custom')">{{ tr('settings.addCustom') }}</ActionButton>
            </div>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup v-if="local.editor" :title="editorTitle" :description="tr('settings.editorHint')">
          <SettingsRow :title="tr('settings.name')" :hint="tr('settings.nameHint')">
            <input class="voice-field" :aria-label="tr('settings.name')" maxlength="60" v-model="local.editor.name">
          </SettingsRow>
          <SettingsRow :title="tr('settings.kind')" :hint="tr('settings.kindHint')">
            <select class="voice-field" :aria-label="tr('settings.kind')" v-model="local.editor.kind" :disabled="local.editor.existing">
              <option value="deepseek">{{ tr('kind.deepseek') }}</option>
              <option value="openai">{{ tr('kind.openai') }}</option>
              <option value="custom">{{ tr('kind.custom') }}</option>
            </select>
          </SettingsRow>
          <SettingsRow :title="tr('settings.baseUrl')" :hint="tr('settings.baseUrlHint')">
            <input class="voice-field" :aria-label="tr('settings.baseUrl')" spellcheck="false" v-model="local.editor.base_url">
          </SettingsRow>
          <SettingsRow :title="tr('settings.model')" :hint="tr('settings.modelHint')">
            <input class="voice-field" :aria-label="tr('settings.model')" spellcheck="false" v-model="local.editor.model">
          </SettingsRow>
          <SettingsRow :title="tr('settings.language')" :hint="tr('settings.languageHint')">
            <input class="voice-field voice-field-short" :aria-label="tr('settings.language')" spellcheck="false" v-model="local.editor.language">
          </SettingsRow>
          <SettingsRow :title="tr('settings.timeout')" :hint="tr('settings.timeoutHint')">
            <input class="voice-field voice-field-short" type="number" min="5" max="180" :aria-label="tr('settings.timeout')" v-model.number="local.editor.timeout_s">
          </SettingsRow>
          <SettingsRow :title="tr('settings.keyRequired')" :hint="tr('settings.keyRequiredHint')">
            <input type="checkbox" :aria-label="tr('settings.keyRequired')" v-model="local.editor.api_key_required">
          </SettingsRow>
          <SettingsRow :title="tr('settings.envName')" :hint="tr('settings.envNameHint')">
            <input class="voice-field" :aria-label="tr('settings.envName')" spellcheck="false" v-model="local.editor.api_key_env_text">
          </SettingsRow>
          <template v-if="local.editor.kind === 'custom'">
            <SettingsRow :title="tr('settings.custom')" :hint="tr('settings.customHint')">
              <div class="voice-settings-custom">
                <label class="voice-settings-mini">
                  <span>{{ tr('settings.authType') }}</span>
                  <select class="voice-field" :aria-label="tr('settings.authType')" v-model="local.editor.custom.auth_type" @change="onAuthTypeChange">
                    <option value="bearer">bearer</option>
                    <option value="header">header</option>
                    <option value="query">query</option>
                    <option value="none">none</option>
                  </select>
                </label>
                <label class="voice-settings-mini">
                  <span>{{ tr('settings.authName') }}</span>
                  <input class="voice-field" spellcheck="false" v-model="local.editor.custom.auth_name">
                </label>
                <label class="voice-settings-mini">
                  <span>{{ tr('settings.authPrefix') }}</span>
                  <input class="voice-field" spellcheck="false" v-model="local.editor.custom.auth_prefix">
                </label>
                <label class="voice-settings-mini">
                  <span>{{ tr('settings.bodyType') }}</span>
                  <select class="voice-field" v-model="local.editor.custom.body_type">
                    <option value="multipart">multipart</option>
                    <option value="json">json</option>
                  </select>
                </label>
                <label class="voice-settings-mini">
                  <span>{{ tr('settings.fileField') }}</span>
                  <input class="voice-field" spellcheck="false" v-model="local.editor.custom.file_field">
                </label>
                <label class="voice-settings-mini">
                  <span>{{ tr('settings.modelField') }}</span>
                  <input class="voice-field" spellcheck="false" v-model="local.editor.custom.model_field">
                </label>
                <label class="voice-settings-mini">
                  <span>{{ tr('settings.languageField') }}</span>
                  <input class="voice-field" spellcheck="false" v-model="local.editor.custom.language_field">
                </label>
                <label class="voice-settings-mini">
                  <span>{{ tr('settings.responsePath') }}</span>
                  <input class="voice-field" spellcheck="false" v-model="local.editor.custom.response_text_path">
                </label>
              </div>
            </SettingsRow>
            <SettingsRow :title="tr('settings.extraFields')" :hint="tr('settings.extraFieldsHint')">
              <textarea class="voice-field voice-field-area" rows="2" spellcheck="false" :aria-label="tr('settings.extraFields')" v-model="local.editor.custom.extra_fields_text"></textarea>
            </SettingsRow>
          </template>
          <SettingsRow :title="tr('settings.apiKey')" :hint="editorKeyHint">
            <div class="voice-settings-actions">
              <input class="voice-field" type="password" autocomplete="new-password" :aria-label="tr('settings.apiKey')" :placeholder="local.editor.key_present ? tr('settings.keyKeep') : tr('settings.keyPlaceholder')" v-model="local.editor.key">
              <ActionButton v-if="local.editor.key_present && local.editor.id" size="sm" variant="danger" :disabled="local.busy" @click="clearKey">{{ tr('settings.clearKey') }}</ActionButton>
            </div>
          </SettingsRow>
          <SettingsRow :title="tr('settings.action')">
            <div class="voice-settings-actions">
              <ActionButton variant="primary" :disabled="local.busy" @click="saveEditor(false)">{{ local.busy ? tr('common.saving') : tr('settings.saveProfile') }}</ActionButton>
              <ActionButton :disabled="local.busy" @click="saveEditor(true)">{{ local.busy ? tr('common.testing') : tr('settings.saveTest') }}</ActionButton>
              <ActionButton :disabled="local.busy" @click="cancelEdit">{{ tr('common.cancel') }}</ActionButton>
            </div>
          </SettingsRow>
          <p v-if="local.editorError" class="voice-settings-error" role="alert">{{ local.editorError }}</p>
          <p v-if="testText" class="voice-settings-result" :class="local.test && local.test.ok ? 'is-ok' : 'is-error'" role="status">{{ testText }}</p>
        </SettingsGroup>

        <SettingsGroup :title="tr('settings.recording')" :description="tr('settings.recordingHint')">
          <SettingsRow :title="tr('settings.maxSeconds')" :hint="tr('settings.maxSecondsHint')">
            <input class="voice-field voice-field-short" type="number" min="5" max="120" step="5" :aria-label="tr('settings.maxSeconds')" v-model.number="form.max_seconds" @input="local.settingsDirty = true">
          </SettingsRow>
          <SettingsRow :title="tr('settings.autoStop')" :hint="tr('settings.autoStopHint')">
            <input type="checkbox" :aria-label="tr('settings.autoStop')" v-model="form.auto_stop" @change="local.settingsDirty = true">
          </SettingsRow>
          <SettingsRow :title="tr('settings.silenceMs')" :hint="tr('settings.silenceMsHint')">
            <input class="voice-field voice-field-short" type="number" min="400" max="5000" step="100" :aria-label="tr('settings.silenceMs')" v-model.number="form.silence_ms" :disabled="!form.auto_stop" @input="local.settingsDirty = true">
          </SettingsRow>
          <SettingsRow :title="tr('settings.trailingSpace')" :hint="tr('settings.trailingSpaceHint')">
            <input type="checkbox" :aria-label="tr('settings.trailingSpace')" v-model="form.trailing_space" @change="local.settingsDirty = true">
          </SettingsRow>
          <SettingsRow :title="tr('settings.saveRecording')">
            <ActionButton variant="primary" :disabled="local.busy" @click="saveRecording">{{ local.busy ? tr('common.saving') : tr('common.save') }}</ActionButton>
          </SettingsRow>
        </SettingsGroup>
      </template>
    </section>
  `,
}

export default defineExtension((kt) => {
  host = kt

  kt.registerAction(ACTION_ID, async (context) => {
    showHud()
    if (state.phase === "recording") {
      await stopRecording("user")
      return
    }
    if (state.phase === "requesting") return
    if (state.phase === "transcribing") {
      notify(tr("notify.transcribingBusy"), "info")
      return
    }
    if (!(await ensureReadyBeforeRecord())) return
    const button = lastActionButton?.isConnected ? lastActionButton : findActionButton()
    const origin = snapshotOrigin(context, button)
    await startRecording(origin)
  })

  kt.registerOverlay(HUD_ID, VoiceHud)
  kt.registerStatusItem(STATUS_ID, VoiceStatusItem, { side: "right", maxWidth: 140 })
  kt.registerCommand(COMMAND_ID, () => toggleRecording())
  kt.registerSettingsSection("settings", VoiceSettingsSection)

  window.addEventListener("keydown", onGlobalKeydown, true)
  document.addEventListener("pointerdown", onDocumentPointerDown, true)

  kt.onDispose(() => {
    startToken += 1
    if (tickTimer) {
      clearInterval(tickTimer)
      tickTimer = null
    }
    if (capture) {
      const target = capture
      capture = null
      target.active = false
      teardownCapture(target)
    }
    cancelTranscribeQuietly()
    window.removeEventListener("keydown", onGlobalKeydown, true)
    document.removeEventListener("pointerdown", onDocumentPointerDown, true)
    lastActionButton = null
    host = null
  })
})

function cancelTranscribeQuietly() {
  const controller = transcribeController
  transcribeController = null
  try {
    controller?.abort()
  } catch {}
}
