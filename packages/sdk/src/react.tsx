import * as React from "react"
import { createPortal } from "react-dom"
import { createRoot, type Root } from "react-dom/client"
import { flushSync } from "react-dom"
import {
  Check as CheckIcon,
  LoaderCircle as LoaderCircleIcon,
  Mic as MicIcon,
  RotateCcw as RotateCcwIcon,
  Trash2 as Trash2Icon,
  BotMessageSquare as BotMessageSquareIcon,
  CheckCheck as CheckCheckIcon,
  X as XIcon
} from "lucide-react"
import {
  annotationFromAreaSelection,
  captureScreenshotRegion,
  collectAreaSelection,
  collectElementContext,
  collectTextSelectionAnchor,
  deepElementFromPoint,
  reduceAgentMarkEvents,
  partitionAgentMarks,
  attributeNoteReadToken,
  reconcileReadReceipt,
  planAgentMarkReads,
  agentMarkReadStorageKey,
  agentMarkOf,
  normalizeAgentMarkEvent,
  AGENT_NOTE_ATTRIBUTE,
  isMarkAnchored,
  resolveAgentMarkAnchor,
  markAttributes,
  markAttributeName,
  normalizeShowEvent,
  DEFAULT_SHOW_EVENTS_PATH,
  readRuntimeConfig,
  screenshotAnnotationFromDraft,
  screenshotCaptureScale,
  screenshotPointFromViewport,
  screenshotRectFromViewport,
  resolveAnchor,
  showEventsUrl,
  showEventsStreamUrl,
  showEventsStreamTransport,
  subscribeShowEvents,
  submitAgentMark,
  submitAnnotation,
  submitIntent,
  submitShowEvent,
  type AreaSelectionResult,
  type AgentMark,
  type AgentMarkSubmitOptions,
  type AnnotationSubmitOptions,
  type HumanIntentPayload,
  type IntentSubmitOptions,
  type AnnotationControlState,
  type AnnotationMode,
  type MarkAnchorRect,
  type RuntimeConfig,
  type ShowAnchor,
  type ShowAnnotationIntent,
  type SubmitShowEventOptions,
  type ShowAnnotation,
  type ScreenshotAnnotationItem,
  type ShowClientOptions,
  type ShowEvent,
  type ShowEventInput,
  type ReducedAgentMark
} from "./index.js"
import {
  APPROVE_INTENT,
  attachAnnotationWindowApi,
  canSubmitAnnotation,
  connectAnnotationHostBridge,
  createAnnotationController,
  fetchAnnotationAccess,
  isBatchControlNewer,
  isLiveControlEvent,
  resolveWriteToken,
  safeLocalStorage,
  resolveFabVisibility,
  readStoredFabVisibility,
  writeStoredFabVisibility,
  fabHideOptions,
  fabVisibilityForDevice,
  isFabHidden,
  formatFabShortcut,
  formatMarkUrl,
  toggleFabVisibilityByShortcut,
  withParenthetical,
  stripFabParamsFromUrl,
  retainFabToastForSession,
  activeFabToast,
  copyRestoreLink,
  toastDwellMs,
  settledCopyState,
  mergeCopyState,
  deadlineRetiresToast,
  isComposingKey,
  shouldSubmitAnnotationOnKeyDown,
  shouldToggleFabShortcut,
  readStoredFloatPlacement,
  writeStoredFloatPlacement,
  snapToNearestEdge,
  exceedsDragThreshold,
  type FabHideTarget,
  type FabVisibility,
  type ToastCopyState,
  type FloatPosition,
  type FloatPlacement,
  type AnnotationController,
  type AnnotationHost,
  type AnnotationModeStorage
} from "./annotation-control.js"
import {
  AnnotationVoiceError,
  annotationVoiceSnapshot,
  insertAnnotationVoiceTranscript,
  type AnnotationVoiceAdapter,
  type AnnotationVoiceErrorCode,
  type AnnotationVoiceSession,
  type AnnotationVoiceSnapshot
} from "./annotation-voice.js"

export type AgentMarkSubmitResult = Awaited<ReturnType<typeof submitShowEvent>>

export type ShowSessionContextValue = {
  config: RuntimeConfig
  events: ShowEvent[]
  connected: boolean
  error: Error | null
  lastEventId?: string
  submitEvent(event: ShowEventInput | ShowEvent, options?: SubmitShowEventOptions): Promise<unknown>
  submitIntent(payload: HumanIntentPayload, options?: IntentSubmitOptions): Promise<unknown>
  submitAnnotation(annotation: ShowAnnotation, options?: AnnotationSubmitOptions): Promise<unknown>
  refresh(): Promise<void>
}

export type ShowSessionProviderProps = ShowClientOptions & {
  sessionId?: string
  children: React.ReactNode
  initialEvents?: ShowEvent[]
  autoConnect?: boolean
  onEvent?: (event: ShowEvent) => void
  onError?: (error: Error) => void
}

export type ShowAgentMarkProps = {
  id: string
  scope?: string
  children: React.ReactNode
}

export type AgentMarkFormProps = AgentMarkSubmitOptions & {
  target: string
  scope?: string
  placeholder?: string
  onSubmitted?: (mark: AgentMark, result: AgentMarkSubmitResult) => void
}

export type IntentField =
  | { name: string; label?: string; type?: "text" | "textarea"; placeholder?: string; required?: boolean; defaultValue?: string }
  | { name: string; label?: string; type: "select"; options: Array<{ label: string; value: string }>; required?: boolean; defaultValue?: string }

export type IntentFormProps = IntentSubmitOptions & {
  scope?: string
  component?: string
  intent?: string
  fields?: IntentField[]
  submitLabel?: string
  clearOnSubmit?: boolean
  anchor?: ShowAnchor
  onSubmitted?: (payload: HumanIntentPayload, result: unknown) => void
}

export type ChoiceGroupOption = {
  label: string
  value: string
  description?: string
}

export type ChoiceGroupProps = IntentSubmitOptions & {
  scope?: string
  component?: string
  intent?: string
  name?: string
  options: ChoiceGroupOption[]
  anchor?: ShowAnchor
  onSubmitted?: (payload: HumanIntentPayload, result: unknown) => void
}

export type DecisionRequestProps = ChoiceGroupProps & {
  question?: string
}

export type ApprovalRequestProps = Omit<ChoiceGroupProps, "options"> & {
  approveLabel?: string
  rejectLabel?: string
}

export type ActionButtonProps = IntentSubmitOptions & {
  scope?: string
  component?: string
  intent?: string
  value?: unknown
  anchor?: ShowAnchor
  children: React.ReactNode
  onSubmitted?: (payload: HumanIntentPayload, result: unknown) => void
} & Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "value" | "onSubmit">

export type AnnotationOverlayMode = "idle" | "smart" | "screenshot"

/** One selectable comment intent chip. `label` is host-localizable (contract: zh defaults). */
export type AnnotationIntentOption = {
  intent: ShowAnnotationIntent | string
  label: string
}

/** Default intent chips: 评论/修改/疑问/批准 → comment/change/question/approve. */
export const DEFAULT_ANNOTATION_INTENTS: AnnotationIntentOption[] = [
  { intent: "comment", label: "评论" },
  { intent: "change", label: "修改" },
  { intent: "question", label: "疑问" },
  { intent: "approve", label: "批准" }
]

/** All overlay copy, exposed so a host can fully localize the chrome (zh defaults below). */
export type AnnotationOverlayLabels = {
  smart: string
  screenshot: string
  exit: string
  /** Tappable exit label used on touch devices (no hardware Esc). */
  exitShort: string
  annotating: string
  smartHint: string
  screenshotHint: string
  send: string
  cancel: string
  retake: string
  addComment: string
  sendBatch: (count: number) => string
  screenshotTitle: (count: number) => string
  commentPlaceholder: string
  screenshotCommentPlaceholder: string
  selectedArea: string
  elementCount: (count: number) => string
  byElements: string
  byArea: string
  enterToSend: string
  // Optional so adding them is not a breaking change to the exported label type — hosts with a full
  // localization object keep compiling; the runtime always fills them from the (complete) defaults.
  /** Send-button label on the approve intent's one-tap fast path. */
  approve?: string
  /** Affordance to reveal the optional note field on the approve fast path. */
  addNote?: string
  /** One-line tip shown by the toolbar '?' affordance: what annotation DOES, nothing about recovery. */
  fabTip?: string
  /** Accessible name for the edge-handle grabber that restores the chrome. */
  restoreHandle?: string
  // The hide rows and their toasts are ADDITIVE pairs: a base action + the parenthetical recovery clause
  // the STATE names (composed by withParenthetical, selected by fabHideRowLabel / fabToastFor). A host
  // overriding one base sentence therefore keeps the platform behavior instead of freezing one platform's
  // wording. Each recovery TOKEN is computed in exactly one place — formatFabShortcut() for the key to
  // press, formatMarkUrl() for the whole restore link — and interpolated into the labels that name it,
  // so no clause hardcodes a device or a URL shape. Prose names the edge strip ONE way: 「侧边 / 细条」.
  /** '?' popup row for `hidden-key`: hide the chrome entirely, shortcut as the way back. */
  hideAction?: string
  /** Its recovery clause, given the detected shortcut ("Option+M" / "Alt+M"). */
  hideActionHint?: (shortcut: string) => string
  /** Touch-device '?' popup row: collapse the chrome to the thin edge strip. */
  hideToHandleAction?: string
  /** Its recovery clause. */
  hideToHandleHint?: string
  /** '?' popup row for `hidden-url`: hide everything, with no on-screen way back. */
  hideCompletelyAction?: string
  /**
   * Its recovery clause — a plain string, because the way back is a whole URL and a URL does not belong in a
   * menu row. The row promises the link; the toast raised at the moment of hiding delivers it.
   */
  hideCompletelyHint?: string
  /** Toast for `hidden-key` — repeats the row's own shortcut hint. */
  hiddenShortcutToast?: (shortcut: string) => string
  /** Toast after collapsing to the edge strip. */
  handleToast?: string
  /**
   * Toast for `hidden-url`. A plain string, not a URL template: the link is no longer punctuation inside a
   * sentence but a line of its own with a copy button on it, so this sentence's job is to explain the RULE
   * (what the flag is and where it goes) while the button hands over a link that already obeys it.
   */
  hiddenToast?: string
  /** Copy button on the `hidden-url` toast — the one gesture that gets the restore link off the screen. */
  copyLinkAction?: string
  /** What that button says once the link is on the clipboard. */
  copiedLabel?: string
  /** What that button says when the clipboard was unavailable and the link has to be selected by hand. */
  copyFailedLabel?: string
  /** Accessible name for the '?' help trigger, used when a host suppresses the visible tip copy. */
  helpTrigger?: string
  /** Start recording into the active annotation comment field. */
  voiceStart?: string
  /** Finish the current recording and begin transcription. */
  voiceStop?: string
  /** Cancel the current recording without transcribing it. */
  voiceCancel?: string
  /** Accessible label while the recording is being prepared or transcribed. */
  voiceProcessing?: string
  /** Retry transcription for the retained recording. */
  voiceRetry?: string
  /** Discard a retained failed recording. */
  voiceDiscard?: string
  voicePermissionFailed?: string
  voiceStartFailed?: string
  voiceFailed?: string
  voiceTimedOut?: string
  voiceUnavailable?: string
  voiceTooLarge?: string
  voiceEmpty?: string
  voiceDraftChanged?: string
  /** This account has not allowed voice input on the instance: where to turn it on. */
  voiceOff?: string
}

// Required<> so the built-in defaults must stay complete (every field, incl. the optional ones)
// even though the public/override type marks the newest fields optional.
export const DEFAULT_ANNOTATION_LABELS: Required<AnnotationOverlayLabels> = {
  smart: "Smart",
  screenshot: "截图",
  exit: "Esc 退出",
  exitShort: "退出",
  annotating: "标注模式",
  smartHint: "点选元素 · 选文字 · 框选区域",
  screenshotHint: "拖拽框选截图区域",
  send: "发送",
  cancel: "取消",
  retake: "重新截图",
  addComment: "添加评论",
  sendBatch: (count) => (count > 0 ? `发送 ${count} 条评论` : "发送评论"),
  screenshotTitle: (count) => (count ? `截图 1 · ${count} 条评论` : "截图 1"),
  commentPlaceholder: "写下你的反馈…",
  screenshotCommentPlaceholder: "点击截图内任意位置，添加下一条编号评论…",
  selectedArea: "选中区域",
  elementCount: (count) => `${count} 个元素`,
  byElements: "按元素",
  byArea: "按区域",
  enterToSend: "Enter 发送 · Esc 取消",
  approve: "批准",
  addNote: "添加备注",
  fabTip: "点选元素或截图，把意见直接发给 Agent",
  restoreHandle: "显示标注按钮",
  hideAction: "隐藏标注按钮",
  hideActionHint: (shortcut) => `按 ${shortcut} 恢复`,
  hideToHandleAction: "隐藏至侧边",
  hideToHandleHint: "轻点侧边细条恢复",
  hideCompletelyAction: "完全隐藏",
  // This is the one hide with neither a handle nor a shortcut behind it, so its way back has to be something
  // the reader can actually perform. Earlier rounds named a SUFFIX to type at the end of the address bar —
  // which on a `#/…` route lands inside the host's fragment, so making that instruction true required us to
  // go looking for our word in someone else's route. We no longer do, so we no longer ask: the row promises a
  // link and the toast hands over the whole thing (formatMarkUrl), with the flag already in its real query
  // position. Copying a link is one gesture; transcribing a suffix into the right segment is a skill.
  hideCompletelyHint: "隐藏后给出恢复链接",
  hiddenShortcutToast: (shortcut) => `已隐藏，按 ${shortcut} 恢复`,
  handleToast: "已收到侧边，轻点细条恢复",
  // Names the flag but gives no rule for POSITIONING it, and the difference is not fussiness. An earlier
  // round said "append ?mark to the URL", which is false on every hash-routed Show Page: on `…/p/abc#/route`
  // the appended flag lands inside the FRAGMENT, which belongs to the host's router and which this control
  // plane deliberately never reads, so the user follows the instruction exactly and the button does not come
  // back. Positioning the flag correctly means describing where the query ends and the fragment begins — a
  // paragraph, in a pill, on a phone — and any shorter version is wrong for one of the two URL shapes.
  //
  // So the sentence carries the part that survives being read once (the flag is called `mark`, and it lives
  // in the address) and the link underneath carries the part that has to be exact. formatMarkUrl already put
  // the flag in the real query position ahead of any fragment, and the copy button makes taking it the path
  // of least resistance — a correct address the user copies beats a rule they have to apply correctly.
  hiddenToast: "已完全隐藏。网址带上 mark 参数就能把按钮调回来，下面这条已经带好了",
  copyLinkAction: "复制链接",
  copiedLabel: "已复制",
  // Not decoration: without it a refused tap looks like it did nothing, and the user's actual next move —
  // select the link that is still on screen — never gets suggested. Paired with the `failed` dwell in
  // toastDwellMs, which gives that slower gesture its time back.
  copyFailedLabel: "请手动复制",
  helpTrigger: "帮助",
  voiceStart: "语音输入",
  voiceStop: "结束录音",
  voiceCancel: "取消录音",
  voiceProcessing: "正在整理语音",
  voiceRetry: "重试语音转写",
  voiceDiscard: "丢弃录音",
  voicePermissionFailed: "无法使用麦克风，请检查浏览器权限后重试。",
  voiceStartFailed: "当前浏览器无法启动语音录制，请刷新页面或更换支持的浏览器。",
  voiceFailed: "语音转写失败，录音已保留，可以重试。",
  voiceTimedOut: "语音转写超时，录音已保留，可以重试。",
  voiceUnavailable: "语音转写暂时不可用。",
  voiceTooLarge: "这段录音太大，无法转写。",
  voiceEmpty: "这段录音中没有检测到语音。",
  voiceDraftChanged: "标注文字已发生变化，录音已保留，可以重试。",
  voiceOff: "语音输入已关闭，可以在 Avibe 的设置 › 常规里开启。"
}

/**
 * The ONE place a host's partial label object becomes a complete one. Fills every field generically rather
 * than through a hand-maintained list of fallbacks: a plain `{...defaults, ...labels}` lets a host that
 * passes an explicit `undefined` (trivial to produce from a `Partial`) blank a label at runtime, and every
 * new optional field would otherwise need its own line here — the step that is silently forgotten, leaving
 * a blank button nobody notices. Downstream components take `Required<>` and never re-check.
 */
export function mergeAnnotationLabels(
  labels: Partial<AnnotationOverlayLabels> | undefined
): Required<AnnotationOverlayLabels> {
  const merged: Required<AnnotationOverlayLabels> = { ...DEFAULT_ANNOTATION_LABELS }
  for (const key of Object.keys(DEFAULT_ANNOTATION_LABELS) as Array<keyof AnnotationOverlayLabels>) {
    const override = labels?.[key]
    if (override !== undefined) (merged as Record<string, unknown>)[key] = override
  }
  // If a host localized `exit` but not `exitShort`, use their `exit` on touch too (avoid mixed languages
  // after upgrade); fall back to the built-in short label only when neither is provided.
  merged.exitShort = labels?.exitShort ?? labels?.exit ?? DEFAULT_ANNOTATION_LABELS.exitShort
  return merged
}

export type AnnotationOverlayProps = {
  /** Controlled on/off (from the control plane). Omit for uncontrolled use (internal FAB toggle). */
  enabled?: boolean
  /** Uncontrolled initial on/off when `enabled` is omitted. */
  defaultEnabled?: boolean
  /** Controlled capture mode. Omit for uncontrolled use. */
  mode?: AnnotationMode
  /** Uncontrolled initial mode when `mode` is omitted. */
  defaultMode?: AnnotationMode
  /** Whether writes are possible for the current viewer; false hides compose affordances. */
  available?: boolean
  /** Host layout: standalone shows FAB⇄toolbar; embedded shows the mode pill only. */
  host?: AnnotationHost
  scope?: string
  intents?: AnnotationIntentOption[]
  defaultIntent?: ShowAnnotationIntent | string
  severity?: string
  labels?: Partial<AnnotationOverlayLabels>
  /** Optional host voice adapter. Omit it to render the annotation fields without a mic. */
  voiceInput?: AnnotationVoiceAdapter
  onEnable?: (mode?: AnnotationMode) => void
  onDisable?: () => void
  onSetMode?: (mode: AnnotationMode) => void
  onSubmitted?: (annotation: ShowAnnotation, result: unknown) => void
}

export type AgentMarkLayerProps = {
  events?: ShowEvent[]
  scope?: string
  className?: string
  /** Escape hatch: a custom renderer keeps the pre-lifecycle simple layer (no bubbles/badge). */
  renderMark?: (event: ShowEvent, rect: MarkAnchorRect) => React.ReactNode
  /** Whether the viewer can post read receipts (canAnnotate). Default: inferred from a write token.
   *  Anonymous viewers (false) keep read state in localStorage only, never POST. */
  canAnnotate?: boolean
  /** Host mode — drives badge placement (clear the FAB in standalone; bottom-right free in embedded). */
  host?: AnnotationHost
}

type AssistantMarkLayerEvent = Extract<ShowEvent, { type: "assistant.mark.created" | "assistant.mark.updated" | "assistant.mark.resolved" }>

export type AnnotationMarkerTone = "human" | "assistant" | "resolved"
export type AnnotationMarkerVariant = "hover" | "selected" | "region"

export type AnnotationMarkerProps = {
  rect: MarkAnchorRect
  tone?: AnnotationMarkerTone
  variant?: AnnotationMarkerVariant
  /** Anchor chip text rendered above the box (e.g. the element label). */
  label?: string
  /** Corner badge content (a number or an icon); omit for a plain highlight box. */
  badge?: React.ReactNode
  children?: React.ReactNode
}

type AnnotationDraft = {
  kind: "smart"
  anchor: ShowAnchor
  rect: MarkAnchorRect
  label?: string
  selection?: AreaSelectionResult
  commentPoint?: { x: number; y: number }
}

type ScreenshotCommentDraft = ScreenshotAnnotationItem & {
  viewportPoint?: { x: number; y: number }
  viewportRect?: MarkAnchorRect
}

type ScreenshotDraft = {
  region: MarkAnchorRect
  capture?: Awaited<ReturnType<typeof captureScreenshotRegion>>
  items: ScreenshotCommentDraft[]
  pendingPoint?: { x: number; y: number }
  pendingRect?: MarkAnchorRect
}

const ShowSessionContext = React.createContext<ShowSessionContextValue | null>(null)

type SessionSource = {
  eventIds: Set<string>
  lastEventId?: string
}

type SessionSnapshot = {
  source: SessionSource
  events: ShowEvent[]
  connected: boolean
  error: Error | null
}

function sessionSnapshot(events: ShowEvent[]): SessionSnapshot {
  return {
    source: { eventIds: new Set(events.map((event) => event.id)), lastEventId: events.at(-1)?.id },
    events,
    connected: false,
    error: null
  }
}

export function ShowSessionProvider({
  sessionId,
  children,
  initialEvents = [],
  autoConnect = true,
  onEvent,
  onError,
  ...clientOptions
}: ShowSessionProviderProps) {
  const runtime = readRuntimeConfig()
  const documentUrl = globalThis.location?.href ?? "http://127.0.0.1/"
  const eventsUrl = new URL(showEventsUrl(clientOptions), documentUrl).href
  const streamUrl = new URL(showEventsStreamUrl(clientOptions), documentUrl).href
  const transport = showEventsStreamTransport(clientOptions)
  const locationSession = globalThis.location?.pathname.match(/\/show\/([^/]+)/)
  const defaultSessionId = runtime.sessionId ?? (locationSession ? decodeURIComponent(locationSession[1]) : undefined)
  const effectiveSessionId = sessionId ?? defaultSessionId
  const sourceKey = JSON.stringify([effectiveSessionId, eventsUrl, streamUrl, transport])
  const seed = React.useMemo(() => sessionSnapshot(initialEvents), [sourceKey])
  const [stored, setSnapshot] = React.useState(seed)
  // Present the new source immediately, but only replace stored state after
  // commit. An abandoned concurrent render must leave the live source intact.
  const snapshot = stored.source === seed.source ? stored : seed
  const { source: owner, events, connected, error } = snapshot
  const lastEventId = events.at(-1)?.id
  const currentSource = React.useRef<SessionSource | null>(null)
  const callbacks = React.useRef({ onEvent, onError })
  React.useLayoutEffect(() => {
    currentSource.current = owner
    setSnapshot((current) => current.source === owner ? current : seed)
  }, [owner, seed])
  // Suspense can disconnect layout effects while retaining subscriptions.
  // Release the owner with passive effects, just like the stream itself.
  // This precedes subscription cleanup, so Activity also clears connection
  // state when it closes passive effects without unmounting the Provider.
  React.useEffect(() => {
    currentSource.current = owner
    return () => {
      if (currentSource.current === owner) {
        currentSource.current = null
        setSnapshot((current) => current.source === owner ? { ...current, connected: false } : current)
      }
    }
  }, [owner])
  React.useLayoutEffect(() => {
    callbacks.current = { onEvent, onError }
  }, [onEvent, onError])

  // Capture targets and available defaults for retained operations. An absent
  // token keeps submitShowEvent's existing call-time runtime fallback.
  const basePath = new URL(clientOptions.basePath ?? runtime.basePath ?? "./", documentUrl).href
  const eventsPath = clientOptions.eventsPath ?? runtime.eventsPath ?? DEFAULT_SHOW_EVENTS_PATH
  const streamPath = clientOptions.streamPath ?? runtime.streamPath
  const writeToken = clientOptions.writeToken ?? runtime.writeToken
  const options = React.useMemo(
    () => ({ basePath, eventsPath, streamPath, eventStreamTransport: transport, writeToken, fetch: clientOptions.fetch, sessionId }),
    [basePath, eventsPath, streamPath, transport, writeToken, clientOptions.fetch, sessionId]
  )

  const appendEvent = React.useCallback((event: ShowEvent) => {
    if (currentSource.current !== owner || owner.eventIds.has(event.id)) return
    owner.eventIds.add(event.id)
    owner.lastEventId = event.id
    setSnapshot((current) => current.source === owner ? { ...current, events: [...current.events, event] } : current)
    callbacks.current.onEvent?.(event)
  }, [owner])

  const refresh = React.useCallback(async () => {
    const fetchImpl = options.fetch ?? fetch
    const response = await fetchImpl(showEventsUrl(options))
    if (!response.ok) {
      throw new Error(`Show events refresh failed: ${response.status} ${response.statusText}`)
    }
    const body = (await response.json()) as { events?: ShowEvent[] }
    if (currentSource.current !== owner) return
    const nextEvents = Array.isArray(body.events) ? body.events : []
    owner.eventIds = new Set(nextEvents.map((event) => event.id))
    owner.lastEventId = nextEvents.at(-1)?.id
    setSnapshot((current) => current.source === owner ? { ...current, events: nextEvents } : current)
  }, [options, owner])

  React.useEffect(() => {
    if (!autoConnect) return
    // Preserve the old non-browser/unsupported-WebView no-op only for SSE.
    // An advertised WS source does not depend on the EventSource API.
    if (typeof EventSource === "undefined" && transport !== "websocket-sse-v1") return
    let closed = false
    const active = () => !closed && currentSource.current === owner
    const source = subscribeShowEvents({ ...options, afterId: owner.lastEventId })
    source.onopen = () => {
      if (active()) setSnapshot((current) => active() && current.source === owner ? { ...current, connected: true } : current)
    }
    source.onerror = () => {
      if (active()) setSnapshot((current) => active() && current.source === owner ? { ...current, connected: false } : current)
    }
    source.addEventListener("show.event", (message) => {
      if (!active()) return
      try {
        appendEvent(JSON.parse((message as MessageEvent).data) as ShowEvent)
      } catch (parseError) {
        if (!active()) return
        const nextError = parseError instanceof Error ? parseError : new Error("Failed to parse Show event")
        setSnapshot((current) => current.source === owner ? { ...current, error: nextError } : current)
        callbacks.current.onError?.(nextError)
      }
    })
    return () => {
      closed = true
      source.close()
      if (currentSource.current === owner) {
        setSnapshot((current) => current.source === owner ? { ...current, connected: false } : current)
      }
    }
  }, [appendEvent, autoConnect, options, owner, transport])

  const submitEvent = React.useCallback(
    async (event: ShowEventInput | ShowEvent, submitOptions: SubmitShowEventOptions = {}) => {
      const mergedOptions = { ...options, ...submitOptions }
      const normalized = normalizeShowEvent(event, mergedOptions.sessionId)
      const result = await submitShowEvent(normalized, {
        ...mergedOptions,
        sessionId: mergedOptions.sessionId ?? normalized.sessionId ?? defaultSessionId
      })
      appendEvent(responseEventFromResult(result) ?? normalized)
      return result
    },
    [appendEvent, options, owner, defaultSessionId]
  )

  const value = React.useMemo<ShowSessionContextValue>(
    () => ({
      config: { ...clientOptions, sessionId },
      events,
      connected,
      error,
      lastEventId,
      submitEvent,
      submitIntent: (payload, intentOptions = {}) => submitEvent({ type: "human.intent.submitted", payload, anchor: intentOptions.anchor }, intentOptions),
      submitAnnotation: (annotation, annotationOptions = {}) =>
        submitEvent(
          {
            type: "human.annotation.created",
            annotation: {
              ...annotation,
              anchor: annotationOptions.anchor ?? annotation.anchor
            },
            anchor: annotationOptions.anchor ?? annotation.anchor
          },
          annotationOptions
        ),
      refresh
    }),
    [clientOptions.basePath, clientOptions.eventsPath, clientOptions.fetch, clientOptions.streamPath, clientOptions.eventStreamTransport, clientOptions.writeToken, connected, error, events, lastEventId, refresh, sessionId, submitEvent]
  )

  return <ShowSessionContext.Provider value={value}>{children}</ShowSessionContext.Provider>
}

