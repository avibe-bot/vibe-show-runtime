import { createHash } from "node:crypto"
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

function hashPath(path: string): string {
  return createHash("sha256").update(path, "utf8").digest("hex")
}

type ResourceEntry = { name: string; startTime: number }

type HarnessOptions = {
  base?: string
  href?: string
  bufferedResources?: Array<string | ResourceEntry>
  navigationEntries?: string[]
  preinstalledTransitions?: boolean
  withSubtleCrypto?: boolean
  initialNow?: number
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
  let clock = options.initialNow ?? 100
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

  const resourceEntries: ResourceEntry[] = (options.bufferedResources ?? []).map((item) =>
    typeof item === "string" ? { name: item, startTime: 10 } : item
  )
  const navigationEntries = (options.navigationEntries ?? [href]).map((name) => ({ name, startTime: 0 }))
  const fakePerformance = {
    now: () => clock,
    getEntriesByType(type: string) {
      if (type === "resource") return [...resourceEntries]
      if (type === "navigation") return [...navigationEntries]
      return []
    }
  }

  const observerCallbacks: Array<(list: { getEntries: () => ResourceEntry[] }) => void> = []
  const observeOptions: unknown[] = []
  class FakePerformanceObserver {
    private readonly callback: (list: { getEntries: () => ResourceEntry[] }) => void
    constructor(callback: (list: { getEntries: () => ResourceEntry[] }) => void) {
      this.callback = callback
    }
    observe(opts: unknown) {
      observeOptions.push(opts)
      observerCallbacks.push(this.callback)
    }
  }

  let digestCalls = 0
  const pendingDigests: Array<Promise<unknown>> = []
  const realSubtle = globalThis.crypto.subtle
  const fakeCrypto =
    options.withSubtleCrypto === false
      ? {}
      : {
          subtle: {
            digest(algorithm: AlgorithmIdentifier, data: BufferSource) {
              digestCalls += 1
              const promise = realSubtle.digest(algorithm, data)
              pendingDigests.push(promise)
              return promise
            }
          }
        }

  const body = (source as string).replace(/\bimport\.meta\b/g, "importMeta")
  const run = new Function(
    "importMeta",
    "window",
    "document",
    "performance",
    "PerformanceObserver",
    "crypto",
    "TextEncoder",
    "URL",
    "URLSearchParams",
    body
  ) as (...args: unknown[]) => void
  run(
    { hot },
    fakeWindow,
    fakeDocument,
    fakePerformance,
    FakePerformanceObserver,
    fakeCrypto,
    TextEncoder,
    URL,
    URLSearchParams
  )

  const flush = async () => {
    for (let i = 0; i < 4; i += 1) {
      if (pendingDigests.length > 0) await Promise.all(pendingDigests.splice(0))
      await Promise.resolve()
    }
  }

  return {
    get reloads() {
      return reloads
    },
    get digestCalls() {
      return digestCalls
    },
    listeners,
    observeOptions,
    setNow(ms: number) {
      clock = ms
    },
    async emit(event: string, payload: unknown) {
      for (const cb of listeners.get(event) ?? []) cb(payload)
      await flush()
    },
    async pushLateResource(url: string, startTime = clock) {
      const entry = { name: url, startTime }
      resourceEntries.push(entry)
      for (const cb of observerCallbacks) cb({ getEntries: () => [entry] })
      await flush()
    },
    clearResourceBuffer() {
      resourceEntries.length = 0
    }
  }
}

