import { describe, expect, it } from "vitest"
import { showHmrTransitionPlugin } from "./hmr-transition-plugin.js"

type HookFn = (...args: unknown[]) => unknown

function invokeHook(hook: unknown, ...args: unknown[]): unknown {
  if (typeof hook === "function") return (hook as HookFn)(...args)
  if (hook && typeof hook === "object" && "handler" in hook) {
    const handler = (hook as { handler?: unknown }).handler
    if (typeof handler === "function") return (handler as HookFn)(...args)
  }
  throw new Error("Expected Vite plugin hook")
}

type HarnessOptions = {
  base?: string
  href?: string
  bufferedResources?: string[]
  navigationEntries?: string[]
  preinstalledTransitions?: boolean
}

function createClientHarness(options: HarnessOptions = {}) {
  const base = options.base ?? "/show/demo/"
  const href = options.href ?? "http://localhost:3000/show/demo/"
  const parsedHref = new URL(href)
  const plugin = showHmrTransitionPlugin()
  invokeHook(plugin.configResolved, { base })
  const resolvedId = invokeHook(plugin.resolveId, "virtual:avibe-show-hmr-transition-client")
  const source = invokeHook(plugin.load, resolvedId)
  expect(typeof source).toBe("string")

  const listeners = new Map<string, Array<(payload: unknown) => void>>()
  const hot = {
    on(event: string, cb: (payload: unknown) => void) {
      const list = listeners.get(event) ?? []
      list.push(cb)
      listeners.set(event, list)
    }
  }

  let reloads = 0
  const fakeWindow: Record<string, unknown> = {
    location: {
      href,
      origin: parsedHref.origin,
      search: parsedHref.search,
      reload() {
        reloads += 1
      }
    },
    localStorage: { getItem: () => null },
    __avibeShowHmrTransitionsInstalled: options.preinstalledTransitions ?? false
  }
  const fakeDocument = {
    documentElement: { classList: { add: () => undefined, remove: () => undefined } }
  }

  const resourceEntries = (options.bufferedResources ?? []).map((name) => ({ name }))
  const navigationEntries = (options.navigationEntries ?? [href]).map((name) => ({ name }))
  const fakePerformance = {
    getEntriesByType(type: string) {
      if (type === "resource") return [...resourceEntries]
      if (type === "navigation") return [...navigationEntries]
      return []
    }
  }

  const observerCallbacks: Array<(list: { getEntries: () => Array<{ name: string }> }) => void> = []
  const observeOptions: unknown[] = []
  class FakePerformanceObserver {
    private readonly callback: (list: { getEntries: () => Array<{ name: string }> }) => void
    constructor(callback: (list: { getEntries: () => Array<{ name: string }> }) => void) {
      this.callback = callback
    }
    observe(opts: unknown) {
      observeOptions.push(opts)
      observerCallbacks.push(this.callback)
    }
  }

  const body = (source as string).replace(/\bimport\.meta\b/g, "importMeta")
  const run = new Function(
    "importMeta",
    "window",
    "document",
    "performance",
    "PerformanceObserver",
    "URL",
    "URLSearchParams",
    body
  ) as (...args: unknown[]) => void
  run({ hot }, fakeWindow, fakeDocument, fakePerformance, FakePerformanceObserver, URL, URLSearchParams)

  return {
    get reloads() {
      return reloads
    },
    listeners,
    observeOptions,
    emit(event: string, payload: unknown) {
      for (const cb of listeners.get(event) ?? []) cb(payload)
    },
    pushLateResource(url: string) {
      resourceEntries.push({ name: url })
      for (const cb of observerCallbacks) cb({ getEntries: () => [{ name: url }] })
    },
    clearResourceBuffer() {
      resourceEntries.length = 0
    }
  }
}

describe("showHmrTransitionPlugin avibe:public-change", () => {
  it("reloads only the document that used a changed public file (buffered and late requests)", () => {
    const docA = createClientHarness({
      base: "/show/demo/",
      href: "http://localhost:3000/show/demo/",
      bufferedResources: ["http://localhost:3000/show/demo/logo.png?v=1"]
    })
    const docB = createClientHarness({
      base: "/show/demo/",
      href: "http://localhost:3000/show/demo/details",
      bufferedResources: ["http://localhost:3000/show/demo/other.png"],
      preinstalledTransitions: true
    })

    expect(docA.observeOptions).toEqual([{ type: "resource", buffered: true }])
    expect(docA.listeners.has("vite:beforeUpdate")).toBe(true)
    expect(docA.listeners.has("vite:afterUpdate")).toBe(true)

    docA.emit("avibe:public-change", { paths: ["/logo.png"] })
    docB.emit("avibe:public-change", { paths: ["/logo.png"] })
    expect(docA.reloads).toBe(1)
    expect(docB.reloads).toBe(0)

    // Duplicate notifications do not trigger extra reloads.
    docA.emit("avibe:public-change", { paths: ["/logo.png"] })
    expect(docA.reloads).toBe(1)

    // Late requests observed via PerformanceObserver survive resource buffer clears.
    docB.pushLateResource("http://localhost:3000/show/demo/late%20report%2050%25.json?t=9#sec")
    docB.clearResourceBuffer()
    docB.emit("avibe:public-change", null)
    docB.emit("avibe:public-change", { paths: [] })
    expect(docB.reloads).toBe(0)
    docB.emit("avibe:public-change", { paths: ["/late report 50%.json"] })
    expect(docB.reloads).toBe(1)
  })

  it("enforces same-origin, base prefix, percent-decoding, queries, double slashes, and index paths", () => {
    const doc = createClientHarness({
      base: "/show/my%20app/%e4%b8%ad/",
      href: "http://localhost:3000/show/my%20app/%E4%B8%AD/view",
      bufferedResources: [
        "https://other.example/show/my%20app/%E4%B8%AD/cross.png",
        "blob:http://localhost:3000/show/my%20app/%E4%B8%AD/blob.png",
        "data:image/png;base64,AAAA",
        "http://localhost:3000/show/my%20app/%E4%B8%AD2/sibling.png",
        "http://localhost:3000/other/outside.png",
        "http://localhost:3000/show/my%20app/%E4%B8%AD/caf%C3%A9%20%231%3Fv%25+a.txt?q=1#frag"
      ]
    })

    doc.emit("avibe:public-change", {
      paths: ["/cross.png", "/blob.png", "/sibling.png", "/outside.png"]
    })
    expect(doc.reloads).toBe(0)

    doc.emit("avibe:public-change", { paths: ["/café #1?v%+a.txt"] })
    expect(doc.reloads).toBe(1)

    const docDouble = createClientHarness({
      base: "/show/my%20app/%e4%b8%ad/",
      href: "http://localhost:3000/show/my%20app/%E4%B8%AD/",
      bufferedResources: ["http://localhost:3000/show/my%20app/%E4%B8%AD//double.png"]
    })
    docDouble.emit("avibe:public-change", { paths: ["/double.png"] })
    expect(docDouble.reloads).toBe(1)

    const docIndex = createClientHarness({
      base: "/",
      href: "http://localhost:3000/",
      bufferedResources: ["http://localhost:3000/docs/"]
    })
    docIndex.emit("avibe:public-change", { paths: ["/docs/index.html"] })
    expect(docIndex.reloads).toBe(1)
  })
})