export function useShowSession() {
  const value = React.useContext(ShowSessionContext)
  if (!value) {
    throw new Error("useShowSession must be used within ShowSessionProvider")
  }
  return value
}

export function useShowEvents() {
  return useShowSession().events
}

export function useSubmitIntent() {
  return useShowSession().submitIntent
}

export function useAnchors(scope?: string) {
  const registry = useMarkRegistry(scope)
  return React.useMemo(() => {
    return Array.from(registry.values())
  }, [registry])
}

export function useMarkRegistry(scope?: string) {
  const [version, setVersion] = React.useState(0)
  React.useEffect(() => {
    if (typeof document === "undefined") return
    const observer = new MutationObserver(() => setVersion((value) => value + 1))
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: scope ? [markAttributeName(scope)] : undefined })
    setVersion((value) => value + 1)
    return () => observer.disconnect()
  }, [scope])
  return React.useMemo(() => {
    void version
    const anchors = new Map<string, ShowAnchor>()
    if (typeof document === "undefined") return anchors
    const elements = scope
      ? Array.from(document.querySelectorAll(markAttributeSelector(scope)))
      : Array.from(document.querySelectorAll("*")).filter((element) =>
          Array.from(element.attributes).some((attr) => attr.name.startsWith("mark-"))
        )
    for (const element of elements) {
      const anchor = collectElementContext(element, { scope })
      if (anchor.mark) anchors.set(scope ? anchor.mark : `${anchor.scope ?? "default"}:${anchor.mark}`, anchor)
    }
    return anchors
  }, [scope, version])
}

export function ShowAgentMark({ id, scope, children }: ShowAgentMarkProps) {
  const attrs = markAttributes(id, scope)
  if (React.isValidElement(children) && typeof children.type === "string") {
    return React.cloneElement(children, attrs)
  }
  return (
    <span {...attrs} style={{ display: "contents" }}>
      {children}
    </span>
  )
}

export function AgentMarkForm({ target, scope, placeholder = "Write a mark...", onSubmitted, ...options }: AgentMarkFormProps) {
  const context = React.useContext(ShowSessionContext)
  const [body, setBody] = React.useState("")
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const nextMark = { target, scope, body }
    setSubmitting(true)
    setError(null)
    try {
      const response = context
        ? await context.submitEvent({ type: "assistant.mark.created", mark: nextMark, anchor: options.anchor }, options)
        : await submitAgentMark(nextMark, options)
      setBody("")
      onSubmitted?.(nextMark, response)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Failed to submit mark")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form data-show-form="agent-mark" onSubmit={onSubmit} style={formStyle}>
      <textarea value={body} placeholder={placeholder} onChange={(event) => setBody(event.target.value)} style={textareaStyle} />
      <button type="submit" disabled={submitting || !body.trim()} style={buttonStyle}>
        {submitting ? "Sending..." : "Send"}
      </button>
      {error ? <p role="alert" style={errorStyle}>{error}</p> : null}
    </form>
  )
}

