// @vitest-environment happy-dom
import * as React from "react"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AnnotationOverlay } from "./react.js"

let root: Root
let container: HTMLDivElement
let targetButton: HTMLButtonElement
let fetchMock: ReturnType<typeof vi.fn>

function setTextareaValue(textarea: HTMLTextAreaElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")
  descriptor?.set?.call(textarea, value)
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
}

function dispatchKeyDown(
  target: EventTarget,
  init: { key: string; keyCode?: number; shiftKey?: boolean; isComposing?: boolean }
) {
  const event = new KeyboardEvent("keydown", {
    key: init.key,
    shiftKey: init.shiftKey ?? false,
    isComposing: init.isComposing ?? false,
    bubbles: true,
    cancelable: true
  })
  if (typeof init.keyCode === "number") {
    Object.defineProperty(event, "keyCode", { value: init.keyCode })
  }
  act(() => {
    target.dispatchEvent(event)
  })
  return event
}

function openSmartDraft(onSubmitted = vi.fn()) {
  act(() => {
    root.render(
      <AnnotationOverlay
        enabled
        available
        host="embedded"
        onSubmitted={onSubmitted}
      />
    )
  })
  act(() => {
    targetButton.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, clientX: 80, clientY: 60 }))
  })
  const textarea = document.body.querySelector("textarea")
  expect(textarea).not.toBeNull()
  return { textarea: textarea as HTMLTextAreaElement, onSubmitted }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("location", new URL("https://runtime.test/show/s/index.html"))
  vi.stubGlobal("__AVIBE_SHOW__", {
    basePath: "https://runtime.test/show/s/",
    eventsPath: "__show/events",
    writeToken: "tok_test"
  })
  fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  }))
  vi.stubGlobal("fetch", fetchMock)

  container = document.createElement("div")
  targetButton = document.createElement("button")
  targetButton.type = "button"
  targetButton.textContent = "Target element"
  targetButton.getBoundingClientRect = () =>
    ({ x: 40, y: 40, left: 40, top: 40, right: 160, bottom: 80, width: 120, height: 40, toJSON: () => ({}) }) as DOMRect
  document.body.append(targetButton, container)
  vi.spyOn(document, "elementFromPoint").mockReturnValue(targetButton)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  targetButton.remove()
  container.remove()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("AnnotationOverlay IME composition keyboard handling", () => {
  it("does not submit on IME composition Enter and submits once on a plain Enter", async () => {
    const { textarea, onSubmitted } = openSmartDraft()

    act(() => {
      setTextareaValue(textarea, "nihao")
    })
    expect(textarea.value).toBe("nihao")

    // Standard IME Enter (Chrome / Firefox): isComposing === true.
    const standardImeEnter = dispatchKeyDown(textarea, { key: "Enter", keyCode: 13, isComposing: true })
    // WebKit / Safari post-compositionend Enter: isComposing === false, keyCode === 229.
    const webkitImeEnter = dispatchKeyDown(textarea, { key: "Enter", keyCode: 229, isComposing: false })
    // Process key emitted by Windows/Linux IMEs.
    const processImeKey = dispatchKeyDown(textarea, { key: "Process", keyCode: 229, isComposing: true })
    // Shift+Enter remains a newline.
    const shiftEnter = dispatchKeyDown(textarea, { key: "Enter", keyCode: 13, shiftKey: true, isComposing: false })

    await act(async () => {
      await Promise.resolve()
    })

    expect(standardImeEnter.defaultPrevented).toBe(false)
    expect(webkitImeEnter.defaultPrevented).toBe(false)
    expect(processImeKey.defaultPrevented).toBe(false)
    expect(shiftEnter.defaultPrevented).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(onSubmitted).not.toHaveBeenCalled()
    expect(document.body.querySelector("textarea")).toBe(textarea)
    expect(textarea.value).toBe("nihao")

    // Once composition has finished, a plain Enter submits the annotation.
    const plainEnter = dispatchKeyDown(textarea, { key: "Enter", keyCode: 13, isComposing: false })
    await act(async () => {
      await Promise.resolve()
    })

    expect(plainEnter.defaultPrevented).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(onSubmitted).toHaveBeenCalledTimes(1)
    expect(onSubmitted.mock.calls[0][0].comment).toBe("nihao")
  })

  it("keeps the comment card and draft open when Escape dismisses an IME candidate, and closes on plain Escape", async () => {
    const { textarea } = openSmartDraft()

    act(() => {
      setTextareaValue(textarea, "zhongwen")
    })

    const composingEsc = dispatchKeyDown(textarea, { key: "Escape", keyCode: 27, isComposing: true })
    const webkitEsc = dispatchKeyDown(textarea, { key: "Escape", keyCode: 229, isComposing: false })

    expect(composingEsc.defaultPrevented).toBe(false)
    expect(webkitEsc.defaultPrevented).toBe(false)
    expect(document.body.querySelector("textarea")).toBe(textarea)
    expect(textarea.value).toBe("zhongwen")

    const plainEsc = dispatchKeyDown(textarea, { key: "Escape", keyCode: 27, isComposing: false })
    await act(async () => {
      await Promise.resolve()
    })
    expect(plainEsc.defaultPrevented).toBe(true)
    expect(document.body.querySelector("textarea")).toBeNull()
  })
})