describe("showHmrTransitionPlugin avibe:public-change", () => {
  it("reloads only the document whose used resource hash matches, with zero hashing on normal visits", async () => {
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
    // Normal page visits and late resources before any event perform zero SHA-256 digests.
    await docB.pushLateResource("http://localhost:3000/show/demo/late%20report%2050%25.json?t=9#sec", 50)
    expect(docA.digestCalls).toBe(0)
    expect(docB.digestCalls).toBe(0)

    await docA.emit("avibe:public-change", { ids: [hashPath("/logo.png")] })
    await docB.emit("avibe:public-change", { ids: [hashPath("/logo.png")] })
    expect(docA.reloads).toBe(1)
    expect(docB.reloads).toBe(0)

    // Duplicate notifications do not trigger extra reloads.
    await docA.emit("avibe:public-change", { ids: [hashPath("/logo.png")] })
    expect(docA.reloads).toBe(1)

    // Late requests observed via PerformanceObserver survive resource buffer clears.
    docB.clearResourceBuffer()
    await docB.emit("avibe:public-change", null)
    await docB.emit("avibe:public-change", { ids: [] })
    expect(docB.reloads).toBe(0)
    await docB.emit("avibe:public-change", { ids: [hashPath("/late report 50%.json")] })
    expect(docB.reloads).toBe(1)
  })

  it("enforces same-origin, base prefix, UTF-8 percent-decoding, double slashes, index paths, and no-subtle degradation", async () => {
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

    await doc.emit("avibe:public-change", {
      ids: [
        hashPath("/cross.png"),
        hashPath("/blob.png"),
        hashPath("/sibling.png"),
        hashPath("/outside.png")
      ]
    })
    expect(doc.reloads).toBe(0)

    await doc.emit("avibe:public-change", { ids: [hashPath("/café #1?v%+a.txt")] })
    expect(doc.reloads).toBe(1)

    const docDouble = createClientHarness({
      base: "/show/my%20app/%e4%b8%ad/",
      href: "http://localhost:3000/show/my%20app/%E4%B8%AD/",
      bufferedResources: ["http://localhost:3000/show/my%20app/%E4%B8%AD//double.png"]
    })
    await docDouble.emit("avibe:public-change", { ids: [hashPath("/double.png")] })
    expect(docDouble.reloads).toBe(1)

    const docIndex = createClientHarness({
      base: "/",
      href: "http://localhost:3000/",
      bufferedResources: ["http://localhost:3000/docs/"]
    })
    await docIndex.emit("avibe:public-change", { ids: [hashPath("/docs/index.html")] })
    expect(docIndex.reloads).toBe(1)

    const noSubtle = createClientHarness({
      base: "/show/demo/",
      href: "http://example.test/show/demo/",
      bufferedResources: ["http://example.test/show/demo/other.png"],
      withSubtleCrypto: false
    })
    await noSubtle.emit("avibe:public-change", { ids: [] })
    await noSubtle.emit("avibe:public-change", { ids: [""] })
    expect(noSubtle.reloads).toBe(0)
    await noSubtle.emit("avibe:public-change", { ids: [hashPath("/logo.png")] })
    await noSubtle.emit("avibe:public-change", { ids: [hashPath("/other.png")] })
    expect(noSubtle.reloads).toBe(1)
  })

  it("reloads once when an in-flight resource finishes after an event, without reloading fresh post-event fetches", async () => {
    const doc = createClientHarness({
      base: "/show/demo/",
      href: "http://localhost:3000/show/demo/",
      initialNow: 200
    })

    // Event arrives at t=200 before the in-flight request completes.
    await doc.emit("avibe:public-change", { ids: [hashPath("/chart.json"), hashPath("/fresh.json")] })
    expect(doc.reloads).toBe(0)

    // A request started AFTER the event (t=250 > 200) already fetched fresh bytes: no reload and no extra digest.
    const digestsBeforeFresh = doc.digestCalls
    await doc.pushLateResource("http://localhost:3000/show/demo/fresh.json", 250)
    expect(doc.reloads).toBe(0)
    expect(doc.digestCalls).toBe(digestsBeforeFresh)

    // A request that was already in flight before the event (t=150 <= 200) finishes later: reloads once.
    await doc.pushLateResource("http://localhost:3000/show/demo/chart.json", 150)
    expect(doc.reloads).toBe(1)
    await doc.pushLateResource("http://localhost:3000/show/demo/chart.json", 160)
    expect(doc.reloads).toBe(1)
  })
})