export function IntentForm({ scope, component = "form", intent = "submit", fields, submitLabel = "Send", clearOnSubmit = true, anchor, onSubmitted, ...options }: IntentFormProps) {
  const context = React.useContext(ShowSessionContext)
  const [values, setValues] = React.useState<Record<string, string>>(() => initialFieldValues(fields))
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const formFields = fields?.length ? fields : [{ name: "comment", type: "textarea" as const, placeholder: "Write a response..." }]

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const payload: HumanIntentPayload = {
      id: undefined,
      scope,
      component,
      intent,
      values,
      value: values.value ?? values.choice,
      text: values.text,
      comment: values.comment,
      dispatch: true
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = context ? await context.submitIntent(payload, { ...options, anchor }) : await submitIntent(payload, { ...options, anchor })
      if (clearOnSubmit) setValues(initialFieldValues(fields))
      onSubmitted?.(payload, result)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Failed to submit")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <form data-show-form="intent" onSubmit={onSubmit} style={formStyle}>
      {formFields.map((field) => (
        <label key={field.name} style={labelStyle}>
          {field.label ? <span>{field.label}</span> : null}
          {field.type === "select" ? (
            <select
              name={field.name}
              required={field.required}
              value={values[field.name] ?? ""}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
              style={inputStyle}
            >
              <option value="" />
              {field.options.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </select>
          ) : field.type === "text" ? (
            <input
              name={field.name}
              required={field.required}
              placeholder={field.placeholder}
              value={values[field.name] ?? ""}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
              style={inputStyle}
            />
          ) : (
            <textarea
              name={field.name}
              required={field.required}
              placeholder={field.placeholder}
              value={values[field.name] ?? ""}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
              style={textareaStyle}
            />
          )}
        </label>
      ))}
      <button type="submit" disabled={submitting} style={buttonStyle}>{submitting ? "Sending..." : submitLabel}</button>
      {error ? <p role="alert" style={errorStyle}>{error}</p> : null}
    </form>
  )
}

export function ChoiceGroup({ scope, component = "choice-group", intent = "choose", name = "choice", options, anchor, onSubmitted, ...clientOptions }: ChoiceGroupProps) {
  const context = React.useContext(ShowSessionContext)
  const [submitting, setSubmitting] = React.useState<string | null>(null)
  const [error, setError] = React.useState<string | null>(null)

  async function choose(option: ChoiceGroupOption) {
    const payload: HumanIntentPayload = {
      scope,
      component,
      intent,
      value: option.value,
      values: { [name]: option.value },
      text: option.label,
      dispatch: true
    }
    setSubmitting(option.value)
    setError(null)
    try {
      const result = context ? await context.submitIntent(payload, { ...clientOptions, anchor }) : await submitIntent(payload, { ...clientOptions, anchor })
      onSubmitted?.(payload, result)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Failed to submit")
    } finally {
      setSubmitting(null)
    }
  }

  return (
    <div data-show-form="choice-group" style={choiceGroupStyle}>
      {options.map((option) => (
        <button key={option.value} type="button" disabled={submitting !== null} onClick={() => void choose(option)} style={choiceButtonStyle}>
          <strong>{option.label}</strong>
          {option.description ? <span>{option.description}</span> : null}
        </button>
      ))}
      {error ? <p role="alert" style={errorStyle}>{error}</p> : null}
    </div>
  )
}

export function DecisionRequest({ question, ...props }: DecisionRequestProps) {
  return (
    <section data-show-form="decision" style={formStyle}>
      {question ? <p style={{ margin: 0, fontWeight: 600 }}>{question}</p> : null}
      <ChoiceGroup {...props} component={props.component ?? "decision"} intent={props.intent ?? "answer"} />
    </section>
  )
}

export function ApprovalRequest({ approveLabel = "Approve", rejectLabel = "Reject", ...props }: ApprovalRequestProps) {
  return (
    <ChoiceGroup
      {...props}
      component={props.component ?? "approval"}
      intent={props.intent ?? "approve"}
      options={[
        { label: approveLabel, value: "approved" },
        { label: rejectLabel, value: "rejected" }
      ]}
    />
  )
}

export function ActionButton({
  scope,
  component = "button",
  intent = "action",
  value,
  anchor,
  children,
  onSubmitted,
  sessionId,
  basePath,
  eventsPath,
  streamPath,
  eventStreamTransport,
  writeToken,
  fetch: fetchImpl,
  ...buttonProps
}: ActionButtonProps) {
  const context = React.useContext(ShowSessionContext)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const submitOptions: IntentSubmitOptions = {
    ...(sessionId ? { sessionId } : {}),
    ...(basePath ? { basePath } : {}),
    ...(eventsPath ? { eventsPath } : {}),
    ...(streamPath ? { streamPath } : {}),
    ...(eventStreamTransport ? { eventStreamTransport } : {}),
    ...(writeToken ? { writeToken } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {})
  }
  async function click(event: React.MouseEvent<HTMLButtonElement>) {
    buttonProps.onClick?.(event)
    if (event.defaultPrevented) return
    const payload: HumanIntentPayload = {
      scope,
      component,
      intent,
      value,
      text: typeof children === "string" ? children : undefined,
      dispatch: true
    }
    setSubmitting(true)
    setError(null)
    try {
      const result = context ? await context.submitIntent(payload, { ...submitOptions, anchor }) : await submitIntent(payload, { ...submitOptions, anchor })
      onSubmitted?.(payload, result)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Failed to submit")
    } finally {
      setSubmitting(false)
    }
  }
  return (
    <>
      <button {...buttonProps} type={buttonProps.type ?? "button"} disabled={buttonProps.disabled || submitting} onClick={(event) => void click(event)}>
        {children}
      </button>
      {error ? <span role="alert" style={errorStyle}>{error}</span> : null}
    </>
  )
}

type AnnotationVoiceStatus = "idle" | "starting" | "recording" | "processing" | "failed"

type AnnotationVoiceTextareaProps = Omit<
  React.TextareaHTMLAttributes<HTMLTextAreaElement>,
  "onChange" | "value"
> & {
  value: string
  onValueChange: (value: string) => void
  voiceInput?: AnnotationVoiceAdapter
  labels: Required<AnnotationOverlayLabels>
  onVoiceBusyChange?: (busy: boolean) => void
}

export function annotationVoiceErrorLabel(
  code: AnnotationVoiceErrorCode,
  labels: Required<AnnotationOverlayLabels>
): string {
  if (code === "permission") return labels.voicePermissionFailed
  if (code === "start_failed") return labels.voiceStartFailed
  if (code === "timeout") return labels.voiceTimedOut
  if (code === "unavailable") return labels.voiceUnavailable
  if (code === "too_large") return labels.voiceTooLarge
  if (code === "empty") return labels.voiceEmpty
  if (code === "draft_changed") return labels.voiceDraftChanged
  if (code === "voice_off") return labels.voiceOff
  return labels.voiceFailed
}

const voiceBusy = (status: AnnotationVoiceStatus): boolean =>
  status === "starting" || status === "recording" || status === "processing"

export const annotationVoiceDiscardAvailable = (status: AnnotationVoiceStatus): boolean =>
  status === "recording" || status === "failed"

const recordingDuration = (seconds: number): string => {
  const minutes = Math.floor(seconds / 60)
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`
}

/** One controlled annotation textarea with a host-injected voice capability. */
function AnnotationVoiceTextarea({
  value,
  onValueChange,
  voiceInput,
  labels,
  onVoiceBusyChange,
  disabled,
  readOnly,
  style,
  ...textareaProps
}: AnnotationVoiceTextareaProps) {
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null)
  const valueRef = React.useRef(value)
  const operationRef = React.useRef(0)
  const recordingRef = React.useRef<AnnotationVoiceSession | null>(null)
  const retainedSessionRef = React.useRef<AnnotationVoiceSession | null>(null)
  const retainedTranscriptRef = React.useRef<string | null>(null)
  const pendingSnapshotRef = React.useRef<AnnotationVoiceSnapshot | null>(null)
  const requestRef = React.useRef<AbortController | null>(null)
  const timerRef = React.useRef<ReturnType<typeof setInterval> | null>(null)
  const [available, setAvailable] = React.useState<boolean | null>(voiceInput ? null : false)
  const [status, setStatus] = React.useState<AnnotationVoiceStatus>("idle")
  const [errorCode, setErrorCode] = React.useState<AnnotationVoiceErrorCode | null>(null)
  const [recordingSeconds, setRecordingSeconds] = React.useState(0)
  const [preview, setPreview] = React.useState("")
  valueRef.current = value

  const clearTimer = React.useCallback(() => {
    if (timerRef.current === null) return
    clearInterval(timerRef.current)
    timerRef.current = null
  }, [])

  const captureSnapshot = React.useCallback((): AnnotationVoiceSnapshot => {
    const textarea = textareaRef.current
    const start = textarea?.selectionStart ?? valueRef.current.length
    const end = textarea?.selectionEnd ?? start
    return annotationVoiceSnapshot(valueRef.current, start, end)
  }, [])

  React.useEffect(() => {
    if (!voiceInput) {
      setAvailable(false)
      return
    }
    let cancelled = false
    setAvailable(null)
    void voiceInput.isAvailable().then(
      (next) => {
        if (!cancelled) setAvailable(next)
      },
      () => {
        if (!cancelled) setAvailable(false)
      }
    )
    return () => {
      cancelled = true
    }
  }, [voiceInput])

  const busy = voiceBusy(status)
  React.useEffect(() => {
    onVoiceBusyChange?.(busy)
  }, [busy, onVoiceBusyChange])

  React.useEffect(() => () => {
    operationRef.current += 1
    clearTimer()
    recordingRef.current?.abort()
    recordingRef.current = null
    retainedSessionRef.current?.abort()
    retainedSessionRef.current = null
    retainedTranscriptRef.current = null
    requestRef.current?.abort()
    requestRef.current = null
    onVoiceBusyChange?.(false)
  }, [clearTimer, onVoiceBusyChange])

  const restoreSelection = React.useCallback((start: number, end: number) => {
    globalThis.requestAnimationFrame?.(() => {
      textareaRef.current?.focus()
      textareaRef.current?.setSelectionRange(start, end)
    })
  }, [])

  const commitTranscript = React.useCallback((
    transcript: string,
    snapshot: AnnotationVoiceSnapshot,
    operation: number
  ): boolean => {
    if (operationRef.current !== operation) return false
    const insertion = insertAnnotationVoiceTranscript(valueRef.current, snapshot, transcript)
    if (!insertion.ok) {
      retainedTranscriptRef.current = insertion.code === "draft_changed" ? transcript : null
      retainedSessionRef.current = null
      setStatus(insertion.code === "draft_changed" ? "failed" : "idle")
      setErrorCode(insertion.code)
      return false
    }
    retainedTranscriptRef.current = null
    retainedSessionRef.current = null
    setStatus("idle")
    setErrorCode(null)
    setPreview("")
    onValueChange(insertion.text)
    restoreSelection(insertion.start, insertion.end)
    return true
  }, [onValueChange, restoreSelection])

  const processResult = React.useCallback(async (
    result: Promise<string>,
    session: AnnotationVoiceSession,
    snapshot: AnnotationVoiceSnapshot,
    operation: number
  ) => {
    if (operationRef.current !== operation) return
    clearTimer()
    setStatus("processing")
    setErrorCode(null)
    try {
      const transcript = await result
      if (operationRef.current !== operation) return
      recordingRef.current = null
      commitTranscript(transcript, snapshot, operation)
    } catch (error) {
      if (operationRef.current !== operation || requestRef.current?.signal.aborted) return
      recordingRef.current = null
      const code = error instanceof AnnotationVoiceError ? error.code : "failed"
      const retryable = error instanceof AnnotationVoiceError && error.retryable
      retainedSessionRef.current = retryable ? session : null
      retainedTranscriptRef.current = null
      setStatus(retryable ? "failed" : "idle")
      setErrorCode(code)
    }
  }, [clearTimer, commitTranscript])

  const beginRecording = React.useCallback(async () => {
    if (!voiceInput || available !== true || disabled || voiceBusy(status)) return
    const operation = ++operationRef.current
    const snapshot = pendingSnapshotRef.current ?? captureSnapshot()
    pendingSnapshotRef.current = null
    retainedSessionRef.current?.abort()
    retainedSessionRef.current = null
    retainedTranscriptRef.current = null
    setPreview("")
    setErrorCode(null)
    setStatus("starting")
    const controller = new AbortController()
    requestRef.current?.abort()
    requestRef.current = controller
    try {
      const recording = await voiceInput.start({
        before: snapshot.before,
        after: snapshot.after,
        signal: controller.signal,
        onPreview: (text) => {
          if (operationRef.current === operation) setPreview(text)
        }
      })
      if (operationRef.current !== operation) {
        recording.abort()
        return
      }
      recordingRef.current = recording
      setRecordingSeconds(0)
      setStatus("recording")
      const startedAt = Date.now()
      timerRef.current = setInterval(() => {
        setRecordingSeconds(Math.floor((Date.now() - startedAt) / 1000))
      }, 1000)
      void recording.done.then(
        (transcript) => {
          if (operationRef.current !== operation || recordingRef.current !== recording) return
          void processResult(Promise.resolve(transcript), recording, snapshot, operation)
        },
        (error) => {
          if (operationRef.current !== operation || recordingRef.current !== recording) return
          void processResult(Promise.reject(error), recording, snapshot, operation)
        }
      )
    } catch (error) {
      if (operationRef.current !== operation || controller.signal.aborted) return
      clearTimer()
      setStatus("idle")
      setErrorCode(error instanceof AnnotationVoiceError ? error.code : "start_failed")
    }
  }, [available, captureSnapshot, clearTimer, disabled, processResult, status, voiceInput])

  const finishRecording = React.useCallback(() => {
    const recording = recordingRef.current
    if (!recording || status !== "recording") return
    clearTimer()
    setStatus("processing")
    recording.stop()
  }, [clearTimer, status])

  const retry = React.useCallback(() => {
    if (disabled) return
    const operation = ++operationRef.current
    const snapshot = pendingSnapshotRef.current ?? captureSnapshot()
    pendingSnapshotRef.current = null
    const transcript = retainedTranscriptRef.current
    if (transcript) {
      commitTranscript(transcript, snapshot, operation)
      return
    }
    const session = retainedSessionRef.current
    if (!session) return
    setPreview("")
    void processResult(session.retry({ before: snapshot.before, after: snapshot.after }), session, snapshot, operation)
  }, [captureSnapshot, commitTranscript, disabled, processResult])

  const discard = React.useCallback(() => {
    operationRef.current += 1
    clearTimer()
    recordingRef.current?.abort()
    recordingRef.current = null
    retainedSessionRef.current?.abort()
    retainedSessionRef.current = null
    retainedTranscriptRef.current = null
    requestRef.current?.abort()
    requestRef.current = null
    pendingSnapshotRef.current = null
    setStatus("idle")
    setErrorCode(null)
    setPreview("")
  }, [clearTimer])

  const rememberSelection = () => {
    pendingSnapshotRef.current = captureSnapshot()
  }
  const controlDisabled = Boolean(disabled) || available !== true
  const discardAvailable = annotationVoiceDiscardAvailable(status)
  const discardLabel = status === "recording" ? labels.voiceCancel : labels.voiceDiscard

  return (
    <div style={voiceFieldStackStyle}>
      <div style={voiceFieldStyle}>
        <textarea
          {...textareaProps}
          ref={textareaRef}
          value={value}
          disabled={disabled}
          readOnly={readOnly || busy}
          onChange={(event) => onValueChange(event.target.value)}
          style={{
            ...style,
            ...(voiceInput ? { paddingRight: status === "recording" ? 132 : 92 } : undefined)
          }}
        />
        {voiceInput && available === true ? (
          <div style={voiceControlsStyle}>
            {status === "recording" ? (
              <span aria-hidden style={voiceDurationStyle}>{recordingDuration(recordingSeconds)}</span>
            ) : null}
            {status === "failed" ? (
              <button
                type="button"
                aria-label={labels.voiceRetry}
                title={labels.voiceRetry}
                disabled={Boolean(disabled)}
                onPointerDown={rememberSelection}
                onClick={retry}
                style={voiceButtonStyle}
              >
                <RotateCcwIcon size={15} aria-hidden />
              </button>
            ) : status === "recording" ? (
              <button
                type="button"
                aria-label={labels.voiceStop}
                title={labels.voiceStop}
                onClick={finishRecording}
                style={voiceRecordingButtonStyle}
              >
                <CheckIcon size={17} strokeWidth={2.5} aria-hidden />
              </button>
            ) : status === "starting" || status === "processing" ? (
              <button
                type="button"
                aria-label={labels.voiceProcessing}
                title={labels.voiceProcessing}
                disabled
                style={disabledButtonStyle(voiceButtonStyle, true)}
              >
                <LoaderCircleIcon size={16} aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                aria-label={labels.voiceStart}
                title={labels.voiceStart}
                disabled={controlDisabled}
                onPointerDown={rememberSelection}
                onClick={() => void beginRecording()}
                style={disabledButtonStyle(voiceButtonStyle, controlDisabled)}
              >
                <MicIcon size={16} aria-hidden />
              </button>
            )}
            {discardAvailable ? (
              <button
                type="button"
                aria-label={discardLabel}
                title={discardLabel}
                onClick={discard}
                style={voiceDiscardButtonStyle}
              >
                <Trash2Icon size={16} aria-hidden />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {preview && (status === "recording" || status === "processing") ? (
        <p aria-live="polite" style={voicePreviewStyle}>{preview}</p>
      ) : null}
      {errorCode && errorCode !== "cancelled" ? (
        <p role="alert" style={overlayErrorStyle}>{annotationVoiceErrorLabel(errorCode, labels)}</p>
      ) : null}
    </div>
  )
}

export function AnnotationOverlay({
  enabled: enabledProp,
  defaultEnabled = false,
  mode: modeProp,
  defaultMode = "smart",
  available = true,
  host = "standalone",
  scope,
  intents,
  defaultIntent,
  severity = "suggestion",
  labels,
  voiceInput,
  onEnable,
  onDisable,
  onSetMode,
  onSubmitted
}: AnnotationOverlayProps) {
  const context = React.useContext(ShowSessionContext)
  const copy = React.useMemo(() => mergeAnnotationLabels(labels), [labels])
  const intentOptions = intents ?? DEFAULT_ANNOTATION_INTENTS
  // Controlled when `enabled`/`mode` are supplied (the control-plane wrapper); otherwise uncontrolled
  // with internal state so a direct `<AnnotationOverlay />` consumer can still toggle via the FAB.
  const [internalEnabled, setInternalEnabled] = React.useState(defaultEnabled)
  const [internalMode, setInternalMode] = React.useState<AnnotationMode>(defaultMode)
  const isEnabledControlled = enabledProp !== undefined
  const isModeControlled = modeProp !== undefined
  const enabled = isEnabledControlled ? enabledProp : internalEnabled
  const mode = isModeControlled ? modeProp : internalMode
  const enable = React.useCallback((next?: AnnotationMode) => {
    if (!isEnabledControlled) setInternalEnabled(true)
    if (next && !isModeControlled) setInternalMode(next)
    onEnable?.(next)
  }, [isEnabledControlled, isModeControlled, onEnable])
  const disable = React.useCallback(() => {
    if (!isEnabledControlled) setInternalEnabled(false)
    onDisable?.()
  }, [isEnabledControlled, onDisable])
  const changeMode = React.useCallback((next: AnnotationMode) => {
    if (!isModeControlled) setInternalMode(next)
    onSetMode?.(next)
  }, [isModeControlled, onSetMode])
  // "Active" == the overlay can capture: enabled AND the viewer may write. Anonymous public
  // visitors (available === false) see markers only, never a capture surface.
  const active = enabled && available
  const cramped = useCrampedLayout()
  const touchInput = useTouchInput()
  const [selectedIntent, setSelectedIntent] = React.useState<ShowAnnotationIntent | string>(
    defaultIntent ?? intentOptions[0]?.intent ?? "comment"
  )
  // On the approve fast path the comment box is hidden by default (one-tap approve); this reveals the
  // optional note field. Reset only when the intent actually CHANGES — re-clicking the already-active
  // chip must not collapse an open note (which would then be submitted as empty text, #725).
  const [noteExpanded, setNoteExpanded] = React.useState(false)
  const selectIntent = React.useCallback((intent: string) => {
    if (intent === selectedIntent) return
    setSelectedIntent(intent)
    setNoteExpanded(false)
  }, [selectedIntent])
  // Focus target for the collapsed approve card (no textarea to autofocus) — keeps focus in the overlay.
  const approveSendRef = React.useRef<HTMLButtonElement | null>(null)
  const [hover, setHover] = React.useState<{ rect: MarkAnchorRect; label?: string } | null>(null)
  const [draft, setDraft] = React.useState<AnnotationDraft | null>(null)
  const [screenshotDraft, setScreenshotDraft] = React.useState<ScreenshotDraft | null>(null)
  const [comment, setComment] = React.useState("")
  const [screenshotComment, setScreenshotComment] = React.useState("")
  const [smartVoiceBusy, setSmartVoiceBusy] = React.useState(false)
  const [screenshotVoiceBusy, setScreenshotVoiceBusy] = React.useState(false)
  const [drag, setDrag] = React.useState<{ purpose: "smart-area" | "screenshot-region" | "screenshot-item"; startX: number; startY: number; rect: MarkAnchorRect } | null>(null)
  const [submitting, setSubmitting] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const dragRef = React.useRef(drag)
  const smartDragStartRef = React.useRef<{ x: number; y: number; allowArea: boolean } | null>(null)
  const suppressNextClickRef = React.useRef(false)
  const screenshotItemSequenceRef = React.useRef(0)
  const screenshotCaptureTokenRef = React.useRef(0)
  const activeRef = React.useRef(active)
  const modeRef = React.useRef(mode)
  activeRef.current = active
  modeRef.current = mode

  React.useEffect(() => {
    dragRef.current = drag
  }, [drag])

  // Clear all transient annotation state whenever the overlay turns off (or loses write access) or
  // the capture mode switches, so the page returns to exactly its pre-annotation state (§6).
  React.useEffect(() => {
    setDraft(null)
    resetScreenshotState()
    setComment("")
    setDrag(null)
    setHover(null)
    smartDragStartRef.current = null
    suppressNextClickRef.current = false
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetScreenshotState is a stable local
  }, [enabled, mode, available])

  // Page-scroll locks (see usePageScrollLock), each released automatically when its condition clears.
  //  • Screenshot framing — TOUCH-ONLY: a mouse drag never scrolls the page, and locking body/html
  //    overflow on a classic-scrollbar desktop would reflow the page before the user frames, so the
  //    capture would differ from what they saw (#408). The scoped touchmove guard cancels touch scroll
  //    starting inside the capture surface so a region drag draws instead of scrolling (§7, #242).
  usePageScrollLock(active && mode === "screenshot" && touchInput, "[data-show-annotation-capture]")
  //  • Smart comment card open — ALL input types: the selection box uses viewport coords, so page
  //    scroll under an open card drifts the highlight off the element. Released on card
  //    close/submit/cancel/Esc/退出 (each clears `draft`). Submitted annotations leave no persistent
  //    marker, so draft-time locking fully covers it — no follow-the-element tracking needed.
  usePageScrollLock(active && Boolean(draft))

  // Collapsed approve card has no textarea to autofocus; focus the primary (批准) button so keyboard
  // stays inside the overlay — CommentSurface only guards keys that originate inside the card (#732).
  React.useEffect(() => {
    if (Boolean(draft) && selectedIntent === APPROVE_INTENT && !noteExpanded) {
      approveSendRef.current?.focus()
    }
  }, [draft, selectedIntent, noteExpanded])

  React.useEffect(() => {
    if (!active || mode !== "smart" || draft) {
      setHover(null)
      return
    }
    function hoverElement(event: MouseEvent) {
      if (isOverlayTarget(event.target)) return
      const selection = globalThis.getSelection?.()
      if (selection && !selection.isCollapsed) return
      const element = deepElementFromPoint(event.clientX, event.clientY)
      if (!element) {
        setHover(null)
        return
      }
      const anchor = collectElementContext(element, { scope, includeNearby: true })
      setHover(anchor.rect ? { rect: anchor.rect, label: anchor.label } : null)
    }
    function captureElement(event: MouseEvent) {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (isOverlayTarget(event.target)) return
      const selection = globalThis.getSelection?.()
      if (selection && !selection.isCollapsed) return
      const element = deepElementFromPoint(event.clientX, event.clientY)
      if (!element) return
      event.preventDefault()
      event.stopPropagation()
      const anchor = collectElementContext(element, { scope, includeNearby: true })
      if (anchor.rect) {
        setDraft({ kind: "smart", anchor, rect: anchor.rect, label: anchor.label, commentPoint: { x: event.clientX, y: event.clientY } })
      }
    }
    document.addEventListener("mousemove", hoverElement, true)
    document.addEventListener("click", captureElement, true)
    return () => {
      document.removeEventListener("mousemove", hoverElement, true)
      document.removeEventListener("click", captureElement, true)
    }
  }, [active, draft, mode, scope])

  React.useEffect(() => {
    if (!active || mode !== "smart" || draft) return
    function pointerDown(event: PointerEvent) {
      if (isOverlayTarget(event.target)) return
      smartDragStartRef.current = { x: event.clientX, y: event.clientY, allowArea: !isLikelyTextSelectionTarget(event.target) }
    }
    function pointerMove(event: PointerEvent) {
      const start = smartDragStartRef.current
      if (!start) return
      if (!start.allowArea) return
      const selection = globalThis.getSelection?.()
      if (selection && !selection.isCollapsed) return
      const distance = Math.hypot(event.clientX - start.x, event.clientY - start.y)
      if (distance < 8) return
      const nextDrag = {
        purpose: "smart-area" as const,
        startX: start.x,
        startY: start.y,
        rect: {
          x: start.x,
          y: start.y,
          width: event.clientX - start.x,
          height: event.clientY - start.y
        }
      }
      setDrag(nextDrag)
      event.preventDefault()
      event.stopPropagation()
    }
    function pointerUp(event: PointerEvent) {
      smartDragStartRef.current = null
      const currentDrag = dragRef.current
      if (currentDrag?.purpose !== "smart-area") return
      const rect = normalizeVisualRect(currentDrag.rect)
      flushSync(() => setDrag(null))
      if (rect.width > 4 && rect.height > 4) {
        const selection = collectAreaSelection(rect, { scope, includeNearby: true })
        setDraft({
          kind: "smart",
          anchor: selection.anchor,
          rect: selection.userRegion,
          label: selection.primaryAnchor === "element-group" ? `${selection.matchedElements.length} elements` : "Selected area",
          selection
        })
        suppressNextClickRef.current = true
        event.preventDefault()
        event.stopPropagation()
      }
    }
    document.addEventListener("pointerdown", pointerDown, true)
    document.addEventListener("pointermove", pointerMove, true)
    document.addEventListener("pointerup", pointerUp, true)
    return () => {
      document.removeEventListener("pointerdown", pointerDown, true)
      document.removeEventListener("pointermove", pointerMove, true)
      document.removeEventListener("pointerup", pointerUp, true)
    }
  }, [active, draft, mode, scope])

  React.useEffect(() => {
    if (!active || mode !== "smart" || draft) return
    function capture() {
      const anchor = collectTextSelectionAnchor(globalThis.getSelection?.() ?? null, { scope, includeNearby: true })
      if (anchor?.rect) {
        setDraft({ kind: "smart", anchor, rect: anchor.rect, label: anchor.textQuote || anchor.label })
        setHover(null)
      }
    }
    document.addEventListener("mouseup", capture, true)
    document.addEventListener("keyup", capture, true)
    return () => {
      document.removeEventListener("mouseup", capture, true)
      document.removeEventListener("keyup", capture, true)
    }
  }, [active, draft, mode, scope])

  React.useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !active || isComposingKey(event)) return
      // Esc cancels an open draft first; a second Esc (nothing open) exits annotation mode (§6).
      if (draft || screenshotDraft) {
        setDraft(null)
        resetScreenshotState()
        setDrag(null)
        setHover(null)
        return
      }
      disable()
    }
    document.addEventListener("keydown", escape)
    return () => document.removeEventListener("keydown", escape)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetScreenshotState is a stable local
  }, [active, draft, screenshotDraft, disable])

  async function submit() {
    // Effective note text: empty when the comment box is hidden (approve fast path, no note expanded),
    // so switching to approve after typing under another intent never submits stale, hidden text.
    const text = selectedIntent === APPROVE_INTENT && !noteExpanded ? "" : comment
    if (!draft || smartVoiceBusy || !canSubmitAnnotation(selectedIntent, text)) return
    const baseAnnotation: ShowAnnotation = {
      scope,
      intent: selectedIntent,
      severity,
      status: "pending",
      comment: text.trim(),
      dispatch: true,
      anchor: draft.anchor
    }
    const annotation = draft.selection ? annotationFromAreaSelection({
      ...baseAnnotation,
      primaryAnchor: draft.selection.primaryAnchor
    }, draft.selection) : baseAnnotation
    setSubmitting(true)
    setError(null)
    try {
      const result = context ? await context.submitAnnotation(annotation, { anchor: draft.anchor }) : await submitAnnotation(annotation, { anchor: draft.anchor })
      setComment("")
      setDraft(null)
      onSubmitted?.(annotation, result)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Failed to submit annotation")
    } finally {
      setSubmitting(false)
    }
  }

  async function submitScreenshotDraft() {
    if (!active || screenshotVoiceBusy || !screenshotDraft?.capture || screenshotDraft.items.length === 0) return
    const annotation = screenshotAnnotationFromDraft({
      scope,
      intent: selectedIntent,
      severity,
      status: "pending",
      dispatch: true,
      screenshot: {
        ...screenshotDraft.capture,
        items: screenshotDraft.items.map(({ viewportPoint, viewportRect, ...item }) => item)
      }
    })
    setSubmitting(true)
    setError(null)
    try {
      const result = context ? await context.submitAnnotation(annotation) : await submitAnnotation(annotation)
      resetScreenshotState()
      onSubmitted?.(annotation, result)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "Failed to submit screenshot annotation")
    } finally {
      setSubmitting(false)
    }
  }

  function resetScreenshotState() {
    screenshotCaptureTokenRef.current += 1
    setScreenshotDraft(null)
    screenshotItemSequenceRef.current = 0
    setScreenshotComment("")
    setError(null)
  }

  function onCapturePointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (isOverlayTarget(event.target)) return
    if (screenshotDraft?.capture && !pointInsideRect({ x: event.clientX, y: event.clientY }, screenshotDraft.capture.capturedRegion)) {
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    const purpose = screenshotDraft?.capture ? "screenshot-item" : "screenshot-region"
    setDrag({ purpose, startX: event.clientX, startY: event.clientY, rect: { x: event.clientX, y: event.clientY, width: 0, height: 0 } })
  }

  function onCapturePointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (!drag) return
    setDrag({
      ...drag,
      rect: {
        x: drag.startX,
        y: drag.startY,
        width: event.clientX - drag.startX,
        height: event.clientY - drag.startY
      }
    })
  }

  function onCapturePointerUp(event: React.PointerEvent<HTMLDivElement>) {
    if (!drag) return
    const rect = normalizeVisualRect(drag.rect)
    if (drag.purpose === "smart-area") {
      if (rect.width > 4 && rect.height > 4) {
        const selection = collectAreaSelection(rect, { scope, includeNearby: true })
        setDraft({
          kind: "smart",
          anchor: selection.anchor,
          rect: selection.userRegion,
          label: selection.primaryAnchor === "element-group" ? `${selection.matchedElements.length} elements` : "Selected area",
          selection
        })
      }
      setDrag(null)
      return
    }
    if (drag.purpose === "screenshot-region") {
      if (rect.width > 8 && rect.height > 8) {
        const captureToken = ++screenshotCaptureTokenRef.current
        void captureScreenshotRegion(rect)
          .then((capture) => {
            if (screenshotCaptureTokenRef.current !== captureToken || !activeRef.current || modeRef.current !== "screenshot") {
              return
            }
            if (!capture.captured) {
              setError(capture.captureError || "Screenshot capture failed")
              return
            }
            screenshotItemSequenceRef.current = 0
            setScreenshotComment("")
            setError(null)
            if (activeRef.current) {
              setScreenshotDraft({ region: rect, capture, items: [] })
            }
          })
          .catch((captureError) => {
            if (screenshotCaptureTokenRef.current === captureToken && activeRef.current && modeRef.current === "screenshot") {
              setError(captureError instanceof Error ? captureError.message : "Failed to capture screenshot region")
            }
          })
      }
      setDrag(null)
      return
    }
    if (drag.purpose === "screenshot-item" && screenshotDraft?.capture) {
      const capturedRegion = screenshotDraft.capture.capturedRegion
      const constrainedRect = constrainRectToRegion(rect, capturedRegion)
      const point = clampPointToRect({ x: event.clientX, y: event.clientY }, capturedRegion)
      if (rect.width > 8 && rect.height > 8) {
        if (!constrainedRect || constrainedRect.width <= 0 || constrainedRect.height <= 0) {
          setDrag(null)
          return
        }
        setScreenshotDraft({
          ...screenshotDraft,
          pendingRect: constrainedRect,
          pendingPoint: undefined
        })
      } else {
        setScreenshotDraft({
          ...screenshotDraft,
          pendingPoint: point,
          pendingRect: undefined
        })
      }
      setDrag(null)
    }
  }

  function addScreenshotComment() {
    if (!active || screenshotVoiceBusy || !screenshotDraft?.capture || !screenshotComment.trim()) return
    const label = ++screenshotItemSequenceRef.current
    const id = `shot_item_${label}`
    const capturedRegion = screenshotDraft.capture.capturedRegion
    // Item coordinates are stored in screenshot-image space, so they still land on the PNG when the
    // capture was downsampled past the size cap (scale < 1); scale is 1 for the common case.
    const scale = screenshotCaptureScale(screenshotDraft.capture)
    const item: ScreenshotCommentDraft = screenshotDraft.pendingRect
      ? {
          id,
          label,
          comment: screenshotComment.trim(),
          rect: screenshotRectFromViewport(screenshotDraft.pendingRect, capturedRegion, scale),
          viewportRect: screenshotDraft.pendingRect
        }
      : {
          id,
          label,
          comment: screenshotComment.trim(),
          point: screenshotPointFromViewport(screenshotDraft.pendingPoint ?? centerPoint(screenshotDraft.region), capturedRegion, scale),
          viewportPoint: screenshotDraft.pendingPoint ?? centerPoint(screenshotDraft.region)
        }
    setScreenshotDraft({
      ...screenshotDraft,
      items: [...screenshotDraft.items, item],
      pendingPoint: undefined,
      pendingRect: undefined
    })
    setScreenshotComment("")
  }

  if (typeof document === "undefined") return null

  const ambiguous = draft?.selection?.classification.ambiguous
  const nextItemLabel = screenshotItemSequenceRef.current + 1
  // Approve is a one-tap fast path: the comment box is hidden (submit allowed with empty text) unless
  // the user opts into an optional note. Every other intent shows the box and requires non-empty text.
  const isApprove = selectedIntent === APPROVE_INTENT
  const commentVisible = !isApprove || noteExpanded

  return createPortal(
    <>
      <AnnotationChrome
        host={host}
        enabled={enabled}
        available={available}
        mode={mode}
        touchInput={touchInput}
        labels={copy}
        sessionId={context?.config.sessionId}
        onEnable={enable}
        onDisable={disable}
        onSetMode={changeMode}
      />

      {active && mode === "smart" && hover && !draft ? (
        <AnnotationMarker rect={hover.rect} tone="human" variant="hover" label={hover.label} />
      ) : null}
      {active && mode === "smart" && drag ? (
        <AnnotationMarker rect={normalizeVisualRect(drag.rect)} tone="human" variant="region" />
      ) : null}

      {active && mode === "screenshot" ? (
        <div
          data-show-annotation-capture=""
          style={screenshotDraft ? screenshotItemSurfaceStyle : screenshotCaptureStyle}
          onPointerDown={onCapturePointerDown}
          onPointerMove={onCapturePointerMove}
          onPointerUp={onCapturePointerUp}
        />
      ) : null}
      {active && mode === "screenshot" && !screenshotDraft && drag?.purpose === "screenshot-region" ? (
        <ScreenshotRegionFrame rect={normalizeVisualRect(drag.rect)} label={copy.screenshotTitle(0)} />
      ) : null}

      {active && draft ? (
        <>
          <AnnotationMarker rect={draft.rect} tone="human" variant="selected" label={draft.label} />
          <CommentSurface
            anchorRect={draft.rect}
            cramped={cramped}
            onClose={() => setDraft(null)}
            footer={
              <div style={cardFooterStyle}>
                {/* Hint only when the comment box is shown and Enter-to-send applies (hardware keyboard). */}
                <span style={footerHintStyle}>{commentVisible && !touchInput ? copy.enterToSend : ""}</span>
                <button ref={approveSendRef} type="button" disabled={submitting || smartVoiceBusy || !canSubmitAnnotation(selectedIntent, comment)} onClick={() => void submit()} style={disabledButtonStyle(primaryButtonStyle, submitting || smartVoiceBusy || !canSubmitAnnotation(selectedIntent, comment))}>
                  {isApprove ? <IntentIcon intent={APPROVE_INTENT} /> : <SendIcon />}
                  {submitting ? "…" : isApprove ? copy.approve : copy.send}
                </button>
              </div>
            }
          >
            {draft.label ? <AnchorChip label={draft.label} /> : null}
            {ambiguous ? (
              <div style={toggleRowStyle}>
                <button type="button" style={draft.selection!.primaryAnchor === "element-group" ? toggleActiveStyle : toggleButtonStyle} onClick={() => {
                  const nextSelection = { ...draft.selection!, primaryAnchor: "element-group" as const, anchor: { ...draft.selection!.anchor, kind: "element-group" as const } }
                  setDraft({ ...draft, selection: nextSelection, anchor: nextSelection.anchor, label: copy.elementCount(nextSelection.matchedElements.length) })
                }}>{copy.byElements}</button>
                <button type="button" style={draft.selection!.primaryAnchor === "area" ? toggleActiveStyle : toggleButtonStyle} onClick={() => {
                  const nextSelection = { ...draft.selection!, primaryAnchor: "area" as const, anchor: { ...draft.selection!.anchor, kind: "area" as const } }
                  setDraft({ ...draft, selection: nextSelection, anchor: nextSelection.anchor, label: copy.selectedArea })
                }}>{copy.byArea}</button>
              </div>
            ) : null}
            <IntentChips options={intentOptions} value={selectedIntent} disabled={smartVoiceBusy} onChange={selectIntent} />
            {commentVisible ? (
              <AnnotationVoiceTextarea
                autoFocus
                placeholder={copy.commentPlaceholder}
                value={comment}
                onValueChange={setComment}
                voiceInput={voiceInput}
                labels={copy}
                disabled={submitting}
                onVoiceBusyChange={setSmartVoiceBusy}
                onKeyDown={(event) => {
                  // Enter sends when a hardware keyboard is present (Shift+Enter for a newline); a
                  // touch device keeps Enter as a newline, and IME composition Enters (including
                  // WebKit's post-compositionend keyCode 229) stay with the input method. Keyed on
                  // input capability, not layout, so a narrow desktop window in the sheet layout
                  // still submits on Enter.
                  if (shouldSubmitAnnotationOnKeyDown(event, touchInput)) {
                    event.preventDefault()
                    void submit()
                  }
                }}
                style={touchInput ? overlayTextareaTouchStyle : overlayTextareaStyle}
              />
            ) : (
              // Approve fast path: box hidden by default; offer a minimal opt-in to add a note.
              <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => setNoteExpanded(true)} style={addNoteButtonStyle}>
                + {copy.addNote}
              </button>
            )}
            {error ? <p role="alert" style={overlayErrorStyle}>{error}</p> : null}
          </CommentSurface>
        </>
      ) : null}

      {active && screenshotDraft ? (
        <>
          <ScreenshotRegionFrame rect={screenshotDraft.region} label={copy.screenshotTitle(0)} showHandles />
          {screenshotDraft.items.map((item) =>
            item.viewportRect ? (
              <AnnotationMarker key={item.id} rect={item.viewportRect} tone="human" variant="region" badge={item.label} />
            ) : item.viewportPoint ? (
              <NumberPin key={item.id} point={item.viewportPoint} tone="human" label={item.label} />
            ) : null
          )}
          {screenshotDraft.pendingRect ? <AnnotationMarker rect={screenshotDraft.pendingRect} tone="human" variant="selected" badge={nextItemLabel} /> : null}
          {screenshotDraft.pendingPoint ? <NumberPin point={screenshotDraft.pendingPoint} tone="human" label={nextItemLabel} pending /> : null}
          <CommentSurface
            anchorRect={screenshotDraft.region}
            cramped={cramped}
            width={SCREENSHOT_CARD_WIDTH}
            onClose={() => resetScreenshotState()}
            footer={
              <ScreenshotBatchFooter
                draft={screenshotDraft}
                comment={screenshotComment}
                submitting={submitting}
                voiceBusy={screenshotVoiceBusy}
                labels={copy}
                onAddComment={addScreenshotComment}
                onRetake={resetScreenshotState}
                onSend={() => void submitScreenshotDraft()}
              />
            }
          >
            <ScreenshotBatchBody
              draft={screenshotDraft}
              comment={screenshotComment}
              commentKey={nextItemLabel}
              submitting={submitting}
              voiceInput={voiceInput}
              labels={copy}
              onCommentChange={setScreenshotComment}
              onVoiceBusyChange={setScreenshotVoiceBusy}
              onRemoveItem={(id) => setScreenshotDraft({ ...screenshotDraft, items: screenshotDraft.items.filter((current) => current.id !== id) })}
            />
            {error ? <p role="alert" style={overlayErrorStyle}>{error}</p> : null}
          </CommentSurface>
        </>
      ) : null}

      {error && active && !draft && !screenshotDraft ? (
        <div data-show-annotation-ui="" role="alert" style={floatingErrorStyle}>{error}</div>
      ) : null}
      <AgentMarkLayer scope={scope} host={host} canAnnotate={available} />
    </>,
    document.body
  )
}

// ── Chrome: standalone FAB ⇄ pill toolbar, embedded mode pill ────────────────────────────

type AnnotationChromeProps = {
  host: AnnotationHost
  enabled: boolean
  available: boolean
  mode: AnnotationMode
  touchInput: boolean
  // Complete: mergeAnnotationLabels() filled every field at the overlay boundary, so nothing downstream re-checks.
  labels: Required<AnnotationOverlayLabels>
  sessionId?: string
  onEnable?: (mode?: AnnotationMode) => void
  onDisable?: () => void
  onSetMode?: (mode: AnnotationMode) => void
}

/**
 * The embedded mode pill's label. On coarse-pointer (touch) viewports the '标注模式 · ' prefix and the
 * long screenshot hint are dropped to just the mode name (`Smart` / `截图`) so the pill stays on ONE line
 * even at 320px; desktop keeps the full copy. Pure so the mobile-vs-desktop choice is unit-testable.
 */
export function modePillLabel(
  mode: AnnotationMode,
  touchInput: boolean,
  labels: Pick<Required<AnnotationOverlayLabels>, "annotating" | "smart" | "screenshot" | "screenshotHint">
): string {
  if (mode === "screenshot") return touchInput ? labels.screenshot : labels.screenshotHint
  return touchInput ? labels.smart : `${labels.annotating} · ${labels.smart}`
}

/** The label fields the hide rows and their toasts read. Narrowed so both pure functions below are callable
 *  with a partial host override object and their dependencies are obvious at the call site. */
type FabHideLabels = Pick<
  Required<AnnotationOverlayLabels>,
  | "hideAction" | "hideActionHint" | "hideToHandleAction" | "hideToHandleHint"
  | "hideCompletelyAction" | "hideCompletelyHint" | "hiddenShortcutToast" | "handleToast" | "hiddenToast"
>

/**
 * One '?' popup hide row: base action + the parenthetical exit clause, keyed on the TARGET STATE rather than
 * on the device. The state names its own exit ({@link FabHideTarget}), so the row the user reads and the way
 * back they actually get are the same fact read twice — they cannot drift.
 *
 * `shortcut` is only consulted for `hidden-key`, the one target that promises a keyboard. The URL exit takes
 * no argument at all any more: its clause promises a link rather than printing one, so this function no
 * longer needs the live URL and the popup no longer reads `location` to open.
 */
export function fabHideRowLabel(
  target: FabHideTarget,
  shortcut: string | undefined,
  labels: FabHideLabels
): string {
  if (target === "handle") return withParenthetical(labels.hideToHandleAction, labels.hideToHandleHint)
  if (target === "hidden-url") return withParenthetical(labels.hideCompletelyAction, labels.hideCompletelyHint)
  // `hidden-key` is only OFFERED where a shortcut exists: fabHideOptions gives that row to devices with no
  // coarse pointer, and touch-primary implies touch-capable, so no-coarse-pointer implies not-touch-primary
  // — the condition under which formatFabShortcut returns a key. It can still be REACHED elsewhere, by an
  // actual keypress on a hybrid; the fallback keeps the row honest rather than naming a key it cannot produce.
  return shortcut
    ? withParenthetical(labels.hideAction, labels.hideActionHint(shortcut))
    : withParenthetical(labels.hideCompletelyAction, labels.hideCompletelyHint)
}

/** What a toast shows: the sentence, plus the restore link for the states whose exit IS a link. */
export interface FabToastContent {
  /** The sentence naming the state just entered and its way out. */
  message: string
  /** The whole restore URL, rendered as its own line with a copy button. Absent when the exit is on-device. */
  link?: string
}

/**
 * The toast for a visibility state — a pure FUNCTION of the state, not something a handler remembers to set.
 * Every toast here narrates "you are now in state X, and here is the way out of it", so deriving it from X
 * makes a stale one structurally impossible: a toast naming a vanished shortcut can only exist if the state
 * still claims that shortcut, and {@link fabVisibilityForDevice} rules that state out on such a device.
 *
 * Sentence and link come out of ONE switch rather than from two functions the caller pairs up, because the
 * only interesting bug here is a mismatch between them — a toast explaining the URL exit with no link under
 * it, or a link offered beside "press ⌥M to restore". Two functions over the same enum drift the moment a
 * branch is added to one; one return value cannot.
 *
 * `null` for `visible`: nothing is hidden, so there is no exit to advertise — the caller CLEARS instead.
 */
export function fabToastFor(
  visibility: FabVisibility,
  shortcut: string | undefined,
  markUrl: string,
  labels: FabHideLabels
): FabToastContent | null {
  if (visibility === "visible") return null
  if (visibility === "handle") return { message: labels.handleToast }
  if (visibility === "hidden-url") return { message: labels.hiddenToast, link: markUrl }
  // `hidden-key` without a shortcut is unreachable — fabVisibilityForDevice degrades it to `handle` before
  // any render — but naming the URL exit rather than a missing key keeps the function total and safe.
  return shortcut
    ? { message: labels.hiddenShortcutToast(shortcut) }
    : { message: labels.hiddenToast, link: markUrl }
}

/**
 * The URL as it stands right now, undecomposed — the one form of it this file reads.
 *
 * `location.search` is `""` for both "no query" and "an empty query" and `location.hash` likewise for the
 * fragment, and those pairs need opposite treatment from the printer and the stripper alike. The href loses
 * nothing, so both go through this. Read at the moment a restore link is COMPOSED, never captured at mount:
 * the boot strip rewrites `location` after the chrome first renders.
 */
function currentHref(): string {
  return typeof window === "undefined" ? "" : window.location.href
}

/** Standalone-only chrome visibility (visible | handle | hidden-key | hidden-url) from the `?mark` / `?unmark`
 *  flag in the Show Page's OWN query string: an explicit flag flips it AND persists the choice, then is
 *  stripped via replaceState (one-time); a flag-free load honors the stored state. Embedded host is always
 *  visible. `set()` is every UI path — the '?' popup hide rows, the handle's restore tap, Alt+M — persisting
 *  so the choice survives a reload.
 *
 *  Read ONCE, at boot. Earlier rounds subscribed to `hashchange`/`popstate` so that a flag appended to a hash
 *  route — which does not reload the page — would still be seen; that subscription is the live-observation
 *  machine the invariant at the top of `annotation-control.ts` rules out, and everything it existed to serve
 *  (a spent-flag memo, a from-event branch, re-issued navigation events) went with it. The restore path is a
 *  whole URL the user opens, which is a page load, so a boot read is all there is to do. */
function useFabVisibility(
  host: AnnotationHost,
  sessionId: string | undefined,
  device: { touchPrimary: boolean; touchCapable: boolean },
  available: boolean
) {
  const storage = React.useMemo(() => safeLocalStorage(), [])
  // Two different device facts, because the two questions have different answers on a hybrid. `touchCapable`
  // ("is there a touchscreen at all") picks which hidden flavor a LEGACY boolean migrates to, matching the
  // popup rows this device is offered. `touchPrimary` ("is touch the only input") decides whether a
  // `hidden-key` state has the keyboard it promises, because that is the same condition under which the
  // shortcut listener binds. Both are read fresh rather than tracked: re-resolving the whole URL on a
  // media-query flip would stomp a choice the user just made. The device rule below is the one part that
  // DOES follow a live flip, and it lives in its own effect for exactly that reason.
  const deviceRef = React.useRef(device)
  deviceRef.current = device
  const [visibility, setVisibility] = React.useState<FabVisibility>(() => {
    if (host !== "standalone" || typeof window === "undefined") return "visible"
    const resolved = resolveFabVisibility(
      window.location.search,
      readStoredFabVisibility(sessionId, device.touchCapable, storage),
      available
    )
    // Silently, before the first paint: a `hidden-key` restored onto a keyboardless device would render
    // nothing with no way back. Derived at read and never written back (like the legacy migration above), so
    // the same profile opened on the laptop again still finds its `hidden-key`. A `hidden-url` passes
    // through untouched — its exit is in the address bar, which every device has.
    return fabVisibilityForDevice(resolved.visibility, !device.touchPrimary)
  })
  // Apply the `?mark` / `?unmark` switch: adopt it, persist the choice, then STRIP the flag via replaceState
  // so the URL returns clean.
  //
  // `available` is in the dependency list because it is not settled at mount: the config's guess is corrected
  // by an auth probe a moment later, and the flag has to still be in the URL when that answer arrives. It is
  // — `resolveFabVisibility` declines to strip exactly when it declines to adopt — so this effect re-runs on
  // the false→true edge and applies the flag then, once.
  React.useEffect(() => {
    if (host !== "standalone" || typeof window === "undefined") return
    const resolved = resolveFabVisibility(
      window.location.search,
      readStoredFabVisibility(sessionId, deviceRef.current.touchCapable, storage),
      available
    )
    setVisibility(fabVisibilityForDevice(resolved.visibility, !deviceRef.current.touchPrimary))
    if (resolved.persist === null) return
    // Strip the one-time flag ONLY once the choice is durable: if the write failed (no storage / quota),
    // leave `?mark`/`?unmark` in the URL so a reload still carries the intent instead of silently reverting.
    if (!writeStoredFabVisibility(sessionId, resolved.persist, storage)) return
    try {
      // The HREF, not `{pathname, search, hash}`: the page's own `?` is what this rewrite has to give back,
      // and `location.search` reports "" for an empty one exactly as it does for a missing one. The fragment
      // rides through `stripFabParamsFromUrl` as an opaque suffix — it is the host's route, and the only
      // thing that happens to it is a concatenation.
      const next = stripFabParamsFromUrl(window.location.href)
      if (next === null) return // nothing of ours in the URL — do not touch history at all
      // Drop ONLY our flag: keep the app's other params (surgical string strip, no re-encode) and its
      // existing history.state (a history router may keep location keys / scroll data there). No event is
      // dispatched afterwards: `replaceState` fires none, and manufacturing one would be us driving the
      // host's router. Nothing the host can observe has changed — its route is byte-identical.
      window.history.replaceState(window.history.state, "", next)
    } catch {
      /* best-effort — a blocked replaceState must not break visibility */
    }
  }, [host, sessionId, storage, available])
  const set = React.useCallback(
    (next: FabVisibility) => {
      // Persist first, then render: the URL is already param-clean (stripped at boot), so the stored
      // preference is what wins on the next param-free load.
      writeStoredFabVisibility(sessionId, next, storage)
      setVisibility(next)
    },
    [sessionId, storage]
  )
  return { visibility, set }
}

/**
 * Focus succession for the show/hide chrome swap. Hiding the FAB and restoring it each REPLACE the control the
 * user was operating (toolbar/FAB ⇄ edge handle). On a USER-initiated swap the successor must claim focus or it
 * collapses to <body>, stranding a keyboard user mid-page — and this is symmetric: hide→handle AND restore→FAB
 * fail the same way. So it's one mechanism, not a focus flag per direction: request() arms the next mount;
 * whichever primary control mounts next calls claim(node) to grab focus, then disarms. Never fires on the
 * initial page load (nothing arms it there), so a stored-hidden FAB can't autofocus its handle on load.
 * The state is a plain object so the transition is unit-tested without a DOM.
 */
export function createChromeFocusController() {
  let pending = false
  return {
    request() {
      pending = true
    },
    /** Returns whether this mount actually consumed a pending request — i.e. it follows a USER action. */
    claim(node: { focus: () => void } | null): boolean {
      if (!node || !pending) return false
      pending = false
      node.focus()
      return true
    }
  }
}

/**
 * React binding for {@link createChromeFocusController}: a stable request(), a callback ref that claims
 * focus, and the raw claim() for a control that also needs the "was this user-initiated?" answer (the edge
 * handle pulses only then). `claimRef` deliberately swallows the boolean: React 19 treats a callback ref's
 * return value as a cleanup function, so a ref must return nothing.
 */
function usePendingChromeFocus() {
  const controller = React.useRef<ReturnType<typeof createChromeFocusController> | null>(null)
  if (!controller.current) controller.current = createChromeFocusController()
  const request = React.useCallback(() => controller.current!.request(), [])
  // A stable callback ref → fires only on mount/unmount, not every render (a drag re-renders the FAB often).
  const claimRef = React.useCallback((node: HTMLElement | null) => {
    controller.current!.claim(node)
  }, [])
  const claimFocus = React.useCallback((node: HTMLElement | null) => controller.current!.claim(node), [])
  return { request, claimRef, claimFocus }
}

/**
 * Position the edge-handle grabber at the FAB's last snapped edge. Pure so the edge/default logic is
 * unit-tested: an existing placement pins the handle to that edge + vertical offset; with none it defaults
 * to the right edge, vertically centered. The inner corners (facing into the viewport) are rounded.
 */
export function edgeHandleAnchor(
  placement: FloatPlacement | null | undefined,
  viewportHeight?: number,
  opts: { margin?: number; height?: number } = {}
): React.CSSProperties {
  const margin = opts.margin ?? 12
  const height = opts.height ?? 48
  const side: React.CSSProperties =
    (placement?.edge ?? "right") === "left" ? { left: 0, borderRadius: "0 8px 8px 0" } : { right: 0, borderRadius: "8px 0 0 8px" }
  let vertical: React.CSSProperties
  if (placement) {
    // Clamp the stored top into the CURRENT viewport — a placement saved in a taller window must not leave the
    // handle off-screen, which would strand the only recovery path. Raw top only when no viewport is known.
    vertical =
      typeof viewportHeight === "number"
        ? { top: Math.max(margin, Math.min(placement.top, Math.max(margin, viewportHeight - height - margin))) }
        : { top: placement.top }
  } else {
    vertical = { top: "calc(50% - 24px)" } // never dragged → vertically centered (auto-clamps to the viewport)
  }
  return { ...side, ...vertical }
}

/** How long the handle stays in its attention state after a user-initiated hide-to-handle. */
export const EDGE_HANDLE_PULSE_MS = 1500

/**
 * The edge handle's mint strip: barely there at rest, a touch stronger on hover/press, and briefly full and
 * wider right after a user-initiated hide so the eye can find where the chrome went. Pure so the three
 * states are asserted in CI (the transition itself is CSS).
 */
export function edgeHandleVisual(state: { active?: boolean; pulsing?: boolean }): { width: number; opacity: number } {
  if (state.pulsing) return { width: 9, opacity: 1 }
  return state.active ? { width: 7, opacity: 0.55 } : { width: 5, opacity: 0.2 }
}

/**
 * The minimal grabber the chrome collapses to in the `handle` state — the ONLY recovery on touch, where no
 * keyboard shortcut exists. A ~5px strip flush to the FAB's last snapped edge; tapping it restores the FAB.
 *
 * It renders on STATE, not platform: a `handle` set on a phone must still show on a desktop that opens the
 * same session (desktop simply cannot CREATE the state, and can also recover with the shortcut).
 *
 * It shares the FAB's `useDraggable` instance — one position concept, not two states over one storage key:
 * dragging the handle moves where the restored FAB appears, and vice versa. Only the resting STYLE differs
 * (the FAB rests inset from the edge, the handle flush against it), so the hook's drag math, threshold and
 * `consumeDragClick` are reused verbatim and a drag never fires the restore.
 */
function FabEdgeHandle({ label, drag, touchCapable, claimFocus, onRestore }: { label: string; drag: DraggableResult; touchCapable: boolean; claimFocus: (node: HTMLButtonElement | null) => boolean; onRestore: () => void }) {
  const [active, setActive] = React.useState(false)
  const [pulsing, setPulsing] = React.useState(false)
  // Track the viewport height so a stored top is re-clamped on resize/rotate and the handle can't drift off-screen.
  const [viewportHeight, setViewportHeight] = React.useState<number | undefined>(() => (typeof window !== "undefined" ? window.innerHeight : undefined))
  React.useEffect(() => {
    if (typeof window === "undefined") return
    const onResize = () => setViewportHeight(window.innerHeight)
    window.addEventListener("resize", onResize)
    return () => window.removeEventListener("resize", onResize)
  }, [])
  // Claiming a PENDING focus request is exactly the "the user just did this" signal — so the pulse rides the
  // mechanism that already distinguishes a user-initiated chrome swap from a page load, with no second flag.
  const mountRef = React.useCallback((node: HTMLButtonElement | null) => {
    if (claimFocus(node)) setPulsing(true)
  }, [claimFocus])
  React.useEffect(() => {
    if (!pulsing) return
    const timer = setTimeout(() => setPulsing(false), EDGE_HANDLE_PULSE_MS)
    return () => clearTimeout(timer)
  }, [pulsing])
  const anchor = edgeHandleAnchor(drag.placement, viewportHeight)
  const edge = drag.placement?.edge ?? "right"
  const visual = edgeHandleVisual({ active, pulsing })
  // The BUTTON is a transparent hit target — ~44px wide on any touch-CAPABLE device (incl. mouse-primary hybrids,
  // where it may still be finger-tapped) so the only mobile recovery control is actually tappable; a thin mint
  // strip sits flush to the screen edge inside it. A real box, not a pseudo-element, because elementFromPoint (and
  // taps) ignore pseudo-elements. A pure pointer-only device keeps hit == visual. mountRef lands keyboard focus
  // here after a user-initiated hide (see usePendingChromeFocus); never on initial page load.
  return (
    <button
      ref={mountRef}
      type="button"
      data-show-annotation-ui=""
      aria-label={label}
      style={{
        ...fabEdgeHandleStyle,
        // While dragging, follow the pointer (the hook's absolute style); at rest sit FLUSH at the edge —
        // the hook's own resting style is inset by FLOAT_INSET, which is the FAB's geometry, not the handle's.
        ...(drag.dragging ? drag.style : { top: anchor.top, ...(edge === "left" ? { left: 0, right: "auto" } : { right: 0, left: "auto" }) }),
        justifyContent: edge === "left" ? "flex-start" : "flex-end",
        width: touchCapable ? 44 : visual.width,
        touchAction: "none"
      }}
      {...drag.pointerHandlers}
      onPointerEnter={() => setActive(true)}
      onPointerLeave={() => setActive(false)}
      onPointerDown={(event) => {
        setActive(true)
        drag.pointerHandlers.onPointerDown?.(event)
      }}
      onPointerCancel={(event) => {
        setActive(false)
        drag.pointerHandlers.onPointerCancel?.(event)
      }}
      onClick={() => {
        if (drag.consumeDragClick()) return // the gesture moved the handle; don't also restore
        onRestore()
      }}
    >
      <span aria-hidden="true" style={{ ...fabEdgeHandleVisualStyle, width: visual.width, borderRadius: anchor.borderRadius, opacity: visual.opacity }} />
    </button>
  )
}

/**
 * The status toast. For every state but one it is a sentence read once that then gets out of the way; for
 * `hidden-url` it is also the delivery of the restore link — the only way back into a chrome that renders
 * nothing at all — so it carries the whole URL and a button that puts it on the clipboard in one tap.
 *
 * The link stays PRINTED and selectable next to the button rather than being folded into it. A button alone
 * would be the entire exit riding on an API that is undefined on an insecure origin and can be refused by a
 * permissions policy, for the one state that has no second way out; and a link the user can see is a link
 * they can judge before they trust it. So the button is a shortcut past a manual selection, never the route
 * itself.
 *
 * Which makes the settle a FORK, not a success path with a silent branch. Both outcomes say what happened —
 * the button is the only thing that can, since the link looks identical either way — and each re-times the
 * toast, because "you have it, this pill can go" and "you now have to select that by hand" want opposite
 * dwells. This component does not do that re-timing, though, and does not own the label it renders either:
 * both are `content.copy`, reported UP through `onCopy` and handed back down. A copy button that kept its
 * own idea of what it was doing would be a second writer to a state the toast's clock also reads, which is
 * exactly the split this seam kept producing bugs from. Here the button reports; `toastDwellMs` decides.
 *
 * So this component keeps NO copy state — not the attempt counter, not the clipboard call. It reports the
 * tap and renders what it is handed. The reason is lifetime: this child is NOT as long-lived as the toast it
 * draws. The overlay returns null while unavailable and renders the toast from two different branches, so the
 * child unmounts and remounts under a toast whose state and token never changed. A counter kept here would
 * silently restart at zero with a clipboard write still in flight, and the abandoned attempt would come back
 * looking like the newest one. The overlay owns it instead, next to the state it has to agree with.
 *
 * Focus follows the control. `hideFab` skips its usual focus transfer for hidden states — correct when they
 * rendered nothing, wrong now that `hidden-url` renders the only exit: focus would fall to <body> and Tab
 * would walk the HOST page before reaching this button, inside a bounded dwell. So the successor control
 * claims focus itself, and only when it exists (`link`), never for a toast that is merely an announcement.
 */
function FabToast({
  content,
  copy,
  labels,
  token,
  onCopy
}: {
  content: FabToastContent
  copy: ToastCopyState
  labels: Pick<Required<AnnotationOverlayLabels>, "copyLinkAction" | "copiedLabel" | "copyFailedLabel">
  token: number
  onCopy: (token: number, link: string) => void
}) {
  const link = content.link
  const copyRef = React.useRef<HTMLButtonElement | null>(null)
  React.useEffect(() => {
    if (link) copyRef.current?.focus({ preventScroll: true })
  }, [link, token])
  return (
    <div data-show-annotation-ui="" role="status" style={toastStyle}>
      <span>{content.message}</span>
      {link ? (
        <span style={toastLinkRowStyle}>
          <span style={toastLinkStyle}>{link}</span>
          <button type="button" ref={copyRef} style={toastCopyStyle} onClick={() => onCopy(token, link)}>
            {copy === "copied"
              ? labels.copiedLabel
              : copy === "failed"
                ? labels.copyFailedLabel
                : labels.copyLinkAction}
          </button>
        </span>
      ) : null}
    </div>
  )
}

// A touch above the old 20px: a down-biased drop shadow needs clearance from the viewport bottom or its
// lower half is clipped (owner mobile report). This inset is the floating-chrome margin AND the drag
// bottom bound, so the shadow renders fully at the resting position and at any snapped position.
const FLOAT_INSET = 26

type DraggableResult = {
  style: React.CSSProperties
  dragging: boolean
  /** The current resting edge placement (edge + top), or null before the element has been dragged. */
  placement: FloatPlacement | null
  pointerHandlers: Pick<React.DOMAttributes<HTMLElement>, "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel">
  /** Call at the start of onClick: returns true (and consumes) when the gesture was a drag, not a click. */
  consumeDragClick: () => boolean
}

/**
 * Unified pointer drag (mouse + touch) with a 6px click-vs-drag threshold. While dragging the element
 * follows the pointer; on release it SNAPS to the nearest vertical edge and the position persists per
 * element+session. A restored/again-resized position is re-snapped to the current viewport so it can
 * never end up off-screen. `touch-action:none` keeps a touch-drag from scrolling the page.
 */
function useDraggable(element: "fab" | "badge", sessionId: string | undefined, restingHeight: number): DraggableResult {
  const storage = React.useMemo(() => safeLocalStorage(), [])
  // Persist the snapped EDGE + vertical offset, NOT an absolute left — so a right placement survives a
  // viewport resize / a mobile→desktop reload, and a wider element (the toolbar) reuses it width-independently.
  const [placement, setPlacement] = React.useState<FloatPlacement | null>(() => readStoredFloatPlacement(element, sessionId, storage) ?? null)
  const [dragPos, setDragPos] = React.useState<FloatPosition | null>(null)
  const [dragging, setDragging] = React.useState(false)
  const gesture = React.useRef<{ startX: number; startY: number; originLeft: number; originTop: number; moved: boolean } | null>(null)
  const draggedRef = React.useRef(false)
  // The element's actual height (FAB 52 / badge 48, refined from the measured rect once dragged) — used to
  // clamp the bottom clearance on resize so a down-anchored element never re-clips its shadow (#3637621027).
  const heightRef = React.useRef(restingHeight)

  // Reload the placement when the element/session changes — the useState initializer runs only on the
  // first mount, so a SPA that swaps `sessionId` on a reused provider would otherwise keep the prior
  // session's placement and write it into the new session's key, defeating per-session storage (#3637761504).
  React.useEffect(() => {
    setPlacement(readStoredFloatPlacement(element, sessionId, storage) ?? null)
  }, [element, sessionId, storage])

  // On resize keep the element on-screen by clamping only the vertical offset; the edge is preserved.
  React.useEffect(() => {
    if (typeof window === "undefined") return
    const clampTop = () => setPlacement((prev) => (prev ? { edge: prev.edge, top: Math.min(Math.max(FLOAT_INSET, prev.top), Math.max(FLOAT_INSET, window.innerHeight - FLOAT_INSET - heightRef.current)) } : prev))
    clampTop()
    window.addEventListener("resize", clampTop)
    return () => window.removeEventListener("resize", clampTop)
  }, [])

  const onPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 && event.pointerType === "mouse") return // primary mouse button / any touch-pen
    // Reset the drag flag at the START of every gesture. A touch drag usually fires NO click on release,
    // so clearing on `consumeDragClick` alone would leave the flag set and suppress the next real tap.
    draggedRef.current = false
    const rect = event.currentTarget.getBoundingClientRect()
    heightRef.current = rect.height
    gesture.current = { startX: event.clientX, startY: event.clientY, originLeft: rect.left, originTop: rect.top, moved: false }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* capture is best-effort */ }
  }
  const onPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const g = gesture.current
    if (!g) return
    const dx = event.clientX - g.startX
    const dy = event.clientY - g.startY
    if (!g.moved && !exceedsDragThreshold(dx, dy)) return
    g.moved = true
    if (!dragging) setDragging(true)
    setDragPos({ left: g.originLeft + dx, top: g.originTop + dy })
    event.preventDefault()
  }
  const finish = (event: React.PointerEvent<HTMLElement>) => {
    const g = gesture.current
    gesture.current = null
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* best-effort */ }
    if (g?.moved) {
      draggedRef.current = true
      // Measure the ACTUAL element size at release (the badge width varies with the count) so the
      // right-edge snap lands flush rather than at a nominal offset.
      const rect = event.currentTarget.getBoundingClientRect()
      const snapped = snapToNearestEdge(
        { left: g.originLeft + (event.clientX - g.startX), top: g.originTop + (event.clientY - g.startY) },
        { width: rect.width, height: rect.height },
        { width: window.innerWidth, height: window.innerHeight },
        FLOAT_INSET,
        { bottom: window.innerHeight - FLOAT_INSET }
      )
      const next: FloatPlacement = { edge: snapped.edge, top: snapped.top }
      setPlacement(next)
      writeStoredFloatPlacement(element, sessionId, next, storage)
    }
    setDragPos(null)
    setDragging(false)
  }
  const consumeDragClick = () => {
    if (draggedRef.current) {
      draggedRef.current = false
      return true
    }
    return false
  }
  // While dragging: follow the pointer (absolute). At rest: EDGE-anchored (inset from the chosen side)
  // so the FAB and the wider expanded toolbar share the placement without either overflowing off-screen.
  const style: React.CSSProperties = dragPos
    ? { left: dragPos.left, top: dragPos.top, right: "auto", bottom: "auto", touchAction: "none" }
    : placement
      ? { top: placement.top, bottom: "auto", touchAction: "none", ...(placement.edge === "left" ? { left: FLOAT_INSET, right: "auto" } : { right: FLOAT_INSET, left: "auto" }) }
      : { touchAction: "none" }
  return { style, dragging, placement, pointerHandlers: { onPointerDown, onPointerMove, onPointerUp: finish, onPointerCancel: finish }, consumeDragClick }
}

function AnnotationChrome({ host, enabled, available, mode, touchInput, labels, sessionId, onEnable, onDisable, onSetMode }: AnnotationChromeProps) {
  // No "Esc" wording on touch devices (no hardware Esc); the exit affordance is always tappable. Keyed
  // on input capability, not layout, so a narrow desktop window still shows the clickable "Esc" label.
  const exitLabel = touchInput ? labels.exitShort : labels.exit
  const touchCapable = useTouchCapable() // any-pointer:coarse → there is a touchscreen, whatever drives it now
  // Hooks must be unconditional (called before the host/availability early returns below) — which is why
  // `available` is passed IN rather than guarding the call: the early return sits underneath these lines.
  const fabVisibility = useFabVisibility(host, sessionId, { touchPrimary: touchInput, touchCapable }, available)
  // ONE draggable instance for the FAB and the edge handle it collapses to: two instances over the same
  // storage key would each hold their own state, so dragging the handle would leave the FAB's placement
  // stale and the restored FAB would reappear at the old spot.
  const fabDrag = useDraggable("fab", sessionId, 52) // FAB is 52px tall
  // How this device recovers a fully hidden chrome. `undefined` on touch-primary (no keyboard), which is
  // also exactly when the shortcut's document listener declines to bind.
  const shortcut = React.useMemo(() => formatFabShortcut({ touchPrimary: touchInput }), [touchInput])
  // The '?' popup's hide rows: the platform's targets, each composed from the TARGET STATE by
  // fabHideRowLabel. Row copy and row behavior now read the same fact — the state names its own exit — so
  // they cannot drift. Finished strings, because no row names a URL any more: the full-hide row promises the
  // restore link rather than printing one, so nothing here depends on when it is read.
  //
  // Keyed on CAPABILITY, not on the primary pointer: a tablet driven by a mouse has no keyboard to press,
  // so a primary-pointer split offered it `hidden-key` as its only row — see fabHideOptions.
  const hideOptions = React.useMemo(
    () => fabHideOptions(touchCapable).map((target) => ({ target, label: fabHideRowLabel(target, shortcut, labels) })),
    [touchCapable, shortcut, labels]
  )
  // The toast carries the SESSION it was raised for, not just the state. An SPA can swap `sessionId` under a
  // mounted overlay; if the new session resolves to the same state, a match on state alone would keep the old
  // session's message on screen — and for `hidden-url` that message carries a restore URL pointing at the
  // page the user just left, one tap from the clipboard. See activeFabToast.
  // `token` identifies one raise, so anything arriving late can tell whether the toast it belongs to is still
  // the one on screen. The value is held in the state because it is rendered, but it is minted from a ref that
  // only ever counts UP. Deriving it from the previous state instead would restart at 1 every time the toast
  // had already timed out — and a recycled token makes two different raises indistinguishable, which is
  // precisely the confusion it exists to prevent.
  //
  // `copy` lives here rather than in the button because the toast's clock reads it. Two owners for one
  // lifetime — a timer armed imperatively at the raise, re-armed imperatively at the copy's settle — is what
  // made this seam produce a fresh race per round: neither writer could see the other's handle, so every fix
  // was one more guard reconciling them after the fact. There is one writer now, and it is this state.
  const [toast, setToast] = React.useState<
    | (FabToastContent & {
        state: FabVisibility
        sessionId: string | undefined
        token: number
        copy: ToastCopyState
      })
    | null
  >(null)
  const toastRaises = React.useRef(0)
  // Session ownership is a state invariant, not only a render condition. A pending copy has no dwell timer,
  // so leaving its old toast in state while another session is current would let it reappear indefinitely if
  // the SPA returns. Apply the pure transition to the state owner; the render projection below suppresses the
  // stale value during this effect's one-commit delay.
  React.useEffect(() => {
    setToast((prev) => retainFabToastForSession(prev, sessionId))
  }, [sessionId])
  // The only TIME-BASED retirement is this effect, so the deadline cannot outlive the state it was computed
  // from: React tears the old timer down on any change of identity OR copy state, and
  // `toastDwellMs` returning null (a copy in flight) simply means no timer is set up at all. Unmount cleanup
  // is the same teardown, so it needs no separate handler.
  //
  // Teardown alone is not enough, though, because `clearTimeout` cannot recall a callback that is already
  // queued — tap copy in the same tick the resting dwell expires and the stale deadline still runs, against a
  // toast that is now `pending` and meant to stay open. So the deadline also checks, at fire time, that it is
  // still retiring the state it was computed for. See deadlineRetiresToast.
  const toastToken = toast?.token
  const toastVisibility = toast?.state
  const toastCopy = toast?.copy
  React.useEffect(() => {
    if (toastToken === undefined || toastVisibility === undefined || toastCopy === undefined) return
    const dwell = toastDwellMs(toastVisibility, toastCopy)
    if (dwell === null) return
    const timer = setTimeout(
      () => setToast((prev) => (deadlineRetiresToast(prev, toastToken, toastCopy) ? null : prev)),
      dwell
    )
    return () => clearTimeout(timer)
  }, [toastToken, toastVisibility, toastCopy])
  const flashToast = React.useCallback((content: FabToastContent, state: FabVisibility) => {
    toastRaises.current += 1
    setToast({ ...content, state, sessionId, token: toastRaises.current, copy: "idle" })
  }, [sessionId])
  // Hiding and restoring the FAB both swap the control the user is on (toolbar/FAB ⇄ edge handle); on either
  // user-initiated swap the successor claims focus via this one controller, so a keyboard user is never dropped
  // on <body>. chromeFocusRef is the shared callback ref both the handle and the restored FAB attach.
  const { request: requestChromeFocus, claimRef: chromeFocusRef, claimFocus } = usePendingChromeFocus()
  // Hide the chrome to one of the hide targets and confirm with a toast that repeats THIS state's recovery.
  // The toast is derived from the state (fabToastFor), not chosen here, so it is the same exit the row that
  // fired it already named. Also disables an active session so nothing is left capturing, and arms focus for
  // whichever control takes over.
  const hideFab = React.useCallback(
    (next: FabHideTarget) => {
      // Arm focus only when something REMAINS ON SCREEN to receive it. Both hidden flavors render nothing,
      // so a request armed there would stay pending indefinitely and be consumed by the next unrelated mount
      // — an SPA swapping `sessionId` to a session stored `visible` would steal focus, and a session stored
      // `handle` would even pulse, for something the user never did. A real restoration arms its own request
      // in restoreFab.
      if (!isFabHidden(next)) requestChromeFocus()
      onDisable?.()
      fabVisibility.set(next)
      // The restore URL is composed HERE, in the handler, from the URL as it stands at the instant of the
      // hide — the one moment it is guaranteed current — and kept verbatim in the toast state from then on,
      // never re-derived at render time.
      const content = fabToastFor(next, shortcut, formatMarkUrl(currentHref()), labels)
      if (content) flashToast(content, next)
    },
    [requestChromeFocus, onDisable, fabVisibility, flashToast, shortcut, labels]
  )
  // Restore the FAB (edge-handle tap/Enter, or the shortcut): arm focus so the re-rendered FAB — not <body> — receives it.
  const restoreFab = React.useCallback(() => {
    requestChromeFocus()
    fabVisibility.set("visible")
  }, [requestChromeFocus, fabVisibility])
  // If ?unmark applies (or a hide row fires) WHILE a session is active, the hide switch must also stop
  // capture — not just hide the collapsed FAB — so the documented switch works mid-session (#3637478399).
  React.useEffect(() => {
    if (host === "standalone" && fabVisibility.visibility !== "visible" && enabled) onDisable?.()
  }, [host, fabVisibility.visibility, enabled, onDisable])
  // The other half of the shortcut's contract: it must not be able to vanish while it is the only way back.
  // Detaching a keyboard/trackpad flips `touchInput` to touch-primary, so `shortcut` goes undefined and the
  // listener below unbinds — and a hidden chrome renders nothing to tap, stranding the user on a screen with
  // no exit. Because the state itself records WHICH exit was promised, this is a plain state-vs-device test:
  // no previous-value ref, and no risk of undoing a touch user's deliberate full hide, which is `hidden-url`
  // and is never degraded. Same rule the boot read applies; here it also announces itself.
  React.useEffect(() => {
    if (host !== "standalone") return
    const rescued = fabVisibilityForDevice(fabVisibility.visibility, Boolean(shortcut))
    if (rescued === fabVisibility.visibility) return
    fabVisibility.set(rescued)
    // The toast names the state just entered, like every other transition here — but unlike the others this
    // one is not user-initiated, so an unannounced handle appearing on screen would be a second puzzle.
    // Deriving it from the new state answers both at once: what this is, and how to get out.
    const content = fabToastFor(rescued, shortcut, formatMarkUrl(currentHref()), labels)
    if (content) flashToast(content, rescued)
  }, [host, shortcut, fabVisibility.visibility, fabVisibility.set, flashToast, labels])
  // Option/Alt+M toggles the chrome (standalone only), mirroring ?mark/?unmark and the '?' popup's hide row.
  // Registered at the document level so it works even while the chrome is hidden; the pure guard blocks it
  // while the user is typing or holding another modifier. Bound only where a shortcut EXISTS — a touch-primary
  // device has no keyboard, and its copy never mentions one, so there is nothing to listen for. It also
  // rescues a `handle` state (created on a phone, opened here) straight back to visible.
  //
  // `available` gates it for the same reason the render does: a visitor who cannot annotate has no chrome, so
  // the shortcut has nothing to toggle. Unbound rather than harmless — it wrote `hidden-key` to storage and
  // raised a toast, which is annotation UI shown to someone the owner ruled should see none, and it left a
  // hidden state behind for the author's next authenticated visit.
  React.useEffect(() => {
    if (host !== "standalone" || typeof document === "undefined" || !shortcut || !available) return
    function onKeyDown(event: KeyboardEvent) {
      if (!shouldToggleFabShortcut(event, event.target)) return
      event.preventDefault()
      const next = toggleFabVisibilityByShortcut(fabVisibility.visibility)
      if (next === "visible") restoreFab()
      else hideFab(next) // `hidden-key`: pressing the key is proof this device has it
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [host, shortcut, available, fabVisibility.visibility, hideFab, restoreFab])

  // A hide toast outlives the action that raised it and narrates ONE state of ONE session ("已隐藏，…恢复").
  // Whoever moves the user out of that state makes it a lie — the shortcut, the edge handle, a `sessionId`
  // swap. Deriving the live message from the current state AND session retires the stale one everywhere at
  // once, rather than asking each of those paths to remember to clear it.
  const statusToast = activeFabToast(toast, fabVisibility.visibility, sessionId)
  // Copying the restore link is the toast's whole purpose, so the copy — not the clock — decides what happens
  // next: how long the pill stays is `toastDwellMs(state, copy)`, and this is the only thing that moves `copy`.
  //
  // The identity check is the functional update itself. `writeText` is async, so between the tap and the
  // settle the toast can be replaced by another hide or retired by a session swap, and applying the outcome
  // then would hold a message the user has not read hostage to a copy they did not make. Comparing inside the
  // updater compares against the toast that is ACTUALLY current, which a value captured when the callback was
  // created cannot do — a pending copy keeps its callback alive, so a captured token ages out alongside the
  // toast it came from and then matches everything. Nothing is read from a ref here, so there is no shadow of
  // the state to fall out of date with it.
  //
  // Matching the token says the report is about THIS toast; `mergeCopyState` says whether this toast will take
  // it. A raise starts at `idle` (flashToast), and within that one raise a copy that reached the clipboard is
  // the end of the story — no later refusal can empty it — so overlapping taps cannot walk the pill back to
  // "请手动复制" over a link the user already has.
  const setToastCopy = React.useCallback((token: number, copy: ToastCopyState) => {
    setToast((prev) => (prev && prev.token === token ? { ...prev, copy: mergeCopyState(prev.copy, copy) } : prev))
  }, [])
  // The tap itself. It lives here, beside the state it reports into, because the two have to share a lifetime:
  // the button's component does not outlive a re-render into the `null` branch or a swap between the two places
  // the toast is drawn, while the toast state — and any clipboard write still in flight — outlives both.
  //
  // `copyAttempts` is ORDERING, not state: it answers "has a newer tap started since this one?" and nothing
  // else, by comparing a captured number against the same ref that minted it. That is why it can be a ref at
  // all. What the answer is WORTH differs per outcome, and this callback decides neither: settledCopyState says
  // what a settled attempt may claim, mergeCopyState says what the toast will accept. Both are pure, so "a
  // copied clipboard cannot be un-copied by a later refusal" is a tested branch rather than a shape of this
  // closure.
  const copyAttempts = React.useRef(0)
  const copyToastLink = React.useCallback((token: number, link: string) => {
    const attempt = (copyAttempts.current += 1)
    // Reported BEFORE the await, so the toast is held open for the whole of a permission prompt rather than for
    // whatever was left of its resting dwell when the button was tapped.
    setToastCopy(token, "pending")
    const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard
    void copyRestoreLink(link, clipboard).then((ok) => {
      const next = settledCopyState(ok, attempt === copyAttempts.current)
      if (next) setToastCopy(token, next)
    })
  }, [setToastCopy])

  if (host === "embedded") {
    // Embedded in the chat iframe: the chat header owns enable/disable; the overlay only shows a
    // status pill so the user knows annotation is live and how to exit (contract §2, design kn94D).
    if (!enabled || !available) return null
    return (
      <div data-show-annotation-ui="" style={modePillStyle} onClick={(event) => event.stopPropagation()}>
        <span style={{ ...modePillDotStyle, background: COLORS.human }} />
        <span style={modePillLabelStyle}>
          {modePillLabel(mode, touchInput, labels)}
        </span>
        <button type="button" style={modePillExitStyle} onClick={() => onDisable?.()}>{exitLabel}</button>
      </div>
    )
  }

  // Standalone tab: an anonymous public visitor can't write. Annotation is an author's tool, so a visitor
  // has no reason to learn it exists — render nothing at all, not an empty box (owner ruling, 2026-07-26).
  //
  // FIRST, above every visibility branch, because "nothing at all" has to mean nothing: below this line sits
  // the hidden-state branch, which still renders a toast on purpose, and that toast is annotation UI. One gate
  // for the whole component beats one guard per branch that renders something — the next branch added inherits
  // it instead of needing to remember.
  if (!available) return null

  // The ?unmark / hide-row switch gates ALL standalone chrome — the collapsed FAB and the expanded toolbar
  // alike — so it hides everything, not just the FAB (#3637621031 / #3637478399); the disable effect above
  // stops capture too. The toast still renders so the confirmation shows even after the chrome is gone.
  if (fabVisibility.visibility !== "visible") {
    // The handle renders on STATE, not platform: `handle` is created only on touch, but a desktop opening the
    // same session must still show (and be able to drag) it. Both hidden flavors leave nothing at all on
    // screen — they differ only in the exit they promise, never in pixels (see isFabHidden).
    return (
      <>
        {fabVisibility.visibility === "handle" ? (
          <FabEdgeHandle label={labels.restoreHandle} drag={fabDrag} touchCapable={touchCapable} claimFocus={claimFocus} onRestore={restoreFab} />
        ) : null}
        {statusToast ? <FabToast key={statusToast.link ?? statusToast.message} content={statusToast} copy={statusToast.copy} labels={labels} token={statusToast.token} onCopy={copyToastLink} /> : null}
      </>
    )
  }

  // Standalone chrome (visible + available). The collapsed FAB is the draggable form; enabling expands
  // the toolbar, which reuses the FAB's edge placement.
  let content: React.ReactNode = null
  if (!enabled) {
    content = (
      <button
        ref={chromeFocusRef}
        type="button"
        data-show-annotation-ui=""
        aria-label={labels.annotating}
        style={{ ...fabStyle, ...fabDrag.style }}
        {...fabDrag.pointerHandlers}
        onClick={() => {
          if (fabDrag.consumeDragClick()) return // a drag, not a click — don't open
          onEnable?.()
        }}
      >
        <AnnotateIcon />
      </button>
    )
  } else {
    content = (
      // Reuse the FAB's edge placement so the toolbar stays where the user moved it (#3637478393); clamp
      // its width and use icon-only mode tabs on touch so every control stays on-screen at ~320px (#3637478390).
      <div data-show-annotation-ui="" style={{ ...toolbarStyle, ...fabDrag.style, maxWidth: "calc(100vw - 52px)" }} onClick={(event) => event.stopPropagation()}>
        <button type="button" aria-label={exitLabel} style={toolbarIndicatorStyle} onClick={() => onDisable?.()}>
          <AnnotateIcon />
        </button>
        <ModeTab active={mode === "smart"} onClick={() => onSetMode?.("smart")} icon={<SparkleIcon />} label={labels.smart} compact={touchInput} />
        <ModeTab active={mode === "screenshot"} onClick={() => onSetMode?.("screenshot")} icon={<CameraIcon />} label={labels.screenshot} compact={touchInput} />
        <span aria-hidden="true" style={toolbarDividerStyle} />
        {/* '?' popup holds the one-line tip AND the deliberate red "hide" row(s) — the ✕ used to sit next to
            退出 and read as a second "close", so hiding is now a two-step (tap ? → tap the red row). 退出 sits
            at the far right (owner mobile order) so the row reads [toggle][Smart][截图][divider][?][退出]. */}
        <ToolbarHelp tip={labels.fabTip} hideOptions={hideOptions} triggerLabel={labels.helpTrigger} onHide={hideFab} />
        <button type="button" style={toolbarExitStyle} onClick={() => onDisable?.()}>{exitLabel}</button>
      </div>
    )
  }

  return (
    <>
      {content}
      {statusToast ? <FabToast key={statusToast.link ?? statusToast.message} content={statusToast} copy={statusToast.copy} labels={labels} token={statusToast.token} onCopy={copyToastLink} /> : null}
    </>
  )
}

/**
 * Place the '?' tooltip so it stays fully on-screen. The '?' button is not flush with the viewport edge
 * (the ✕ button + toolbar padding sit beside it), so a fixed-width popover anchored to the button can spill
 * off-screen at ~320px. Open toward whichever side has more room, cap the width to that space (≤ preferred),
 * and clamp the offset within a margin. Returns a FIXED (viewport-coordinate) style; pure, so it's unit-tested.
 */
export function tooltipPlacement(
  button: { left: number; right: number; top: number; bottom: number },
  viewport: { width: number; height: number },
  opts: { margin?: number; preferredMaxWidth?: number; estimatedHeight?: number } = {}
): React.CSSProperties {
  const margin = opts.margin ?? 12
  const preferred = opts.preferredMaxWidth ?? 280
  const estimatedHeight = opts.estimatedHeight ?? 120 // tip text + one action row — bias the above/below flip
  // Horizontal: open toward the roomier side, cap the (border-box) width to that space, clamp within a margin.
  const spaceLeft = button.right - margin // room from the viewport's left margin to the button's right edge
  const spaceRight = viewport.width - button.left - margin
  let horizontal: React.CSSProperties
  if (spaceRight >= spaceLeft) {
    const maxWidth = Math.max(0, Math.min(preferred, spaceRight))
    horizontal = { left: Math.round(Math.max(margin, Math.min(button.left, viewport.width - maxWidth - margin))), maxWidth: Math.round(maxWidth) }
  } else {
    const maxWidth = Math.max(0, Math.min(preferred, spaceLeft))
    horizontal = { right: Math.round(Math.max(margin, viewport.width - button.right)), maxWidth: Math.round(maxWidth) }
  }
  // Vertical: open above by default, but flip to whichever side actually has room. Enough room above → above;
  // else enough room below → below; else (both cramped on a short/resized viewport) the side with MORE space.
  // maxHeight is capped to the chosen side's room (paired with the popup's overflowY) so a taller-than-estimated
  // popup — extra action row or long localized copy — can't overflow the viewport in either direction.
  const spaceAbove = button.top - margin
  const spaceBelow = viewport.height - button.bottom - margin
  const openAbove = spaceAbove >= estimatedHeight ? true : spaceBelow >= estimatedHeight ? false : spaceAbove >= spaceBelow
  const vertical: React.CSSProperties = openAbove
    ? { bottom: Math.round(viewport.height - button.top + 10), maxHeight: Math.max(0, Math.round(spaceAbove - 10)) }
    : { top: Math.round(button.bottom + 10), maxHeight: Math.max(0, Math.round(spaceBelow - 10)) }
  return { position: "fixed", ...vertical, ...horizontal }
}

/**
 * The toolbar '?' affordance: click/tap to open a compact popup holding the one-line tip AND the DELIBERATE
 * red hide row(s) this device offers — one on a keyboard device (straight to hidden, shortcut recovers it),
 * two on touch (to the handle, or fully hidden). The ✕ used to sit next to 退出 and read as a second "close",
 * so users mis-clicked between them; moving hide behind a two-step (tap ? → tap the red row) removes that
 * adjacent twin. Portaled to <body> so `position: fixed` escapes the toolbar's backdrop-filter containing
 * block; closes on an outside pointer-down.
 */
function ToolbarHelp({ tip, hideOptions, triggerLabel, onHide }: { tip: string; hideOptions: Array<{ target: FabHideTarget; label: string }>; triggerLabel: string; onHide: (target: FabHideTarget) => void }) {
  const btnRef = React.useRef<HTMLButtonElement>(null)
  const popRef = React.useRef<HTMLDivElement>(null)
  const hideRowRef = React.useRef<HTMLButtonElement>(null)
  const restoreFocusRef = React.useRef(true) // false when dismissed by an outside click, so that target keeps focus
  // Snapshotted on OPEN; null means closed. It holds one property of *the moment the user opens this*: the
  // button's viewport rect, fixed-positioned off it so the popup never spills off a ~320px screen wherever the
  // draggable toolbar is docked. It used to carry a URL fragment for the hide row too; the row no longer names
  // a URL, so opening the popup no longer reads `location` at all.
  const [snapshot, setSnapshot] = React.useState<{ style: React.CSSProperties } | null>(null)
  const open = snapshot !== null
  const openTip = React.useCallback(() => {
    const button = btnRef.current
    if (!button || typeof window === "undefined") {
      setSnapshot({ style: {} })
      return
    }
    const rect = button.getBoundingClientRect()
    setSnapshot({
      style: tooltipPlacement(
        { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        { width: window.innerWidth, height: window.innerHeight },
        // Bias the above/below flip by the ACTUAL row count — a touch device shows two hide rows, so the
        // one-row estimate would pick a side that can't hold the popup and rely on maxHeight scrolling.
        { estimatedHeight: 84 + hideOptions.length * 36 }
      )
    })
  }, [hideOptions.length])
  const closeTip = React.useCallback(() => setSnapshot(null), [])
  // Close on a pointer down outside the button + popup (the popup is portaled, so it isn't a DOM descendant).
  React.useEffect(() => {
    if (!open || typeof document === "undefined") return
    function onDocPointerDown(event: PointerEvent) {
      const target = event.target as Node | null
      if ((target && btnRef.current?.contains(target)) || (target && popRef.current?.contains(target))) return
      restoreFocusRef.current = false // dismissed by an outside interaction — let that target keep its focus
      closeTip()
    }
    document.addEventListener("pointerdown", onDocPointerDown, true)
    return () => document.removeEventListener("pointerdown", onDocPointerDown, true)
  }, [open, closeTip])
  // Consume Escape while open so it CLOSES the popup instead of reaching the overlay-wide Escape handler, which
  // would otherwise disable annotation entirely. Capture phase + stopPropagation intercepts it first.
  React.useEffect(() => {
    if (!open || typeof document === "undefined") return
    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || isComposingKey(event)) return
      event.stopPropagation()
      event.preventDefault()
      closeTip()
    }
    document.addEventListener("keydown", onKeyDown, true)
    return () => document.removeEventListener("keydown", onKeyDown, true)
  }, [open, closeTip])
  // Move focus INTO the dialog on open: the hide row is portaled to end-of-body, so a keyboard Tab from the
  // trigger would otherwise skip it and land on 退出. Restore focus to whatever was focused (the trigger) on
  // close/unmount, so keyboard focus doesn't get stranded on document.body.
  React.useEffect(() => {
    if (!open || typeof document === "undefined") return
    restoreFocusRef.current = true
    const previouslyFocused = document.activeElement as HTMLElement | null
    hideRowRef.current?.focus()
    // Restore focus to the trigger on a keyboard/programmatic close (Escape, toggle); NOT when dismissed by an
    // outside click, which already moved focus to whatever the user clicked.
    return () => { if (restoreFocusRef.current) previouslyFocused?.focus?.() }
  }, [open])
  // No early return on an empty tip: the '?' now owns the hide action, so it must always render — a host that
  // suppresses the tip copy still needs a way to hide the FAB.
  return (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <button
        ref={btnRef}
        type="button"
        // A host may suppress the visible tip (empty fabTip) yet still needs the hide action here, so the
        // trigger must never fall back to its bare "?" glyph for a screen reader — name it "帮助" in that case.
        aria-label={tip || triggerLabel}
        aria-expanded={open}
        style={toolbarGlyphButtonStyle}
        onClick={() => (open ? closeTip() : openTip())}
      >
        ?
      </button>
      {snapshot && typeof document !== "undefined"
        ? createPortal(
            <div ref={popRef} role="dialog" aria-label={tip || triggerLabel} data-show-annotation-ui="" style={{ ...toolbarHelpTipStyle, ...snapshot.style }}>
              {tip ? <div style={helpTipTextStyle}>{tip}</div> : null}
              {hideOptions.map((option, index) => (
                <button
                  key={option.target}
                  ref={index === 0 ? hideRowRef : undefined}
                  type="button"
                  style={helpHideRowStyle}
                  onClick={() => { restoreFocusRef.current = false; closeTip(); onHide(option.target) }}
                >
                  <EyeOffIcon />
                  <span>{option.label}</span>
                </button>
              ))}
            </div>,
            document.body
          )
        : null}
    </span>
  )
}

function ModeTab({ active, onClick, icon, label, compact }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string; compact?: boolean }) {
  // Compact (touch / narrow): icon-only with the label as the accessible name, so the toolbar's controls
  // fit within a ~320px viewport (#3637478390).
  return (
    <button type="button" aria-pressed={active} aria-label={compact ? label : undefined} onClick={onClick} style={active ? modeTabActiveStyle : modeTabStyle}>
      {icon}
      {compact ? null : label}
    </button>
  )
}

// ── Intent chips, anchor chip, comment surface (popover / mobile bottom-sheet) ──────────

function IntentChips({ options, value, disabled = false, onChange }: { options: AnnotationIntentOption[]; value: string; disabled?: boolean; onChange: (intent: string) => void }) {
  return (
    <div style={intentChipsStyle}>
      {options.map((option) => {
        const selected = option.intent === value
        return (
          // onMouseDown preventDefault: don't take focus on a mouse press, so a clicked-then-unselected
          // chip shows no lingering focus ring (renders identical to its siblings). Keyboard Tab focus
          // is unaffected, so the ring still shows for keyboard users.
          <button key={option.intent} type="button" disabled={disabled} aria-pressed={selected} onMouseDown={(event) => event.preventDefault()} onClick={() => onChange(option.intent)} style={disabled ? { ...(selected ? intentChipActiveStyle : intentChipStyle), cursor: "not-allowed", opacity: 0.55 } : selected ? intentChipActiveStyle : intentChipStyle}>
            <IntentIcon intent={option.intent} />
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

function AnchorChip({ label }: { label: string }) {
  return (
    <span style={anchorChipStyle}>
      <AnchorIcon />
      <span style={anchorChipTextStyle}>{label}</span>
    </span>
  )
}

/**
 * The comment container: a positioned popover on desktop, a bottom sheet on mobile (design urZTa).
 * Capped height with a scrollable body and a PINNED footer, so a long anchor label / comment list
 * can never push the send row off-screen (mobile overflow fix, §4).
 */
function CommentSurface({ anchorRect, cramped, onClose, footer, children, width = COMMENT_CARD_WIDTH }: { anchorRect: MarkAnchorRect; cramped: boolean; onClose: () => void; footer?: React.ReactNode; children: React.ReactNode; width?: number }) {
  // Keyboard isolation: keep keys typed in the card from reaching host-page shortcuts (`/`, arrows,
  // Cmd/Ctrl+K, …). Escape stays overlay-owned → cancel the card. Enter-to-send is handled on the
  // smart textarea before this bubble-phase guard stops propagation.
  const keyGuard = {
    onKeyDown: (event: React.KeyboardEvent) => {
      event.stopPropagation()
      if (event.key === "Escape" && !isComposingKey(event)) {
        event.preventDefault()
        onClose()
      }
    },
    onKeyUp: (event: React.KeyboardEvent) => event.stopPropagation()
  }
  const inner = (
    <>
      <button type="button" aria-label="Close" onClick={onClose} style={closeButtonStyle}>×</button>
      <div style={commentBodyStyle}>{children}</div>
      {footer ? <div style={commentFooterStyle}>{footer}</div> : null}
    </>
  )
  if (cramped) {
    return (
      <div data-show-annotation-ui="" role="dialog" style={sheetStyle} onClick={(event) => event.stopPropagation()} {...keyGuard}>
        <div style={sheetHandleStyle} />
        {inner}
      </div>
    )
  }
  const top = Math.min(window.innerHeight - 260, Math.max(12, anchorRect.y + anchorRect.height + 10))
  const left = Math.min(window.innerWidth - width - 12, Math.max(12, anchorRect.x))
  return (
    <div data-show-annotation-ui="" role="dialog" style={{ ...popoverStyle, top, left, width }} onClick={(event) => event.stopPropagation()} {...keyGuard}>
      {inner}
    </div>
  )
}

// ── Screenshot chrome: spotlit region frame + numbered pins + batch card ────────────────

function ScreenshotRegionFrame({ rect, label, showHandles }: { rect: MarkAnchorRect; label: string; showHandles?: boolean }) {
  return (
    <div data-show-annotation-ui="" style={{ ...regionFrameStyle, left: rect.x, top: rect.y, width: Math.max(rect.width, 1), height: Math.max(rect.height, 1) }}>
      <span style={regionLabelStyle}>
        <CameraIcon />
        {label}
      </span>
      {showHandles ? REGION_HANDLES.map((corner) => <span key={corner} style={{ ...regionHandleStyle, ...regionHandlePosition(corner) }} />) : null}
    </div>
  )
}

function NumberPin({ point, tone, label, pending }: { point: { x: number; y: number }; tone: AnnotationMarkerTone; label: number | string; pending?: boolean }) {
  const accent = tone === "assistant" ? COLORS.agent : COLORS.human
  return (
    <div
      data-show-annotation-ui=""
      style={{
        position: "fixed",
        left: point.x - 13,
        top: point.y - 13,
        width: 26,
        height: 26,
        borderRadius: 999,
        display: "grid",
        placeItems: "center",
        font: `600 12px/1 ${FONT_STACK}`,
        color: COLORS.onAccent,
        background: accent,
        border: `2px solid ${COLORS.surface}`,
        boxShadow: `0 4px 14px ${accent}55`,
        opacity: pending ? 0.7 : 1,
        pointerEvents: "none",
        zIndex: MARKER_Z
      }}
    >
      {label}
    </div>
  )
}

type ScreenshotBatchCardProps = {
  draft: ScreenshotDraft
  comment: string
  commentKey: number
  submitting: boolean
  voiceBusy: boolean
  voiceInput?: AnnotationVoiceAdapter
  // Complete: mergeAnnotationLabels() filled every field at the overlay boundary, so nothing downstream re-checks.
  labels: Required<AnnotationOverlayLabels>
  onCommentChange: (value: string) => void
  onVoiceBusyChange: (busy: boolean) => void
  onAddComment: () => void
  onRemoveItem: (id: string) => void
  onRetake: () => void
  onSend: () => void
}

/** Scrollable body of the screenshot batch card (header, preview, numbered comment list, input). */
function ScreenshotBatchBody({ draft, comment, commentKey, submitting, voiceInput, labels, onCommentChange, onVoiceBusyChange, onRemoveItem }: Pick<ScreenshotBatchCardProps, "draft" | "comment" | "commentKey" | "submitting" | "voiceInput" | "labels" | "onCommentChange" | "onVoiceBusyChange" | "onRemoveItem">) {
  const touchInput = useTouchInput() // ≥16px input font on touch so iOS doesn't focus-zoom the send button off-screen
  return (
    <>
      <div style={batchHeaderStyle}>
        <CameraIcon />
        <span style={{ fontWeight: 600 }}>{labels.screenshotTitle(draft.items.length)}</span>
      </div>
      {draft.capture?.dataUrl ? <img src={draft.capture.dataUrl} alt="" style={screenshotPreviewStyle} /> : null}
      {draft.items.length ? (
        <ol style={screenshotListStyle}>
          {draft.items.map((item) => (
            <li key={item.id} style={screenshotListItemStyle}>
              <span style={listNumberStyle}>{item.label}</span>
              <span style={listCommentStyle}>{item.comment}</span>
              <button type="button" aria-label="Remove" style={inlineDeleteStyle} onClick={() => onRemoveItem(item.id!)}><TrashIcon /></button>
            </li>
          ))}
        </ol>
      ) : null}
      <AnnotationVoiceTextarea
        key={commentKey}
        placeholder={labels.screenshotCommentPlaceholder}
        value={comment}
        onValueChange={onCommentChange}
        voiceInput={voiceInput}
        labels={labels}
        disabled={submitting}
        onVoiceBusyChange={onVoiceBusyChange}
        style={touchInput ? overlayTextareaTouchStyle : overlayTextareaStyle}
      />
    </>
  )
}

/** Pinned footer of the screenshot batch card (retake / add comment / send batch). */
function ScreenshotBatchFooter({ draft, comment, submitting, voiceBusy, labels, onAddComment, onRetake, onSend }: Pick<ScreenshotBatchCardProps, "draft" | "comment" | "submitting" | "voiceBusy" | "labels" | "onAddComment" | "onRetake" | "onSend">) {
  return (
    <div style={cardFooterStyle}>
      <button type="button" onClick={onRetake} style={secondaryButtonStyle}>
        <RetakeIcon />
        {labels.retake}
      </button>
      <div style={{ display: "flex", gap: 8 }}>
        <button type="button" disabled={voiceBusy || !comment.trim()} onClick={onAddComment} style={disabledButtonStyle(ghostButtonStyle, voiceBusy || !comment.trim())}>{labels.addComment}</button>
        <button type="button" disabled={submitting || voiceBusy || draft.items.length === 0} onClick={onSend} style={disabledButtonStyle(primaryButtonStyle, submitting || voiceBusy || draft.items.length === 0)}>
          <SendIcon />
          {submitting ? "…" : labels.sendBatch(draft.items.length)}
        </button>
      </div>
    </div>
  )
}

// Two ORTHOGONAL concerns, deliberately NOT one flag (they diverge on a narrow desktop window):
//  • TOUCH INPUT — the primary pointer is coarse with no hover, so there's no hardware keyboard/Esc
//    to rely on. Drives Enter-to-send suppression, the Esc-vs-tap exit label, and touch-scroll locks.
//    Never width-based: a narrow desktop window still has a keyboard.
//  • CRAMPED LAYOUT — the comment card should use the bottom sheet instead of the fixed-width popover:
//    a touch device OR a viewport too narrow (≤640px) for the 340px popover (which would clip
//    off-screen). Layout-only — it must NOT gate keyboard affordances.
const TOUCH_INPUT_QUERY = "(hover: none) and (pointer: coarse)"
const CRAMPED_LAYOUT_QUERY = `${TOUCH_INPUT_QUERY}, (max-width: 640px)`
//  • TOUCH-CAPABLE — the device HAS a coarse pointer at all (`any-pointer`), even when the PRIMARY one is a
//    mouse/trackpad. This is deliberately broader than TOUCH_INPUT_QUERY: a hybrid laptop with a touchscreen
//    is `pointer: fine` (primary) but `any-pointer: coarse`. Sizes only the edge-handle hit target, which the
//    user may tap by finger regardless of the primary pointer — it must NOT gate keyboard/layout behavior.
export const TOUCH_CAPABLE_QUERY = "(any-pointer: coarse)"

/** Touch-primary input (coarse pointer, no hover); incl. iPad+keyboard, without UA sniffing. */
function useTouchInput() {
  return useMediaQuery(TOUCH_INPUT_QUERY)
}

/** Device HAS a touchscreen (`any-pointer: coarse`), incl. mouse-primary hybrids — sizes the handle hit box. */
function useTouchCapable() {
  return useMediaQuery(TOUCH_CAPABLE_QUERY)
}

/** Use the bottom-sheet layout: touch device OR a viewport too narrow for the popover (#534). */
function useCrampedLayout() {
  return useMediaQuery(CRAMPED_LAYOUT_QUERY)
}

function useMediaQuery(query: string) {
  const [matches, setMatches] = React.useState(() => matchMediaQuery(query))
  React.useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const media = window.matchMedia(query)
    const update = () => setMatches(media.matches)
    update()
    media.addEventListener("change", update)
    return () => media.removeEventListener("change", update)
  }, [query])
  return matches
}

function matchMediaQuery(query: string) {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false
  return window.matchMedia(query).matches
}

/**
 * Lock page scrolling (body/html `overflow: hidden` + `overscroll-behavior: contain`) while `active`,
 * restoring the prior inline values on release. When `touchGuardSelector` is given, also cancel touch
 * scrolling that originates inside a matching element (the screenshot drag surface) so a drag draws
 * instead of scrolling — scoped, so a portaled card elsewhere stays scrollable (#242). Never sets
 * `touch-action` on <body> for the same reason. Used for both the screenshot-framing lock (touch-only)
 * and the smart comment-card lock (all input types); the gating lives at each call site.
 */
function usePageScrollLock(active: boolean, touchGuardSelector?: string) {
  React.useEffect(() => {
    if (!active || typeof document === "undefined") return
    const body = document.body
    const html = document.documentElement
    const previous = {
      bodyOverflow: body.style.overflow,
      bodyOverscroll: body.style.overscrollBehavior,
      bodyPaddingRight: body.style.paddingRight,
      htmlOverflow: html.style.overflow
    }
    // Compensate the vertical scrollbar width with body padding BEFORE hiding overflow: removing a
    // classic (non-overlay) scrollbar would otherwise shrink the content box and reflow the page,
    // drifting the viewport-anchored marker/card off the just-selected element (#720). Overlay
    // scrollbars report 0 width → no padding added (no-op, e.g. the touch screenshot path).
    const scrollbarWidth = window.innerWidth - html.clientWidth
    if (scrollbarWidth > 0) {
      const currentPaddingRight = parseFloat(window.getComputedStyle(body).paddingRight) || 0
      body.style.paddingRight = `${currentPaddingRight + scrollbarWidth}px`
    }
    body.style.overflow = "hidden"
    body.style.overscrollBehavior = "contain"
    html.style.overflow = "hidden"
    let blockTouchScroll: ((event: TouchEvent) => void) | undefined
    if (touchGuardSelector) {
      blockTouchScroll = (event: TouchEvent) => {
        if (event.target instanceof Element && event.target.closest(touchGuardSelector)) {
          event.preventDefault()
        }
      }
      document.addEventListener("touchmove", blockTouchScroll, { passive: false })
    }
    return () => {
      body.style.overflow = previous.bodyOverflow
      body.style.overscrollBehavior = previous.bodyOverscroll
      body.style.paddingRight = previous.bodyPaddingRight
      html.style.overflow = previous.htmlOverflow
      if (blockTouchScroll) document.removeEventListener("touchmove", blockTouchScroll)
    }
  }, [active, touchGuardSelector])
}

export function AgentMarkLayer(props: AgentMarkLayerProps) {
  // A custom `renderMark` keeps the original simple layer (backward compatible). The default path is
  // the Phase 2 conversation lifecycle: unread violet dot → answer bubble → read-retire + aggregate badge.
  if (props.renderMark) return <LegacyAgentMarkLayer {...props} renderMark={props.renderMark} />
  return (
    <AgentMarkConversation
      events={props.events}
      scope={props.scope}
      className={props.className}
      canAnnotate={props.canAnnotate}
      host={props.host ?? "standalone"}
    />
  )
}

function LegacyAgentMarkLayer({ events, scope, className, renderMark }: AgentMarkLayerProps & { renderMark: NonNullable<AgentMarkLayerProps["renderMark"]> }) {
  const context = React.useContext(ShowSessionContext)
  const sourceEvents = events ?? context?.events ?? []
  const tick = useViewportTick()
  const marks = React.useMemo(() => {
    void tick
    if (typeof document === "undefined") return []
    // Shape-tolerant + null-safe like the default path: read the mark via agentMarkOf (event.mark OR
    // the on-wire payload) and resolve anchors through resolveAgentMarkAnchor (R5).
    const latestByMark = new Map<string, { event: AssistantMarkLayerEvent; mark: AgentMark }>()
    for (const event of sourceEvents) {
      if (!event.type.startsWith("assistant.mark.")) continue
      const mark = agentMarkOf(event)
      if (!mark) continue
      if (scope && markAttributeName(mark.scope) !== markAttributeName(scope)) continue
      latestByMark.set(`${mark.scope}:${mark.id}`, { event: event as AssistantMarkLayerEvent, mark })
    }
    return Array.from(latestByMark.values())
      .map(({ event, mark }) => {
        const anchor = resolveAgentMarkAnchor(event, sourceEvents)
        const resolved = anchor ? resolveAnchor(anchor, document) : undefined
        if (!resolved?.rect) return undefined
        return { event, rect: resolved.rect, hidden: event.type === "assistant.mark.resolved" || mark.status === "resolved" }
      })
      .filter((item): item is { event: AssistantMarkLayerEvent; rect: MarkAnchorRect; hidden: boolean } => item !== undefined && !item.hidden)
  }, [scope, sourceEvents, tick])

  if (typeof document === "undefined" || marks.length === 0) return null
  return createPortal(
    <div className={className} data-show-agent-mark-layer="" style={layerStyle}>
      {marks.map(({ event, rect }) => (
        // Hand the custom renderer a canonical mark-shaped event so renderers reading event.mark don't
        // throw on a payload-shaped live event (#282).
        <React.Fragment key={event.id}>{renderMark(normalizeAgentMarkEvent(event), rect)}</React.Fragment>
      ))}
    </div>,
    document.body
  )
}

// ── Phase 2 agent reverse-mark conversation lifecycle ───────────────────────────────────

type MarkCandidate = {
  readKey: string
  kind: "reply" | "note" | "attribute-note"
  body: string
  targetLabel: string
  createdAt: string
  anchor: ShowAnchor | undefined
  /** Read on a prior load (event-backed resolve, or a persisted read token) ⇒ not rendered unless re-read this view. */
  retiredAtLoad: boolean
  event?: ReducedAgentMark["event"]
  /** Normalized mark (shape-agnostic: event.mark ?? on-wire payload) for the read-receipt POST. */
  mark?: ReducedAgentMark["mark"]
}
type ResolvedMarkCandidate = MarkCandidate & { rect?: MarkAnchorRect; element?: Element; anchored: boolean; read: boolean }
type AttributeNoteMark = { anchor: ShowAnchor; text: string }

/** Scan the page for declarative `agent-note="<text>"` elements, re-scanning on DOM mutation (mirrors
 *  useMarkRegistry). One descriptor per element: its anchor + the note text. */
function useAttributeNoteMarks(scope?: string): AttributeNoteMark[] {
  const [version, setVersion] = React.useState(0)
  React.useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
    const observer = new MutationObserver(() => setVersion((value) => value + 1))
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: [AGENT_NOTE_ATTRIBUTE] })
    return () => observer.disconnect()
  }, [])
  return React.useMemo(() => {
    void version
    if (typeof document === "undefined") return []
    const notes: AttributeNoteMark[] = []
    for (const element of Array.from(document.querySelectorAll(`[${AGENT_NOTE_ATTRIBUTE}]`))) {
      const text = (element.getAttribute(AGENT_NOTE_ATTRIBUTE) ?? "").trim()
      if (!text) continue
      notes.push({ anchor: collectElementContext(element, { scope }), text })
    }
    return notes
  }, [scope, version])
}

function AgentMarkConversation({ events, scope, className, canAnnotate, host }: {
  events?: ShowEvent[]
  scope?: string
  className?: string
  canAnnotate?: boolean
  host: AnnotationHost
}) {
  const context = React.useContext(ShowSessionContext)
  const sourceEvents = events ?? context?.events ?? []
  const sessionId = context?.config.sessionId
  // Gate the read-receipt POST on an ACTUAL write token, resolved the SAME way submitShowEvent does —
  // the provider token OR the injected `__AVIBE_SHOW__.writeToken` runtime fallback (#276) — not the
  // `available`/authenticated hint (true before the /__show/me probe populates a token, #572). No
  // token ⇒ localStorage path (durable on this device); when a token exists, reads POST cross-device.
  // `canAnnotate === false` is an explicit anonymous opt-out.
  const writeToken = context?.config.writeToken ?? readRuntimeConfig().writeToken
  const canPost = canAnnotate !== false && Boolean(writeToken)
  const tick = useViewportTick()
  const attributeNotes = useAttributeNoteMarks(scope)
  const storage = React.useMemo(() => safeLocalStorage(), [])
  const readTokensAtLoad = React.useMemo(() => loadReadTokens(sessionId, storage), [sessionId, storage])
  const [readInView, setReadInView] = React.useState<ReadonlySet<string>>(() => new Set())
  // Versions the user cleared with "mark all read": gone from this view at once, as a read receipt makes
  // them gone after a reload. Keyed by version so an agent re-mark of the same target shows again.
  const [clearedInView, setClearedInView] = React.useState<ReadonlySet<string>>(() => new Set())
  const [expandedKey, setExpandedKey] = React.useState<string | null>(null)
  const [listOpen, setListOpen] = React.useState(false)
  const [flashKey, setFlashKey] = React.useState<string | null>(null)
  const flashTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  React.useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current) }, [])

  const candidates = React.useMemo<MarkCandidate[]>(() => {
    const list: MarkCandidate[] = []
    for (const reduced of reduceAgentMarkEvents(sourceEvents, scope)) {
      // VERSIONED read key (identity + a TRUE version: the winning mark id, else its createdAt): the
      // anonymous-viewer localStorage read path must hide only the exact version read, so an agent
      // re-mark (new mark id, even same body) shows again as unread rather than inheriting the prior
      // read token (#67/#288). The logged-in path is event-backed via resolvedByEvent (newest-wins).
      // Read mark fields from the shape-agnostic reduced.mark (event.mark OR the on-wire payload) — never
      // reduced.event.mark, which is undefined for the live backend's payload-shaped events (R5).
      const readKey = `${reduced.identity}#${reduced.mark.id || reduced.createdAt}`
      list.push({
        readKey,
        kind: reduced.kind,
        body: reduced.mark.body,
        targetLabel: reduced.mark.target || (reduced.kind === "reply" ? "回应" : "标注"),
        createdAt: reduced.createdAt,
        // Canonical anchor resolution (event anchor → reply's referenced annotation anchor → target via
        // targetToAnchor, which handles the SDK mark-id form and selectors) — no hand-rolled selector (#257/#283).
        anchor: resolveAgentMarkAnchor(reduced.event, sourceEvents),
        // event-backed read (cross-device) OR an anonymous viewer's persisted (versioned) localStorage read.
        retiredAtLoad: reduced.resolvedByEvent || readTokensAtLoad.has(readKey),
        event: reduced.event,
        mark: reduced.mark
      })
    }
    for (const note of attributeNotes) {
      const anchorId = note.anchor.mark ?? note.anchor.selector ?? note.anchor.textQuote ?? note.text
      const token = attributeNoteReadToken(scope ?? note.anchor.scope, anchorId, note.text)
      list.push({
        readKey: token,
        kind: "attribute-note",
        body: note.text,
        targetLabel: note.anchor.label ?? anchorId,
        createdAt: "",
        anchor: note.anchor,
        retiredAtLoad: readTokensAtLoad.has(token)
      })
    }
    // Newest event marks first; attribute notes (no timestamp) sort last, keeping DOM order.
    return list.sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
  }, [sourceEvents, scope, attributeNotes, readTokensAtLoad])

  const resolved = React.useMemo<ResolvedMarkCandidate[]>(() => {
    void tick
    if (typeof document === "undefined") return []
    return candidates
      .map((candidate) => {
        const anchorResult = candidate.anchor ? resolveAnchor(candidate.anchor, document) : undefined
        // Trust any resolution except `missing` — incl. area/screenshot region rects with no element
        // (a reply to a human area selection, #72). Only `missing` (stale fallback rect) is routed to
        // the badge list, and its stale rect is dropped so the bubble never opens at a guessed position
        // (#69). Never guess-pin (spec rule 4 / D6).
        const anchored = anchorResult ? isMarkAnchored(anchorResult.confidence, Boolean(anchorResult.rect)) : false
        return { ...candidate, rect: anchored ? anchorResult?.rect : undefined, element: anchorResult?.element, anchored, read: readInView.has(candidate.readKey) }
      })
      // Retired on a fresh load and not re-read this view ⇒ gone (created − resolved on replay).
      .filter((candidate) => !clearedInView.has(markVersionKey(candidate)) && (!candidate.retiredAtLoad || candidate.read))
  }, [candidates, readInView, clearedInView, tick])

  const partition = React.useMemo(() => partitionAgentMarks(resolved, 5), [resolved])
  const rendered = React.useMemo(
    () => [...partition.inlineUnread, ...partition.inlineRead, ...partition.overflow, ...partition.failed],
    [partition]
  )

  // Optimistic read-state is only durable once the backend ACCEPTS the receipt. If the POST fails
  // (non-2xx — e.g. `mark_version_conflict`), ROLL BACK to unread so the badge is honest and the user
  // can retry; never persist a read-state the backend rejected (cross-device divergence otherwise).
  const rollbackRead = React.useCallback((candidate: ResolvedMarkCandidate) => {
    setReadInView((prev) => reconcileReadReceipt(prev, candidate.readKey, "rollback"))
    setClearedInView((prev) => reconcileReadReceipt(prev, markVersionKey(candidate), "rollback"))
  }, [])

  // Read receipt: event-backed, cross-device. Author is stamped server-side (the reading user).
  // Empty message content ⇒ metadata-only: the runtime's recordShowEvent skips empty content, so
  // opening a bubble never re-appends the answer to chat history (#61). The bubble reads the mark
  // body directly, so the answer is still shown. Uses the normalized mark (shape-agnostic, R5).
  const sendReadReceipt = React.useCallback(async (candidate: ResolvedMarkCandidate) => {
    if (!candidate.mark || !context) return
    try {
      await context.submitEvent({
        type: "assistant.mark.resolved",
        mark: candidate.mark,
        anchor: candidate.event?.anchor,
        message: { role: "assistant", content: "" }
      })
    } catch {
      rollbackRead(candidate)
    }
  }, [context, rollbackRead])

  const markRead = React.useCallback((candidate: ResolvedMarkCandidate) => {
    if (readInView.has(candidate.readKey)) return
    setReadInView((prev) => reconcileReadReceipt(prev, candidate.readKey, "read"))
    // Declarative note (no event identity) or anonymous viewer (cannot POST) ⇒ localStorage only.
    const plan = planAgentMarkReads([candidate], canPost)
    writeReadTokens(sessionId, storage, plan.localTokens)
    for (const receipt of plan.receipts) void sendReadReceipt(receipt)
  }, [readInView, canPost, sessionId, storage, sendReadReceipt])

  // "Mark all read": every listed mark leaves this view at once, and each unread one is read exactly
  // as opening it would read it — one receipt per event-backed mark (so every open client retires it
  // through the event stream), local tokens otherwise. A rejected receipt brings its mark back unread.
  const markAllRead = React.useCallback((marks: readonly ResolvedMarkCandidate[]) => {
    const plan = planAgentMarkReads(marks, canPost)
    setClearedInView((prev) => new Set([...prev, ...marks.map(markVersionKey)]))
    setExpandedKey(null)
    setListOpen(false)
    writeReadTokens(sessionId, storage, plan.localTokens)
    void forEachWithLimit(plan.receipts, READ_RECEIPT_CONCURRENCY, sendReadReceipt)
  }, [canPost, sessionId, storage, sendReadReceipt])

  const openMark = React.useCallback((candidate: ResolvedMarkCandidate) => {
    setExpandedKey(candidate.readKey)
    markRead(candidate)
  }, [markRead])

  const openFromList = React.useCallback((candidate: ResolvedMarkCandidate) => {
    if (candidate.element && typeof candidate.element.scrollIntoView === "function") {
      try { candidate.element.scrollIntoView({ behavior: "smooth", block: "center" }) } catch { /* older browsers */ }
      setFlashKey(candidate.readKey)
      if (flashTimer.current) clearTimeout(flashTimer.current)
      flashTimer.current = setTimeout(() => setFlashKey(null), 1200)
    }
    openMark(candidate)
  }, [openMark])

  if (typeof document === "undefined" || rendered.length === 0) return null
  const expanded = rendered.find((candidate) => candidate.readKey === expandedKey) ?? null
  const flashed = flashKey ? rendered.find((candidate) => candidate.readKey === flashKey && candidate.rect) : undefined
  return createPortal(
    <div className={className} data-show-agent-mark-layer="" style={layerStyle}>
      {partition.inlineUnread.map((candidate) =>
        candidate.rect ? <MarkDot key={candidate.readKey} rect={candidate.rect} read={false} onClick={() => openMark(candidate)} /> : null
      )}
      {partition.inlineRead.map((candidate) =>
        candidate.rect ? <MarkDot key={candidate.readKey} rect={candidate.rect} read onClick={() => openMark(candidate)} /> : null
      )}
      {flashed?.rect ? <AnnotationMarker rect={flashed.rect} tone="assistant" variant="selected" /> : null}
      {partition.showBadge ? <MarkBadge count={partition.unreadCount} host={host} sessionId={sessionId} onClick={() => setListOpen((value) => !value)} /> : null}
      {listOpen ? (
        <MarkList
          marks={rendered}
          unreadCount={partition.unreadCount}
          host={host}
          onOpen={openFromList}
          onMarkAllRead={() => markAllRead(rendered)}
          onClose={() => setListOpen(false)}
        />
      ) : null}
      {expanded ? <MarkBubble mark={expanded} onClose={() => setExpandedKey(null)} /> : null}
    </div>,
    document.body
  )
}

function MarkDot({ rect, read, onClick }: { rect: MarkAnchorRect; read: boolean; onClick: () => void }) {
  const size = read ? 12 : 16
  return (
    <button
      type="button"
      data-show-annotation-ui=""
      aria-label="Agent 标注"
      onClick={onClick}
      style={{
        position: "fixed",
        left: rect.x + rect.width - size / 2,
        top: rect.y - size / 2,
        width: size,
        height: size,
        padding: 0,
        borderRadius: 999,
        cursor: "pointer",
        boxSizing: "border-box",
        border: `2px solid ${COLORS.surface}`,
        background: read ? COLORS.resolved : COLORS.agent,
        boxShadow: read ? "none" : `0 0 0 4px ${COLORS.agent}33, 0 4px 14px ${COLORS.agent}55`,
        pointerEvents: "auto",
        zIndex: MARKER_Z,
        transition: "background 160ms ease, box-shadow 160ms ease, width 160ms ease, height 160ms ease"
      }}
    />
  )
}

function MarkBubble({ mark, onClose }: { mark: ResolvedMarkCandidate; onClose: () => void }) {
  const width = 320
  const rect = mark.rect
  const left = rect ? Math.min(window.innerWidth - width - 12, Math.max(12, rect.x)) : Math.max(12, (window.innerWidth - width) / 2)
  const top = rect ? Math.min(window.innerHeight - 180, Math.max(12, rect.y + rect.height + 12)) : Math.max(12, window.innerHeight / 2 - 90)
  // Cap the fixed bubble to the space below its top edge and scroll the body, so a long agent answer
  // is never cut off past the viewport (the bubble is position:fixed, so page scroll can't reach it) (#576).
  const maxHeight = Math.max(140, window.innerHeight - top - 16)
  return (
    <div data-show-annotation-ui="" role="dialog" onClick={(event) => event.stopPropagation()} style={{ ...markBubbleStyle, left, top, width, maxHeight }}>
      <div style={markBubbleHeaderStyle}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span style={markBubbleAvatarStyle}><BotMessageSquareIcon size={13} /></span>
          <strong style={{ font: `600 13px/1 ${FONT_STACK}` }}>Agent</strong>
          {mark.createdAt ? <span style={{ color: MARK_CHROME.faint, font: `400 12px/1 ${FONT_STACK}` }}>{formatRelativeTime(mark.createdAt)}</span> : null}
        </span>
        <MarkIconButton label="Close" onClick={onClose}><XIcon size={15} /></MarkIconButton>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto", font: `400 13.5px/1.55 ${FONT_STACK}`, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
        {mark.body}
        {!mark.anchored ? <div style={{ marginTop: 8, color: MARK_CHROME.faint, font: `400 12px/1.4 ${FONT_STACK}` }}>原位置已更新</div> : null}
      </div>
    </div>
  )
}

function MarkBadge({ count, host, sessionId, onClick }: { count: number; host: AnnotationHost; sessionId?: string; onClick: () => void }) {
  const drag = useDraggable("badge", sessionId, MARK_BADGE_HEIGHT)
  const label = `${count} 条 Agent 标注待读`
  return (
    <button
      type="button"
      data-show-annotation-ui=""
      aria-label={label}
      title={label}
      {...drag.pointerHandlers}
      onClick={() => {
        if (drag.consumeDragClick()) return // a drag, not a tap — don't open the list
        onClick()
      }}
      // Default: right-aligned above the annotate button (or in its corner when the host owns that
      // control); a saved/dragged position overrides it.
      style={{ ...markBadgeStyle, bottom: markBadgeBottom(host), ...drag.style }}
    >
      <span style={markUnreadDotStyle} />
      <span style={{ fontVariantNumeric: "tabular-nums" }}>{count > 99 ? "99+" : count}</span>
      <span style={{ marginLeft: -2, color: MARK_CHROME.muted, fontWeight: 500 }}>条标注</span>
    </button>
  )
}

function MarkList({ marks, unreadCount, host, onOpen, onMarkAllRead, onClose }: {
  marks: ResolvedMarkCandidate[]
  unreadCount: number
  host: AnnotationHost
  onOpen: (mark: ResolvedMarkCandidate) => void
  onMarkAllRead: () => void
  onClose: () => void
}) {
  const cramped = useCrampedLayout()
  const placement: React.CSSProperties = cramped
    ? { left: 0, right: 0, bottom: 0, width: "100%", maxHeight: "72vh", borderRadius: "20px 20px 0 0", paddingBottom: "env(safe-area-inset-bottom)" }
    : { right: MARK_CHROME_INSET, bottom: markBadgeBottom(host) + MARK_BADGE_HEIGHT + 10, width: 360, maxHeight: "min(60vh, 540px)", borderRadius: 16 }
  const panel = (
    <div
      data-show-annotation-ui=""
      role="dialog"
      aria-label="Agent 标注"
      onClick={(event) => event.stopPropagation()}
      // overflow:hidden keeps the end fade inside the rounded corners.
      style={{ ...markFloatingStyle, ...placement, position: "fixed", boxSizing: "border-box", display: "flex", flexDirection: "column", overflow: "hidden", pointerEvents: "auto", zIndex: CARD_Z }}
    >
      {cramped ? <div style={markSheetHandleStyle} /> : null}
      {/* The header stays put while the rows scroll, so "mark all read" is reachable anywhere in a long list. */}
      <div style={{ ...markListHeaderStyle, padding: cramped ? "10px 12px 8px 18px" : "12px 10px 8px 16px" }}>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <strong style={{ font: `600 14px/1 ${FONT_STACK}` }}>Agent 标注</strong>
          {unreadCount > 0 ? <span style={markListCountStyle}>{unreadCount} 未读</span> : null}
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flex: "0 0 auto" }}>
          {unreadCount > 0 ? (
            <button type="button" data-show-mark-all-read="" onClick={onMarkAllRead} style={markListActionStyle}>
              <CheckCheckIcon size={14} />全部已读
            </button>
          ) : null}
          <MarkIconButton label="Close" onClick={onClose}><XIcon size={16} /></MarkIconButton>
        </span>
      </div>
      <div style={markListScrollStyle}>
        {marks.map((mark) => (
          // On a phone the sheet covers the page, so opening a mark closes it first: the answer bubble
          // opens beside its element instead of underneath the sheet.
          <button key={mark.readKey} type="button" onClick={() => { if (cramped) onClose(); onOpen(mark) }} style={markListRowStyle}>
            <span style={mark.read ? markReadDotStyle : { ...markUnreadDotStyle, marginTop: 6 }} />
            <span style={{ flex: 1, minWidth: 0, display: "grid", gap: 4 }}>
              <span style={{ ...markListBodyStyle, fontWeight: mark.read ? 400 : 500, color: mark.read ? MARK_CHROME.muted : MARK_CHROME.text }}>{mark.body}</span>
              <span style={markListMetaStyle}>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{mark.anchored ? mark.targetLabel : "原位置已更新"}</span>
                {mark.createdAt ? <><span aria-hidden>·</span><span style={{ flex: "0 0 auto" }}>{formatRelativeTime(mark.createdAt)}</span></> : null}
              </span>
            </span>
          </button>
        ))}
        {/* End fade: pinned to the bottom while rows pass under it, so a cut-off row reads as "more below";
            in flow it is the list's end padding, so the last row is never faded once scrolled to. */}
        <div aria-hidden style={markListFadeStyle} />
      </div>
    </div>
  )
  if (!cramped) return panel
  // Phone: a bottom sheet over a light scrim, portaled to the body so it covers the annotate button
  // (the mark layer is its own stacking context below the chrome). Tapping the scrim closes it.
  return createPortal(
    <div data-show-annotation-ui="" style={{ position: "fixed", inset: 0, zIndex: CARD_Z, pointerEvents: "auto" }}>
      <div onClick={onClose} style={markSheetScrimStyle} />
      {panel}
    </div>,
    document.body
  )
}

function MarkIconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" aria-label={label} title={label} onClick={onClick} style={markIconButtonStyle}>{children}</button>
}

/** Badge resting bottom: above the standalone annotate button (52px at bottom 26, plus a 12px gap), or in
 *  the corner when an embedding host owns the annotate control. */
function markBadgeBottom(host: AnnotationHost): number {
  return host === "embedded" ? MARK_CHROME_INSET : MARK_CHROME_INSET + 52 + 12
}

function formatRelativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return ""
  const minutes = Math.floor((Date.now() - then) / 60000)
  if (minutes < 1) return "刚刚"
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

function loadReadTokens(sessionId: string | undefined, storage: AnnotationModeStorage | undefined): Set<string> {
  if (!storage) return new Set()
  try {
    const raw = storage.getItem(agentMarkReadStorageKey(sessionId))
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? new Set(parsed.filter((token): token is string => typeof token === "string")) : new Set()
  } catch {
    return new Set()
  }
}

/** A mark's version identity: event-backed marks add the active version's event id to the read key,
 *  since a CLI re-mark keeps its stable mark id; a declarative note's read key already hashes its text. */
function markVersionKey(candidate: MarkCandidate): string {
  return candidate.event?.id ? `${candidate.readKey}@${candidate.event.id}` : candidate.readKey
}

/** At most this many read receipts in flight at once, so clearing dozens of marks stays gentle. */
const READ_RECEIPT_CONCURRENCY = 4

async function forEachWithLimit<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) await run(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}

function writeReadTokens(sessionId: string | undefined, storage: AnnotationModeStorage | undefined, newTokens: readonly string[]): void {
  if (!storage || newTokens.length === 0) return
  try {
    const tokens = loadReadTokens(sessionId, storage)
    const before = tokens.size
    for (const token of newTokens) tokens.add(token)
    if (tokens.size === before) return
    storage.setItem(agentMarkReadStorageKey(sessionId), JSON.stringify(Array.from(tokens)))
  } catch {
    // Best-effort: storage may be unavailable or full. Losing read state must never break rendering.
  }
}

export function AnnotationMarker({ rect, tone = "human", variant = "selected", label, badge, children }: AnnotationMarkerProps) {
  const accent = tone === "assistant" ? COLORS.agent : tone === "resolved" ? COLORS.resolved : COLORS.human
  const hover = variant === "hover"
  return (
    <div
      data-show-annotation-ui=""
      style={{
        position: "fixed",
        left: rect.x,
        top: rect.y,
        width: Math.max(rect.width, 12),
        height: Math.max(rect.height, 12),
        border: `${hover ? 1.5 : 2}px ${hover ? "dashed" : "solid"} ${accent}`,
        background: `${accent}14`,
        borderRadius: 10,
        pointerEvents: "none",
        zIndex: MARKER_Z,
        boxSizing: "border-box",
        boxShadow: variant === "selected" ? `0 0 0 4px ${accent}22, 0 8px 28px ${accent}33` : "none"
      }}
    >
      {label ? (
        <span style={{ ...anchorChipStyle, ...markerChipStyle, borderColor: accent, color: accent }}>
          <AnchorIcon />
          <span style={anchorChipTextStyle}>{label}</span>
        </span>
      ) : null}
      {badge !== undefined && badge !== null ? (
        <span
          style={{
            position: "absolute",
            top: -12,
            right: -12,
            minWidth: 24,
            height: 24,
            padding: "0 6px",
            borderRadius: 999,
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 3,
            font: `600 12px/1 ${FONT_STACK}`,
            color: COLORS.onAccent,
            background: accent,
            border: `2px solid ${COLORS.surface}`,
            boxShadow: `0 4px 14px ${accent}55`
          }}
        >
          {badge}
        </span>
      ) : null}
      {children}
    </div>
  )
}

function useViewportTick() {
  const [tick, setTick] = React.useState(0)
  React.useEffect(() => {
    const update = () => setTick((value) => value + 1)
    window.addEventListener("resize", update)
    window.addEventListener("scroll", update, true)
    return () => {
      window.removeEventListener("resize", update)
      window.removeEventListener("scroll", update, true)
    }
  }, [])
  return tick
}

function responseEventFromResult(result: unknown) {
  if (result && typeof result === "object" && "event" in result) {
    return (result as { event?: ShowEvent }).event
  }
  return undefined
}

function initialFieldValues(fields?: IntentField[]) {
  const values: Record<string, string> = {}
  for (const field of fields ?? []) {
    values[field.name] = field.defaultValue ?? ""
  }
  return values
}

function isOverlayTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest("[data-show-annotation-ui]"))
}

function isLikelyTextSelectionTarget(target: EventTarget | null) {
  if (!(target instanceof Element)) return false
  const tagName = target.tagName.toLowerCase()
  if (["input", "textarea"].includes(tagName) || target.getAttribute("contenteditable") === "true") return true
  const text = target.textContent?.trim()
  if (!text || text.length < 8) return false
  const childElementCount = target.children.length
  return childElementCount <= 2
}

function normalizeVisualRect(rect: MarkAnchorRect): MarkAnchorRect {
  const x = Math.min(rect.x, rect.x + rect.width)
  const y = Math.min(rect.y, rect.y + rect.height)
  return { x, y, width: Math.abs(rect.width), height: Math.abs(rect.height) }
}

function centerPoint(rect: MarkAnchorRect) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
}

function pointInsideRect(point: { x: number; y: number }, rect: MarkAnchorRect) {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height
}

function clampPointToRect(point: { x: number; y: number }, rect: MarkAnchorRect) {
  return {
    x: Math.min(rect.x + rect.width, Math.max(rect.x, point.x)),
    y: Math.min(rect.y + rect.height, Math.max(rect.y, point.y))
  }
}

function constrainRectToRegion(rect: MarkAnchorRect, region: MarkAnchorRect): MarkAnchorRect | null {
  const x = Math.max(rect.x, region.x)
  const y = Math.max(rect.y, region.y)
  const right = Math.min(rect.x + rect.width, region.x + region.width)
  const bottom = Math.min(rect.y + rect.height, region.y + region.height)
  if (right <= x || bottom <= y) return null
  return { x, y, width: right - x, height: bottom - y }
}

function markAttributeSelector(scope: string) {
  return `[${cssEscape(markAttributeName(scope))}]`
}

function cssEscape(value: string) {
  return globalThis.CSS?.escape ? globalThis.CSS.escape(value) : value.replace(/[^a-zA-Z0-9_-]/g, "\\$&")
}

function agentMarkLabel(event: ShowEvent) {
  if (!event.type.startsWith("assistant.mark.")) return "Agent"
  const mark = (event as Extract<ShowEvent, { type: "assistant.mark.created" | "assistant.mark.updated" | "assistant.mark.resolved" }>).mark
  return mark.body || mark.target || "Agent"
}

// ── Light styles for the agent-authored page components (IntentForm/ChoiceGroup/AgentMarkForm).
//    These render inside the page and must NOT adopt the overlay's fixed-dark chrome. ──────────

const formStyle: React.CSSProperties = {
  display: "grid",
  gap: 10
}

const labelStyle: React.CSSProperties = {
  display: "grid",
  gap: 4,
  fontSize: 13
}

const inputStyle: React.CSSProperties = {
  minHeight: 36,
  border: "1px solid rgba(148, 163, 184, 0.7)",
  borderRadius: 8,
  padding: "8px 10px",
  font: "inherit"
}

const textareaStyle: React.CSSProperties = {
  minHeight: 88,
  resize: "vertical",
  border: "1px solid rgba(148, 163, 184, 0.7)",
  borderRadius: 8,
  padding: 10,
  font: "inherit"
}

const buttonStyle: React.CSSProperties = {
  minHeight: 34,
  border: 0,
  borderRadius: 8,
  padding: "7px 12px",
  color: "#fff",
  background: "#111827",
  font: "inherit",
  cursor: "pointer"
}

const errorStyle: React.CSSProperties = {
  margin: 0,
  color: "#b91c1c",
  fontSize: 12
}

const choiceGroupStyle: React.CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 8
}

const choiceButtonStyle: React.CSSProperties = {
  display: "grid",
  gap: 3,
  border: "1px solid rgba(148, 163, 184, 0.7)",
  borderRadius: 8,
  background: "#fff",
  padding: "8px 10px",
  textAlign: "left",
  font: "inherit",
  cursor: "pointer"
}

// ── Overlay design system (self-contained; fixed dark, mint/violet accents; no @avibe/show-ui). ──

/** Overlay palette (design refs): dark chrome, mint human accent, violet agent accent. */
const COLORS = {
  surface: "#11111C",
  surfacePopover: "rgba(17, 17, 28, 0.95)",
  surfaceRaised: "rgba(255, 255, 255, 0.05)",
  human: "#5BFFA0",
  agent: "#7C5BFF",
  resolved: "rgba(245, 246, 250, 0.35)",
  danger: "#FF6B6B",
  warn: "#FFC857",
  onAccent: "#080812",
  textPrimary: "#F5F6FA",
  textMuted: "rgba(245, 246, 250, 0.58)",
  border: "rgba(245, 246, 250, 0.12)",
  borderStrong: "rgba(245, 246, 250, 0.2)"
} as const

// ── Agent-mark chrome: badge, list, bubble ─────────────────────────────────────────────
// The same fixed-dark family as the annotate button, drawn the Web UI way: no stroke, a 1px top
// highlight, tinted soft shadows, a frosted fill. A faint hairline ring (part of the shadow, not a
// border) keeps the edge readable on dark pages, where a drop shadow cannot show.
const MARK_CHROME = {
  // Web UI dark --popover #161622; opaque enough that page markers do not ghost through the frost.
  surface: "rgba(22, 22, 34, 0.97)",
  edge: "inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 0 0 1px rgba(255, 255, 255, 0.06)",
  raised: "0 2px 6px -2px rgba(8, 8, 18, 0.32), 0 12px 32px -8px rgba(8, 8, 18, 0.42)",
  floating: "0 4px 12px -4px rgba(8, 8, 18, 0.34), 0 24px 56px -12px rgba(8, 8, 18, 0.5)",
  violetInk: "#A48BFF",
  violetSoft: "rgba(124, 91, 255, 0.18)",
  text: "#F5F6FA",
  muted: "rgba(245, 246, 250, 0.6)",
  faint: "rgba(245, 246, 250, 0.42)",
  wash: "rgba(255, 255, 255, 0.06)"
} as const
const MARK_CHROME_INSET = 26 // right/bottom inset shared with the annotate button
const MARK_BADGE_HEIGHT = 36

const FONT_STACK = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'
const COMMENT_CARD_WIDTH = 340
// The screenshot batch card carries a THREE-button footer (retake / add / send) + a numbered comment
// list, so its desktop popover is wider than the single-action smart card (design frames ≥ 420px). On
// narrow/touch viewports both fall back to the same full-width bottom sheet (CommentSurface `cramped`).
const SCREENSHOT_CARD_WIDTH = 440

// z-index bands, all near the top of the 32-bit range so the overlay sits above host page chrome.
const CAPTURE_Z = 2147482500
const AGENT_LAYER_Z = 2147482900
const MARKER_Z = 2147483000
const CHROME_Z = 2147483200
const CARD_Z = 2147483300
const TOAST_Z = 2147483400

const cardBaseStyle: React.CSSProperties = {
  // Flex column so the body scrolls and the footer (send row) stays pinned within the capped height.
  display: "flex",
  flexDirection: "column",
  gap: 10,
  padding: 14,
  color: COLORS.textPrimary,
  background: COLORS.surfacePopover,
  border: `1px solid ${COLORS.border}`,
  borderRadius: 16,
  boxShadow: "0 24px 70px rgba(4, 4, 10, 0.55)",
  backdropFilter: "blur(16px)",
  WebkitBackdropFilter: "blur(16px)",
  font: `13px/1.5 ${FONT_STACK}`
}

const popoverStyle: React.CSSProperties = {
  ...cardBaseStyle,
  position: "fixed",
  width: COMMENT_CARD_WIDTH,
  maxWidth: "calc(100vw - 24px)",
  maxHeight: "70vh",
  overflow: "hidden",
  zIndex: CARD_Z
}

const sheetStyle: React.CSSProperties = {
  ...cardBaseStyle,
  position: "fixed",
  left: 0,
  right: 0,
  bottom: 0,
  width: "100%",
  maxHeight: "85vh",
  overflow: "hidden",
  paddingTop: 20,
  paddingBottom: "max(20px, env(safe-area-inset-bottom))",
  borderRadius: "20px 20px 0 0",
  zIndex: CARD_Z
}

// Scrollable middle of the comment card; the pinned footer sits below it.
const commentBodyStyle: React.CSSProperties = {
  display: "grid",
  gap: 10,
  flex: "1 1 auto",
  minHeight: 0,
  overflowY: "auto",
  overflowX: "hidden"
}

const commentFooterStyle: React.CSSProperties = {
  flex: "0 0 auto"
}

const sheetHandleStyle: React.CSSProperties = {
  position: "absolute",
  top: 8,
  left: "50%",
  transform: "translateX(-50%)",
  width: 40,
  height: 4,
  borderRadius: 999,
  background: COLORS.borderStrong
}

const closeButtonStyle: React.CSSProperties = {
  position: "absolute",
  top: 10,
  right: 10,
  width: 26,
  height: 26,
  border: 0,
  borderRadius: 999,
  color: COLORS.textMuted,
  background: COLORS.surfaceRaised,
  cursor: "pointer",
  font: `16px/1 ${FONT_STACK}`
}

const overlayTextareaStyle: React.CSSProperties = {
  display: "block",
  minHeight: 84,
  resize: "vertical",
  color: COLORS.textPrimary,
  background: "rgba(0, 0, 0, 0.25)",
  border: `1px solid ${COLORS.border}`,
  borderRadius: 12,
  padding: "10px 12px",
  font: `13px/1.5 ${FONT_STACK}`,
  outline: "none",
  boxSizing: "border-box",
  width: "100%"
}

// iOS auto-zooms the page when a focused input's font-size is < 16px, pushing the send button off-screen. On
// touch / coarse-pointer viewports use ≥16px to remove that trigger (line-height nudged for the larger text);
// desktop keeps the compact 13px. We fix the INPUT, not the page's viewport meta (disabling zoom harms a11y).
const overlayTextareaTouchStyle: React.CSSProperties = {
  ...overlayTextareaStyle,
  font: `16px/1.4 ${FONT_STACK}`
}

const voiceFieldStackStyle: React.CSSProperties = {
  display: "grid",
  gap: 6
}

const voiceFieldStyle: React.CSSProperties = {
  position: "relative"
}

const voiceControlsStyle: React.CSSProperties = {
  position: "absolute",
  right: 7,
  bottom: 7,
  display: "flex",
  alignItems: "center",
  gap: 4
}

const voiceButtonStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  width: 36,
  height: 36,
  padding: 0,
  border: `1px solid ${COLORS.border}`,
  borderRadius: 8,
  color: COLORS.textPrimary,
  background: COLORS.surfaceRaised,
  cursor: "pointer"
}

const voiceRecordingButtonStyle: React.CSSProperties = {
  ...voiceButtonStyle,
  color: COLORS.onAccent,
  background: COLORS.human,
  borderColor: COLORS.human,
  boxShadow: `0 6px 18px ${COLORS.human}35`
}

const voiceDiscardButtonStyle: React.CSSProperties = {
  ...voiceButtonStyle,
  color: COLORS.danger
}

const voiceDurationStyle: React.CSSProperties = {
  minWidth: 34,
  color: COLORS.textMuted,
  font: `500 11px/1 ${FONT_STACK}`,
  fontVariantNumeric: "tabular-nums",
  textAlign: "right"
}

const voicePreviewStyle: React.CSSProperties = {
  margin: 0,
  color: COLORS.textMuted,
  font: `500 12px/1.45 ${FONT_STACK}`,
  overflowWrap: "anywhere"
}

const cardFooterStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8
}

const footerHintStyle: React.CSSProperties = {
  color: COLORS.textMuted,
  fontSize: 12
}

const overlayErrorStyle: React.CSSProperties = {
  margin: 0,
  color: COLORS.danger,
  fontSize: 12
}

const overlayButtonBase: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 6,
  minHeight: 40,
  padding: "0 16px",
  border: `1px solid transparent`,
  borderRadius: 12,
  font: `600 13px/1 ${FONT_STACK}`,
  cursor: "pointer",
  // Footer labels ("重新截图" / "添加评论" / "发送 N 条评论") must stay on ONE line — wrapping them was the
  // owner-reported symptom on the narrow screenshot card. Widening the card gives them room to sit inline.
  whiteSpace: "nowrap"
}

/**
 * Overlay buttons use inline styles (no stylesheet for `:disabled`), so the DISABLED look must be applied
 * explicitly. A disabled action reads as clearly dimmed/gray — never the bright mint of an enabled send
 * (owner feedback: "发送 0 条评论" looked enabled). Returns the base unchanged when enabled (same ref).
 */
export function disabledButtonStyle(base: React.CSSProperties, disabled: boolean): React.CSSProperties {
  if (!disabled) return base
  return {
    ...base,
    color: COLORS.textMuted,
    background: COLORS.surfaceRaised,
    borderColor: COLORS.border,
    boxShadow: "none",
    cursor: "not-allowed"
  }
}

const primaryButtonStyle: React.CSSProperties = {
  ...overlayButtonBase,
  color: COLORS.onAccent,
  background: COLORS.human,
  boxShadow: `0 8px 24px ${COLORS.human}44`
}

const secondaryButtonStyle: React.CSSProperties = {
  ...overlayButtonBase,
  color: COLORS.textPrimary,
  background: COLORS.surfaceRaised,
  borderColor: COLORS.border
}

const ghostButtonStyle: React.CSSProperties = {
  ...overlayButtonBase,
  color: COLORS.textPrimary,
  background: "transparent",
  borderColor: COLORS.border
}

// Minimal opt-in to add a note on the approve fast path — a quiet text affordance, not a full control.
const addNoteButtonStyle: React.CSSProperties = {
  alignSelf: "flex-start",
  padding: "2px 0",
  border: "none",
  background: "transparent",
  color: COLORS.textMuted,
  font: `500 12px/1 ${FONT_STACK}`,
  cursor: "pointer"
}

// Intent chips (评论/修改/疑问/批准).
const intentChipsStyle: React.CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6
}

const intentChipStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  minHeight: 30,
  padding: "0 10px",
  borderRadius: 999,
  color: COLORS.textMuted,
  background: "transparent",
  border: `1px solid ${COLORS.border}`,
  font: `500 12px/1 ${FONT_STACK}`,
  cursor: "pointer"
}

const intentChipActiveStyle: React.CSSProperties = {
  ...intentChipStyle,
  color: COLORS.human,
  background: `${COLORS.human}1f`,
  borderColor: `${COLORS.human}66`
}

// Ambiguity toggle (by elements / by area).
const toggleRowStyle: React.CSSProperties = {
  display: "grid",
  gridTemplateColumns: "1fr 1fr",
  gap: 6
}

const toggleButtonStyle: React.CSSProperties = {
  minHeight: 32,
  border: `1px solid ${COLORS.border}`,
  borderRadius: 10,
  background: "transparent",
  color: COLORS.textMuted,
  font: `500 12px/1 ${FONT_STACK}`,
  cursor: "pointer"
}

const toggleActiveStyle: React.CSSProperties = {
  ...toggleButtonStyle,
  color: COLORS.human,
  background: `${COLORS.human}1f`,
  borderColor: `${COLORS.human}66`
}

// Anchor chip ("⧉ Card · Open blockers").
const anchorChipStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  maxWidth: "100%",
  padding: "4px 9px",
  borderRadius: 8,
  color: COLORS.human,
  background: `${COLORS.human}1a`,
  border: `1px solid ${COLORS.human}55`,
  font: `600 12px/1.2 ${FONT_STACK}`,
  boxSizing: "border-box",
  // Clip the label so a long anchor never widens the card (§4).
  overflow: "hidden"
}

const anchorChipTextStyle: React.CSSProperties = {
  // `minWidth: 0` lets this flex child shrink so the ellipsis actually engages inside the chip.
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap"
}

// Anchor chip variant floating above a marker box.
const markerChipStyle: React.CSSProperties = {
  position: "absolute",
  left: 0,
  top: -30,
  maxWidth: 260,
  background: COLORS.surface,
  pointerEvents: "none"
}

// Standalone FAB (collapsed).
const fabStyle: React.CSSProperties = {
  position: "fixed",
  right: 26,
  bottom: 26,
  zIndex: CHROME_Z,
  width: 52,
  height: 52,
  display: "grid",
  placeItems: "center",
  borderRadius: 16,
  color: COLORS.human,
  // Same no-stroke surface as the agent-mark chrome: top highlight + hairline ring + a soft, low-offset
  // shadow that still renders fully near the viewport bottom edge (owner mobile report).
  background: MARK_CHROME.surface,
  border: "none",
  boxShadow: `${MARK_CHROME.edge}, ${MARK_CHROME.raised}`,
  cursor: "pointer",
  backdropFilter: "blur(16px)",
  WebkitBackdropFilter: "blur(16px)"
}

// The hidden-FAB recovery grabber: a thin mint strip flush to the last snapped edge. Width/top/border-radius/
// opacity come from edgeHandleAnchor() + the hover/press state; kept intentionally faint at rest.
const fabEdgeHandleStyle: React.CSSProperties = {
  position: "fixed",
  height: 48,
  padding: 0,
  border: 0,
  background: "transparent", // the visible strip is the inner span; the button is the (wider on touch) hit target
  cursor: "pointer",
  zIndex: CHROME_Z,
  touchAction: "manipulation",
  WebkitTapHighlightColor: "transparent",
  display: "flex",
  alignItems: "stretch",
  transition: "width 140ms ease"
}

// The thin mint strip inside the (transparent) hit button — flush to the screen edge, height fills the button.
const fabEdgeHandleVisualStyle: React.CSSProperties = {
  background: COLORS.human,
  pointerEvents: "none",
  transition: "opacity 140ms ease, width 140ms ease"
}

// Standalone pill toolbar (expanded).
const toolbarStyle: React.CSSProperties = {
  position: "fixed",
  right: 26,
  bottom: 26,
  zIndex: CHROME_Z,
  display: "flex",
  alignItems: "center",
  gap: 4,
  padding: 5,
  borderRadius: 999,
  color: COLORS.textPrimary,
  background: COLORS.surfacePopover,
  border: `1px solid ${COLORS.border}`,
  boxShadow: "0 8px 28px rgba(4, 4, 10, 0.5)",
  backdropFilter: "blur(16px)",
  WebkitBackdropFilter: "blur(16px)"
}

const toolbarIndicatorStyle: React.CSSProperties = {
  width: 32,
  height: 32,
  display: "grid",
  placeItems: "center",
  borderRadius: 999,
  border: 0,
  color: COLORS.onAccent,
  background: COLORS.human,
  cursor: "pointer"
}

const modeTabStyle: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  minHeight: 32,
  padding: "0 12px",
  borderRadius: 999,
  border: 0,
  color: COLORS.textMuted,
  background: "transparent",
  font: `600 13px/1 ${FONT_STACK}`,
  cursor: "pointer"
}

const modeTabActiveStyle: React.CSSProperties = {
  ...modeTabStyle,
  color: COLORS.human,
  background: `${COLORS.human}1f`
}

const toolbarExitStyle: React.CSSProperties = {
  minHeight: 32,
  padding: "0 10px",
  borderRadius: 999,
  border: 0,
  color: COLORS.textMuted,
  background: "transparent",
  font: `500 12px/1 ${FONT_STACK}`,
  cursor: "pointer"
}

// Subtle trailing '?' / '✕' glyph buttons on the expanded toolbar (muted, consistent with the chrome).
const toolbarGlyphButtonStyle: React.CSSProperties = {
  width: 28,
  height: 28,
  display: "grid",
  placeItems: "center",
  borderRadius: 999,
  border: 0,
  color: COLORS.textMuted,
  background: "transparent",
  font: `600 13px/1 ${FONT_STACK}`,
  cursor: "pointer"
}

const toolbarHelpTipStyle: React.CSSProperties = {
  // Visual only — position, offset, and maxWidth come from tooltipPlacement() (fixed + viewport-clamped, so
  // the tip can't spill off-screen). `max-content` sizes to the text so a short tip doesn't stretch, while the
  // placement's maxWidth wraps a long tip at a sane measure instead of the old shrink-fit vertical strip.
  // border-box so the placement's maxWidth INCLUDES padding + border — otherwise the 20px padding widens the
  // real box past the clamped space and the tip starts off-screen again on a right-docked 320px toolbar.
  boxSizing: "border-box",
  width: "max-content",
  whiteSpace: "normal",
  // A compact column: tip text + one red hide row. Interactive now (the row is a button), so pointer events
  // are enabled — clicks land on the row rather than passing through.
  display: "flex",
  flexDirection: "column",
  gap: 8,
  padding: 8,
  borderRadius: 12,
  overflowY: "auto", // paired with the placement's maxHeight so a tall popup scrolls rather than overflowing
  background: COLORS.surfacePopover,
  border: `1px solid ${COLORS.border}`,
  color: COLORS.textPrimary,
  font: `500 12px/1.4 ${FONT_STACK}`,
  boxShadow: "0 12px 32px rgba(4, 4, 10, 0.5)",
  backdropFilter: "blur(16px)",
  WebkitBackdropFilter: "blur(16px)",
  zIndex: CARD_Z,
  pointerEvents: "auto"
}

/** The tip text block inside the '?' popup. */
const helpTipTextStyle: React.CSSProperties = {
  padding: "2px 4px",
  color: COLORS.textPrimary,
  font: `500 12px/1.5 ${FONT_STACK}`
}

/** The deliberate destructive "hide the FAB" row inside the '?' popup — red icon + red text, faint red field. */
const helpHideRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  width: "100%",
  padding: "8px 10px",
  border: 0,
  borderRadius: 8,
  background: "rgba(255, 107, 107, 0.12)",
  color: COLORS.danger,
  font: `600 12px/1.2 ${FONT_STACK}`,
  cursor: "pointer",
  textAlign: "left"
}

/** Thin vertical rule separating the mode tabs from the exit / help affordances in the toolbar row. */
const toolbarDividerStyle: React.CSSProperties = {
  width: 1,
  alignSelf: "stretch",
  flexShrink: 0,
  margin: "6px 2px",
  background: COLORS.border
}

const toastStyle: React.CSSProperties = {
  position: "fixed",
  left: 0,
  right: 0,
  bottom: 88,
  margin: "0 auto",
  width: "fit-content",
  maxWidth: "calc(100vw - 24px)",
  padding: "10px 16px",
  // Selectable, and wrapping at any character: the `hidden-url` toast carries a whole URL, and a URL has no
  // spaces to break at — left to the default it would overflow its own pill on a phone. It stays selectable
  // even with a copy button next to it, because that button is the shortcut and manual selection is the
  // fallback under it. Radius 20 rather than the pill's 999 for the same reason: this box is allowed to be
  // several lines tall, and a stadium shape that tall reads as a mistake.
  borderRadius: 20,
  userSelect: "text",
  WebkitUserSelect: "text",
  overflowWrap: "anywhere",
  // Column, because the URL line is a second block under the sentence rather than punctuation inside it.
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: 8,
  background: COLORS.surfacePopover,
  border: `1px solid ${COLORS.border}`,
  color: COLORS.textPrimary,
  font: `500 13px/1.4 ${FONT_STACK}`,
  boxShadow: "0 16px 44px rgba(4, 4, 10, 0.55)",
  backdropFilter: "blur(16px)",
  WebkitBackdropFilter: "blur(16px)",
  zIndex: CARD_Z,
  textAlign: "center"
}

// The URL and its copy button on one line, wrapping to two when the URL is long and the viewport is a phone
// — `minWidth: 0` so the URL is what shrinks and the button keeps its full label rather than being squeezed
// to an ellipsis. Centered when it wraps, so the button never ends up orphaned against an edge.
const toastLinkRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  flexWrap: "wrap",
  gap: 10,
  maxWidth: "100%"
}

const toastLinkStyle: React.CSSProperties = {
  minWidth: 0,
  overflowWrap: "anywhere",
  color: COLORS.textMuted,
  font: `500 12px/1.4 ${FONT_STACK}`
}

// The one action in the box, so it gets the annotation accent rather than the quiet treatment the toolbar's
// secondary buttons use. 32px tall and never shrinking: this is tapped with a thumb, on the screen where
// missing it means losing the only exit.
const toastCopyStyle: React.CSSProperties = {
  flexShrink: 0,
  minHeight: 32,
  padding: "0 14px",
  borderRadius: 999,
  border: 0,
  whiteSpace: "nowrap",
  background: COLORS.human,
  color: COLORS.onAccent,
  font: `600 12px/1 ${FONT_STACK}`,
  cursor: "pointer"
}

// Embedded mode pill (bottom-center status indicator).
const modePillStyle: React.CSSProperties = {
  position: "fixed",
  // Center via full-viewport containing block + auto margins, NOT `left:50%`: a fixed element at
  // left:50% with no width caps its shrink-to-fit available width at ~50vw, which forced the pill to
  // wrap to two lines on phones. left:0/right:0 + margin auto + fit-content lets it size to its content
  // (capped by maxWidth) and stay centered. `nowrap` keeps it on ONE line always (owner iPhone report).
  left: 0,
  right: 0,
  bottom: 20,
  margin: "0 auto",
  width: "fit-content",
  maxWidth: "calc(100vw - 24px)",
  zIndex: CHROME_Z,
  display: "flex",
  alignItems: "center",
  gap: 8,
  padding: "8px 14px",
  borderRadius: 999,
  color: COLORS.textPrimary,
  background: COLORS.surfacePopover,
  border: `1px solid ${COLORS.border}`,
  boxShadow: "0 16px 44px rgba(4, 4, 10, 0.55)",
  backdropFilter: "blur(16px)",
  WebkitBackdropFilter: "blur(16px)",
  font: `600 13px/1 ${FONT_STACK}`,
  whiteSpace: "nowrap"
}

const modePillDotStyle: React.CSSProperties = {
  width: 8,
  height: 8,
  borderRadius: 999,
  flexShrink: 0
}

const modePillLabelStyle: React.CSSProperties = {
  color: COLORS.textPrimary,
  whiteSpace: "nowrap"
}

const modePillExitStyle: React.CSSProperties = {
  border: 0,
  borderRadius: 999,
  padding: "6px 12px",
  minHeight: 32,
  color: COLORS.textMuted,
  background: COLORS.surfaceRaised,
  fontWeight: 500,
  fontSize: 12,
  cursor: "pointer",
  fontFamily: FONT_STACK,
  // Never let the exit label break vertically (退/出 stacked) when space is tight.
  whiteSpace: "nowrap",
  flexShrink: 0
}

// Screenshot capture surfaces + region frame.
const screenshotCaptureStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: CAPTURE_Z,
  cursor: "crosshair",
  background: "rgba(8, 8, 18, 0.28)",
  // Touch drag draws the region instead of scrolling the page (mobile screenshot fix).
  touchAction: "none"
}

const screenshotItemSurfaceStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: CAPTURE_Z,
  cursor: "crosshair",
  background: "transparent",
  touchAction: "none"
}

const regionFrameStyle: React.CSSProperties = {
  position: "fixed",
  border: `2px solid ${COLORS.human}`,
  borderRadius: 8,
  // Spotlight: a huge outset shadow dims everything outside the region (design annot-screenshot).
  boxShadow: `0 0 0 100000px rgba(8, 8, 18, 0.6)`,
  pointerEvents: "none",
  zIndex: MARKER_Z,
  boxSizing: "border-box"
}

const regionLabelStyle: React.CSSProperties = {
  position: "absolute",
  left: 0,
  top: -30,
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  padding: "4px 9px",
  borderRadius: 8,
  color: COLORS.onAccent,
  background: COLORS.human,
  font: `600 12px/1 ${FONT_STACK}`
}

const regionHandleStyle: React.CSSProperties = {
  position: "absolute",
  width: 10,
  height: 10,
  borderRadius: 3,
  background: COLORS.human,
  border: `2px solid ${COLORS.surface}`
}

// Batch card list.
const batchHeaderStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  color: COLORS.textPrimary
}

const screenshotPreviewStyle: React.CSSProperties = {
  width: "100%",
  maxHeight: 132,
  objectFit: "cover",
  border: `1px solid ${COLORS.border}`,
  borderRadius: 10
}

const screenshotListStyle: React.CSSProperties = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "grid",
  gap: 6,
  maxHeight: 160,
  overflowY: "auto"
}

const screenshotListItemStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: 8,
  padding: "6px 8px",
  borderRadius: 10,
  background: COLORS.surfaceRaised
}

const listNumberStyle: React.CSSProperties = {
  flex: "0 0 auto",
  minWidth: 20,
  height: 20,
  display: "grid",
  placeItems: "center",
  borderRadius: 999,
  color: COLORS.onAccent,
  background: COLORS.human,
  font: `600 11px/1 ${FONT_STACK}`
}

const listCommentStyle: React.CSSProperties = {
  flex: 1,
  color: COLORS.textPrimary,
  fontSize: 12,
  lineHeight: 1.45,
  wordBreak: "break-word"
}

const inlineDeleteStyle: React.CSSProperties = {
  flex: "0 0 auto",
  display: "grid",
  placeItems: "center",
  width: 22,
  height: 22,
  border: 0,
  borderRadius: 6,
  background: "transparent",
  color: COLORS.textMuted,
  cursor: "pointer"
}

const floatingErrorStyle: React.CSSProperties = {
  position: "fixed",
  right: 20,
  bottom: 84,
  zIndex: TOAST_Z,
  maxWidth: 320,
  border: `1px solid ${COLORS.danger}55`,
  borderRadius: 12,
  padding: "10px 12px",
  color: COLORS.danger,
  background: COLORS.surfacePopover,
  boxShadow: "0 12px 36px rgba(4, 4, 10, 0.5)",
  font: `12px/1.5 ${FONT_STACK}`,
  backdropFilter: "blur(16px)",
  WebkitBackdropFilter: "blur(16px)"
}

const layerStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  pointerEvents: "none",
  zIndex: AGENT_LAYER_Z
}

// ── Agent-mark chrome styles (palette above, next to COLORS) ───────────────────────────

const markFloatingStyle: React.CSSProperties = {
  background: MARK_CHROME.surface,
  backdropFilter: "blur(20px) saturate(140%)",
  WebkitBackdropFilter: "blur(20px) saturate(140%)",
  boxShadow: `${MARK_CHROME.edge}, ${MARK_CHROME.floating}`,
  border: "none",
  color: MARK_CHROME.text
}

const markBadgeStyle: React.CSSProperties = {
  ...markFloatingStyle,
  boxShadow: `${MARK_CHROME.edge}, ${MARK_CHROME.raised}`,
  position: "fixed",
  right: MARK_CHROME_INSET,
  boxSizing: "border-box",
  height: MARK_BADGE_HEIGHT,
  padding: "0 12px 0 11px",
  borderRadius: 999,
  display: "inline-flex",
  alignItems: "center",
  gap: 7,
  whiteSpace: "nowrap",
  font: `600 13px/1 ${FONT_STACK}`,
  cursor: "pointer",
  pointerEvents: "auto",
  zIndex: CHROME_Z
}

const markUnreadDotStyle: React.CSSProperties = {
  width: 8,
  height: 8,
  flex: "0 0 auto",
  borderRadius: 999,
  background: COLORS.agent,
  boxShadow: `0 0 0 3px ${MARK_CHROME.violetSoft}`
}

const markReadDotStyle: React.CSSProperties = {
  width: 8,
  height: 8,
  marginTop: 6,
  flex: "0 0 auto",
  borderRadius: 999,
  boxShadow: `inset 0 0 0 1.5px ${MARK_CHROME.faint}`
}

const markBubbleStyle: React.CSSProperties = {
  ...markFloatingStyle,
  position: "fixed",
  boxSizing: "border-box",
  padding: "12px 14px 14px",
  borderRadius: 16,
  display: "flex",
  flexDirection: "column",
  gap: 8,
  pointerEvents: "auto",
  zIndex: CARD_Z
}

const markBubbleHeaderStyle: React.CSSProperties = {
  flex: "0 0 auto",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8
}

const markBubbleAvatarStyle: React.CSSProperties = {
  width: 22,
  height: 22,
  borderRadius: 7,
  display: "grid",
  placeItems: "center",
  background: MARK_CHROME.violetSoft,
  color: MARK_CHROME.violetInk
}

const markIconButtonStyle: React.CSSProperties = {
  width: 28,
  height: 28,
  display: "grid",
  placeItems: "center",
  padding: 0,
  border: "none",
  borderRadius: 8,
  background: "transparent",
  color: MARK_CHROME.muted,
  cursor: "pointer"
}

const markListHeaderStyle: React.CSSProperties = {
  flex: "0 0 auto",
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8
}

const markListCountStyle: React.CSSProperties = {
  padding: "3px 7px",
  borderRadius: 999,
  background: MARK_CHROME.violetSoft,
  color: MARK_CHROME.violetInk,
  font: `600 11px/1 ${FONT_STACK}`,
  fontVariantNumeric: "tabular-nums"
}

const markListActionStyle: React.CSSProperties = {
  height: 28,
  padding: "0 10px",
  border: "none",
  borderRadius: 8,
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  background: MARK_CHROME.wash,
  color: MARK_CHROME.text,
  font: `500 12px/1 ${FONT_STACK}`,
  cursor: "pointer",
  whiteSpace: "nowrap"
}

const markListScrollStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: "auto",
  display: "flex",
  flexDirection: "column",
  gap: 2,
  padding: "0 6px"
}

const markListRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "flex-start",
  gap: 10,
  width: "100%",
  padding: 10,
  border: "none",
  borderRadius: 10,
  background: "transparent",
  cursor: "pointer",
  textAlign: "left",
  color: MARK_CHROME.text
}

const markListBodyStyle: React.CSSProperties = {
  font: `500 13px/1.45 ${FONT_STACK}`,
  display: "-webkit-box",
  WebkitLineClamp: 2,
  WebkitBoxOrient: "vertical",
  overflow: "hidden",
  wordBreak: "break-word"
}

const markListMetaStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  minWidth: 0,
  color: MARK_CHROME.faint,
  font: `400 11.5px/1.2 ${FONT_STACK}`
}

const markListFadeStyle: React.CSSProperties = {
  position: "sticky",
  bottom: 0,
  flex: "0 0 auto",
  height: 28,
  margin: "0 -6px",
  background: "linear-gradient(to bottom, rgba(22, 22, 34, 0), rgba(22, 22, 34, 0.97) 85%)",
  pointerEvents: "none"
}

const markSheetHandleStyle: React.CSSProperties = {
  width: 36,
  height: 4,
  borderRadius: 999,
  background: "rgba(245, 246, 250, 0.22)",
  margin: "8px auto 0",
  flex: "0 0 auto"
}

const markSheetScrimStyle: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  background: "rgba(8, 8, 18, 0.32)"
}

const REGION_HANDLES = ["nw", "ne", "sw", "se"] as const

function regionHandlePosition(corner: (typeof REGION_HANDLES)[number]): React.CSSProperties {
  const offset = -6
  return {
    top: corner.startsWith("n") ? offset : undefined,
    bottom: corner.startsWith("s") ? offset : undefined,
    left: corner.endsWith("w") ? offset : undefined,
    right: corner.endsWith("e") ? offset : undefined
  }
}

// ── Inline icons (self-contained; no lucide/icon-font dependency). ──────────────────────

type IconProps = { size?: number }

function svgProps(size: number) {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: false
  }
}

function AnnotateIcon({ size = 18 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
      <path d="M12 8v6M9 11h6" />
    </svg>
  )
}

function SparkleIcon({ size = 15 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
    </svg>
  )
}

function CameraIcon({ size = 15 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
      <circle cx="12" cy="13" r="4" />
    </svg>
  )
}

function SendIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4 20-7z" />
    </svg>
  )
}

function AnchorIcon({ size = 13 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <rect x="3" y="3" width="7" height="7" rx="1.5" />
      <path d="M14 8h5a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-5" />
    </svg>
  )
}

function TrashIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M6 6l1 14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-14" />
    </svg>
  )
}

function EyeOffIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
      <path d="M1 1l22 22" />
    </svg>
  )
}

function RetakeIcon({ size = 14 }: IconProps) {
  return (
    <svg {...svgProps(size)}>
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  )
}

function IntentIcon({ intent, size = 13 }: { intent: string; size?: number }) {
  if (intent === "change" || intent === "fix") {
    return (
      <svg {...svgProps(size)}>
        <path d="M14.7 6.3a4 4 0 0 1-5 5L4 17v3h3l5.7-5.7a4 4 0 0 1 5-5l-2.3-2.3z" />
      </svg>
    )
  }
  if (intent === "question") {
    return (
      <svg {...svgProps(size)}>
        <circle cx="12" cy="12" r="9" />
        <path d="M9.5 9a2.5 2.5 0 0 1 4.5 1.5c0 1.5-2 2-2 3M12 17h.01" />
      </svg>
    )
  }
  if (intent === "approve") {
    return (
      <svg {...svgProps(size)}>
        <path d="M7 11v9H4a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1h3zM7 11l4-8a2 2 0 0 1 2 2v3h5a2 2 0 0 1 2 2l-1.5 6a2 2 0 0 1-2 1.5H7" />
      </svg>
    )
  }
  return (
    <svg {...svgProps(size)}>
      <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
    </svg>
  )
}

// ── Overlay bootstrap: mount the control-plane-driven overlay in its own React root. ───────

/** React error boundary so any overlay render failure degrades silently (never breaks the host). */
class AnnotationErrorBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(error: unknown) {
    console.warn("[avibe-show] annotation overlay error", error)
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

function useAnnotationControllerState(controller: AnnotationController): AnnotationControlState {
  return React.useSyncExternalStore(controller.subscribe, controller.getState, controller.getState)
}

export type AnnotationRootProps = {
  controller: AnnotationController
  config?: RuntimeConfig
  /** Run the `__show/me` auth probe (default true); pass false to skip it. */
  probeAuth?: boolean
} & Pick<AnnotationOverlayProps, "scope" | "intents" | "defaultIntent" | "severity" | "labels" | "voiceInput" | "onSubmitted">

/**
 * Bridges the framework-agnostic controller to the React overlay: subscribes to control state,
 * forwards `system.annotation.control` SSE events into the controller, runs the auth probe, and
 * renders the overlay.
 *
 * Control events are LIVE-ONLY (owner ruling): the page always boots with annotation disabled and
 * only a control event created at/after page load may enable it — a stale command replayed by the
 * SSE stream is ignored via `isLiveControlEvent`.
 */
export function AnnotationRoot({ controller, config = readRuntimeConfig(), probeAuth = true, scope, intents, defaultIntent, severity, labels, voiceInput, onSubmitted }: AnnotationRootProps) {
  const state = useAnnotationControllerState(controller)
  const [initialEvents, setInitialEvents] = React.useState<ShowEvent[] | null>(null)
  // Page-load timestamp: control events older than this are treated as replay and ignored. Set once.
  const pageLoadedAtRef = React.useRef<string>(new Date().toISOString())
  // The resolved write token lives in React state so a probe that fills it (public share) re-renders
  // and the event client's writeToken updates — a custom-config mount can't rely on the global.
  const [writeToken, setWriteToken] = React.useState<string | undefined>(config.writeToken)
  const eventFetchOptions = React.useMemo<ShowClientOptions>(
    () => ({ basePath: config.basePath, eventsPath: config.eventsPath, streamPath: config.streamPath }),
    [config.basePath, config.eventsPath, config.streamPath]
  )

  // Auth probe (contract §5 v2): gate the UI on canAnnotate and resolve the share-scoped write token
  // into state so THIS mount's submits carry it. On a failed/absent probe we can't confirm write
  // access, so gate off unless an injected token / auth hint already proves this mount may write.
  React.useEffect(() => {
    if (!probeAuth) return
    let cancelled = false
    void (async () => {
      const access = await fetchAnnotationAccess({ basePath: config.basePath, mePath: config.annotation?.mePath })
      if (cancelled) return
      if (access) {
        controller.setAvailable(access.canAnnotate)
        setWriteToken(resolveWriteToken(config, access))
      } else if (!config.writeToken && !config.annotation?.authenticated) {
        controller.setAvailable(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [controller, probeAuth, config.basePath, config.writeToken, config.annotation?.mePath, config.annotation?.authenticated])

  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        // Fetch current events to seed marks + set the SSE `after_id`. STALE control events (created
        // before page load) are ignored — control is live-only (owner ruling). But a control created
        // AFTER page load can land in this initial batch (before the SSE opens with `after_id` past
        // it); that one is genuinely live and must be applied here, or advancing `after_id` would drop
        // it entirely. Later live controls arrive via `onEvent`.
        const response = await fetch(showEventsUrl(eventFetchOptions))
        const body = response.ok ? ((await response.json()) as { events?: ShowEvent[] }) : { events: [] }
        const events = Array.isArray(body.events) ? body.events : []
        if (cancelled) return
        const liveControl = events.filter((event) => isLiveControlEvent(event, pageLoadedAtRef.current)).at(-1)
        // Apply this replayed batch control only if it is chronologically NEWER than any intent already
        // applied since load (a window/bridge command, or an earlier live control). Ordering by the
        // control's `createdAt` vs the last command's timestamp — a shared-clock comparison — is what a
        // revision counter could not do: a genuinely-live control authored AFTER a startup command still
        // lands, while a stale batch control a fresher command superseded is skipped. Covers the
        // pre-fetch and in-flight windows alike (#513, #237, #402).
        if (liveControl && isBatchControlNewer(liveControl.createdAt, controller.getLastCommandAt())) {
          controller.applyControlEvent(liveControl)
        }
        setInitialEvents(events)
      } catch {
        if (!cancelled) setInitialEvents([])
      }
    })()
    return () => {
      cancelled = true
    }
  }, [eventFetchOptions, controller])

  if (initialEvents === null) return null

  return (
    <ShowSessionProvider
      sessionId={config.sessionId}
      basePath={config.basePath}
      eventsPath={config.eventsPath}
      streamPath={config.streamPath}
      eventStreamTransport={config.eventStreamTransport}
      writeToken={writeToken}
      initialEvents={initialEvents}
      onEvent={(event) => {
        // Apply ONLY live control events (created at/after page load); ignore replayed stale ones.
        if (isLiveControlEvent(event, pageLoadedAtRef.current)) controller.applyControlEvent(event)
      }}
    >
      <AnnotationOverlay
        enabled={state.enabled}
        mode={state.mode}
        available={state.available}
        host={controller.host}
        scope={scope}
        intents={intents}
        defaultIntent={defaultIntent}
        severity={severity}
        labels={labels}
        voiceInput={voiceInput}
        onEnable={(mode) => controller.enable(mode)}
        onDisable={() => controller.disable()}
        onSetMode={(mode) => controller.setMode(mode)}
        onSubmitted={onSubmitted}
      />
    </ShowSessionProvider>
  )
}

export type MountAnnotationOverlayOptions = Pick<AnnotationRootProps, "scope" | "intents" | "defaultIntent" | "severity" | "labels" | "voiceInput" | "onSubmitted"> & {
  config?: RuntimeConfig
  controller?: AnnotationController
  container?: HTMLElement
  /** Set false to skip the `__show/me` auth probe (default: run it). */
  probeAuth?: boolean
}

/**
 * Mount the annotation overlay in its own React root appended to `document.body` (contract §7).
 * Wires the control plane (window API, embedded postMessage bridge, auth probe) and returns an
 * unmount function. Every failure is contained so the host page is never broken.
 */
export function mountAnnotationOverlay(options: MountAnnotationOverlayOptions = {}): () => void {
  if (typeof document === "undefined") return () => {}
  const config = options.config ?? readRuntimeConfig()
  const controller = options.controller ?? createAnnotationController({ config })
  attachAnnotationWindowApi(controller)
  const disconnectBridge = controller.host === "embedded" ? connectAnnotationHostBridge(controller) : undefined

  const container = options.container ?? document.createElement("div")
  container.setAttribute("data-show-annotation-root", "")
  if (!container.isConnected) {
    document.body.appendChild(container)
  }
  const root: Root = createRoot(container)
  root.render(
    <AnnotationErrorBoundary>
      <AnnotationRoot
        controller={controller}
        config={config}
        probeAuth={options.probeAuth}
        scope={options.scope}
        intents={options.intents}
        defaultIntent={options.defaultIntent}
        severity={options.severity}
        labels={options.labels}
        voiceInput={options.voiceInput}
        onSubmitted={options.onSubmitted}
      />
    </AnnotationErrorBoundary>
  )

  return () => {
    disconnectBridge?.()
    root.unmount()
    if (!options.container && container.parentNode) {
      container.parentNode.removeChild(container)
    }
  }
}
