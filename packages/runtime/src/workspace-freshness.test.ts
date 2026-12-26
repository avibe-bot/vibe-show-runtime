import { EventEmitter } from "node:events"
import type { FSWatcher, WatchListener, WatchOptionsWithStringEncoding } from "node:fs"
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import WebSocket from "ws"
import type { ViteDevServer } from "vite"
import { afterEach, expect, it } from "vitest"
import { startShowRuntimeServer } from "./server.js"
import { observeWorkspace, scanWorkspaceTree, workspaceSnapshot } from "./workspace-freshness.js"

const dependencyRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
let server: Awaited<ReturnType<typeof startShowRuntimeServer>> | undefined
let temp: string
let ws: WebSocket | undefined

afterEach(async () => {
  ws?.close()
  await server?.close()
  server = undefined
  ws = undefined
  if (temp) await rm(temp, { recursive: true, force: true })
})

it("keeps cached HTTP/ETags, route membership and an open HMR client current with native watching disabled", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-watch-")))
  const root = join(temp, "workspaces/test")
  const src = join(root, "src")
  await mkdir(join(src, "pages"), { recursive: true })
  const first = join(src, "pages/first.tsx")
  const pageSource = (s: string) => `export default "${s}"; if (import.meta.hot) import.meta.hot.accept()`
  await writeFile(first, pageSource("before"))
  await writeFile(join(src, "App.tsx"), 'export default function App() { return null }')
  await writeFile(join(src, "router.ts"), 'export const pages = import.meta.glob("./pages/**/*.tsx", { eager: true })')
  await writeFile(join(src, "lazy.ts"), 'export const load = (name: string) => import(`./pages/${name}.tsx`)')
  await writeFile(join(src, "sheet.css"), '@import "./theme.css";')
  await writeFile(join(src, "theme.css"), ".before { color: red }")
  await mkdir(join(root, "public"))
  await writeFile(join(root, "public/asset.txt"), "unchanged")
  await writeFile(join(root, "public/widget.js"), "window.widget = 1")
  // A root symlink must still be scanned, but never descend into nested links.
  const workspaceRoot = join(temp, "linked")
  await symlink(join(temp, "workspaces"), workspaceRoot, process.platform === "win32" ? "junction" : "dir")
  server = await startShowRuntimeServer({ workspaceRoot, dependencyRoot, cacheRoot: join(temp, "cache") })
  const base = `${server.url}/sessions/test/app/`
  const get = (path: string, headers?: Record<string, string>) => fetch(base + path, { headers: { ...headers, ...server!.transportHeaders() } })
  const page = "src/pages/first.tsx"
  const original = await get(page)
  const etag = original.headers.get("etag")!
  expect(await original.text()).toContain('"before"')
  expect(server.runtime.getSession("test")!.vite!.config.server.watch).toBeNull()
  expect((await get(page, { "If-None-Match": etag })).status).toBe(304)
  await writeFile(first, pageSource("after!"))
  const edited = await get(page, { "If-None-Match": etag })
  expect(edited.status).toBe(200)
  expect(await edited.text()).toContain('"after!"')
  await writeFile(first, pageSource("again!"))
  expect(await (await get(`@fs/${first.replaceAll("\\", "/")}`)).text()).toContain('"again!"')
  expect(await (await get(page + "?raw")).text()).toContain("again!")
  const style = await get("src/sheet.css", { accept: "text/css" })
  expect(await style.text()).toContain(".before")
  await writeFile(join(src, "theme.css"), ".edited { color: red }")
  expect(await (await get("src/sheet.css", { accept: "text/css", "if-none-match": style.headers.get("etag")! })).text()).toContain(".edited")
  expect(await (await get("asset.txt?discount=50%")).text()).toBe("unchanged")

  const messages: Array<{ type: string; updates?: Array<{ path: string }> }> = []
  // Node 20's WebSocket is behind a flag; all three Node 22 CI jobs exercise it.
  async function connect() {
    if (typeof WebSocket === "undefined") return
    const client = await (await get("@vite/client")).text()
    const token = client.match(/const wsToken = "([^"]+)"/)?.[1]
    expect(token).toBeTruthy()
    const vite = server!.runtime.getSession("test")!.vite!
    ws = new WebSocket(`${server!.url.replace("http:", "ws:")}${vite.config.base}__vite_hmr?token=${token}`, "vite-hmr", { headers: server!.transportHeaders() })
    messages.length = 0
    ws.addEventListener("message", (e) => messages.push(JSON.parse(String(e.data))))
    await expect.poll(() => messages.some((m) => m.type === "connected")).toBe(true)
  }
  await connect()
  await (await get("widget.js")).text()
  await writeFile(join(root, "public/widget.js"), "window.widget = 2")
  if (ws) await expect.poll(() => messages.some((m) => m.type === "full-reload"), { timeout: 8_000 }).toBe(true)
  messages.length = 0
  // Same size, older mtime, atomic rename: Chokidar polling misses this save.
  await writeFile(join(temp, "replacement"), pageSource("final!"))
  await utimes(join(temp, "replacement"), 1_000, 1_000)
  await rename(join(temp, "replacement"), first)
  if (ws) await expect.poll(() => messages.some((m) => m.type === "full-reload" || m.updates?.some((u) => u.path === "/src/pages/first.tsx")), { timeout: 8_000 }).toBe(true)
  expect(await (await get(page)).text()).toContain('"final!"')
  await connect() // A preserved-mtime replacement starts a new Vite generation.
  for (const router of ["src/router.ts", "src/lazy.ts"]) expect(await (await get(router)).text()).not.toContain("second.tsx")
  messages.length = 0
  await writeFile(join(src, "pages/second.tsx"), "export default 2")
  if (ws) await expect.poll(() => messages.some((m) => m.type === "full-reload"), { timeout: 8_000 }).toBe(true)
  for (const router of ["src/router.ts", "src/lazy.ts"]) expect(await (await get(router)).text()).toContain("second.tsx")
  await rm(first)
  expect(await (await get("src/router.ts")).text()).not.toContain("first.tsx")
  expect((await get(page)).status).toBe(404)
  // Weak static validators based only on mtime and size must not produce 304.
  const asset = join(root, "public/asset.txt")
  await utimes(asset, 1000, 1000)
  const before = await get("asset.txt")
  expect(await before.text()).toBe("unchanged")
  expect((await get("asset.txt", { "if-none-match": before.headers.get("etag")! })).status).toBe(304)
  await writeFile(asset, "modified!")
  await utimes(asset, 1000, 1000)
  expect(await (await get("asset.txt", { "if-none-match": before.headers.get("etag")! })).text()).toBe("modified!")
  // One live refresh; racing ensure calls must not re-scaffold the deleted file.
  const config = join(src, "show-runtime-config.ts")
  await rm(config)
  const invalidConfig = join(root, "vite.config.mjs")
  await writeFile(invalidConfig, "export default !")
  expect((await get("asset.txt")).status).toBe(500)
  await rm(invalidConfig)
  const session = server.runtime.getSession("test")!
  const generations = await Promise.all([1, 2, 3].map(async () => {
    await server!.runtime.ensureSession("test", session.basePath)
    return session.vite
  }))
  expect(new Set(generations).size).toBe(1)
  await expect(access(config)).rejects.toMatchObject({ code: "ENOENT" })
  await writeFile(config, "// restored by the author")
  // Resolver metadata and env/config are generation inputs, not modules.
  const pkg = join(src, "pkg")
  await mkdir(pkg)
  await writeFile(join(pkg, "a.js"), 'export default "pkgA"')
  await writeFile(join(pkg, "b.js"), 'export default "pkgB"')
  await writeFile(join(pkg, "package.json"), '{"main":"a.js"}')
  expect(await (await get("src/pkg")).text()).toContain("pkgA")
  await writeFile(join(pkg, "package.json"), '{"main":"b.js"}')
  expect(await (await get("src/pkg")).text()).toContain("pkgB")
  await writeFile(join(src, "env.ts"), "export default import.meta.env.VITE_SHOW_FRESH_FIXTURE")
  await writeFile(join(root, ".env"), "VITE_SHOW_FRESH_FIXTURE=alpha")
  expect(await (await get("src/env.ts")).text()).toContain("alpha")
  await writeFile(join(root, ".env"), "VITE_SHOW_FRESH_FIXTURE=bravo")
  expect(await (await get("src/env.ts")).text()).toContain("bravo")
  const css = join(src, "styles.css")
  const prefix = await readFile(css, "utf8")
  await writeFile(css, prefix + "\n.precise { color: red }")
  const red = await get("src/styles.css", { accept: "text/css" })
  expect(await red.text()).toContain(".precise")
  await writeFile(css, prefix + "\n.updated { color: red }")
  await utimes(css, 1000, 1000)
  expect(await (await get("src/styles.css", { accept: "text/css", "if-none-match": red.headers.get("etag")! })).text()).toContain(".updated")
  if (process.platform !== "win32") {
    const unreadable = join(root, "unreadable")
    await mkdir(unreadable)
    await chmod(unreadable, 0)
    try { expect(await (await get("asset.txt")).text()).toBe("modified!") }
    finally { await chmod(unreadable, 0o700) }
    await symlink("pages/second.tsx", join(src, "alias.tsx"))
    expect(await (await get("src/alias.tsx")).text()).toContain("default 2")
    await rm(join(src, "alias.tsx"))
    await symlink("App.tsx", join(src, "alias.tsx"))
    expect(await (await get("src/alias.tsx")).text()).toContain("function App()")
  }
}, 90_000)

it("does not scan dependencies, caches, generated output, or external directory links", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-watch-scope-")))
  const root = join(temp, "workspace")
  for (const dir of ["node_modules/pkg", "src/dist", "build", ".git", ".vite-cache/old/deps", "custom-cache/active"]) {
    await mkdir(join(root, dir), { recursive: true })
    await writeFile(join(root, dir, "ignored.js"), "ignored")
  }
  await mkdir(join(temp, "outside"))
  await writeFile(join(temp, "outside/hidden.js"), "ignored")
  await symlink(join(temp, "outside"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir")
  expect([...(await workspaceSnapshot(root, join(root, "custom-cache"))).keys()].map((s) => basename(s))).toEqual(["alias"])
  // An excludeDir that is an ancestor of (or equal to) the workspace root must not mask workspace files.
  await writeFile(join(root, "visible.tsx"), "export default 1")
  expect([...(await workspaceSnapshot(root, temp)).keys()].map((s) => basename(s)).sort()).toEqual(["alias", "ignored.js", "visible.tsx"])
  expect([...(await workspaceSnapshot(root, root)).keys()].map((s) => basename(s)).sort()).toEqual(["alias", "ignored.js", "visible.tsx"])

  const fake = createFakeVite()
  const registry = createFakeWatchRegistry()
  const visible = join(root, "visible.tsx")
  fake.modules.set(visible.replaceAll("\\", "/"), new Set([{}]))
  const changes: string[] = []
  fake.watcher.on("change", (file: string) => changes.push(file))
  const observer = observeWorkspace(root, "ancestor-exclude", fake.vite, await scanWorkspaceTree(root, temp), temp, {
    watch: registry.watch,
    recursiveWatch: true,
    debounceMs: 10,
    consumerFallbackMs: 50
  })
  try {
    await new Promise((r) => setTimeout(r, 20))
    await writeFile(visible, "export default 2")
    registry.watchers[0]!.emitFsEvent("change", "visible.tsx")
    await expect.poll(() => changes.includes(visible), { timeout: 1_000 }).toBe(true)
  } finally {
    observer.close()
  }
})

type FakeWatcher = EventEmitter & FSWatcher & {
  closed: boolean
  dir: string
  recursive: boolean
  emitFsEvent: (eventType: "change" | "rename", filename: string | null) => void
}

function createFakeVite() {
  const wsEmitter = new EventEmitter()
  const watcher = new EventEmitter()
  const clients = new Set<{ send: (payload: unknown) => void; socket: { readyState: number } }>()
  const sent: unknown[] = []
  const invalidated = { count: 0 }
  const modules = new Map<string, Set<unknown>>()
  const vite = {
    config: { configFile: false },
    watcher,
    environments: {
      client: {
        moduleGraph: {
          invalidateAll() { invalidated.count += 1 },
          getModulesByFile(file: string) { return modules.get(file) }
        }
      }
    },
    ws: {
      clients,
      send(payload: unknown) { sent.push(payload) },
      on(event: string, listener: (...args: unknown[]) => void) { wsEmitter.on(event, listener) },
      off(event: string, listener: (...args: unknown[]) => void) { wsEmitter.off(event, listener) }
    }
  } as unknown as ViteDevServer

  function connectClient() {
    const clientSent: unknown[] = []
    const client = {
      send(payload: unknown) { clientSent.push(payload) },
      socket: { readyState: 1 }
    }
    clients.add(client)
    wsEmitter.emit("vite:client:connect", undefined, client)
    return {
      client,
      sent: clientSent,
      disconnect() {
        clients.delete(client)
        wsEmitter.emit("vite:client:disconnect", undefined, client)
      }
    }
  }

  return { vite, wsEmitter, watcher, clients, sent, invalidated, modules, connectClient }
}

function createFakeWatchRegistry() {
  const watchers: FakeWatcher[] = []
  const watch = (dir: string, options: WatchOptionsWithStringEncoding, listener: WatchListener<string>): FSWatcher => {
    const emitter = new EventEmitter() as FakeWatcher
    emitter.dir = dir
    emitter.recursive = Boolean(options.recursive)
    emitter.closed = false
    emitter.close = () => { emitter.closed = true }
    emitter.ref = () => emitter
    emitter.unref = () => emitter
    emitter.emitFsEvent = (eventType, filename) => {
      if (!emitter.closed) listener(eventType, filename as unknown as string)
    }
    watchers.push(emitter)
    return emitter
  }
  return { watch, watchers }
}

it("does not poll while idle, uses consumer-gated fallback when native events drop, and releases resources", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-watch-idle-")))
  const root = join(temp, "workspace")
  const src = join(root, "src")
  await mkdir(src, { recursive: true })
  const page = join(src, "App.tsx")
  await writeFile(page, 'export default "v1"')

  const fake = createFakeVite()
  fake.modules.set(page.replaceAll("\\", "/"), new Set([{}]))
  const registry = createFakeWatchRegistry()
  let scanCount = 0
  const countingScan = async (ws: string, ex?: string) => {
    scanCount += 1
    return await scanWorkspaceTree(ws, ex)
  }

  const initial = await scanWorkspaceTree(root, join(root, "custom-cache"))
  const observer = observeWorkspace(root, "idle-test", fake.vite, initial, join(root, "custom-cache"), {
    watch: registry.watch,
    recursiveWatch: true,
    scan: countingScan,
    debounceMs: 10,
    consumerFallbackMs: 35
  })

  try {
    expect(registry.watchers).toHaveLength(1)
    expect(registry.watchers[0]!.recursive).toBe(true)

    // Idle (0 consumers): zero periodic scans even across several fallback windows.
    await new Promise((r) => setTimeout(r, 150))
    expect(scanCount).toBe(0)

    // Excluded native events must not trigger scans.
    registry.watchers[0]!.emitFsEvent("change", ".git/index.lock")
    registry.watchers[0]!.emitFsEvent("change", "node_modules/pkg/index.js")
    registry.watchers[0]!.emitFsEvent("change", "src/dist/bundle.js")
    registry.watchers[0]!.emitFsEvent("change", "custom-cache/entry.js")
    await new Promise((r) => setTimeout(r, 60))
    expect(scanCount).toBe(0)

    // Silent native event drop while an HMR consumer is open: consumer fallback catches edits.
    const changes: string[] = []
    fake.watcher.on("change", (file: string) => changes.push(file))
    const consumer = fake.connectClient()
    await expect.poll(() => scanCount, { timeout: 1_000 }).toBeGreaterThanOrEqual(1)

    await new Promise((r) => setTimeout(r, 20))
    await writeFile(page, 'export default "v2-fallback"')
    await expect.poll(() => changes.includes(page), { timeout: 1_000 }).toBe(true)

    // Disconnecting the last consumer stops fallback polling immediately.
    consumer.disconnect()
    await new Promise((r) => setTimeout(r, 50))
    const scansAfterDisconnect = scanCount
    await new Promise((r) => setTimeout(r, 150))
    expect(scanCount).toBe(scansAfterDisconnect)

    // Native event delivery while idle (e.g. for SSR Markdown invalidation) works without polling.
    await new Promise((r) => setTimeout(r, 20))
    await writeFile(page, 'export default "v3-native"')
    registry.watchers[0]!.emitFsEvent("change", "src/App.tsx")
    await expect.poll(() => changes.filter((f) => f === page).length, { timeout: 1_000 }).toBe(2)
  } finally {
    observer.close()
  }

  expect(registry.watchers.every((w) => w.closed)).toBe(true)
  expect(fake.wsEmitter.listenerCount("vite:client:connect")).toBe(0)
  expect(fake.wsEmitter.listenerCount("vite:client:disconnect")).toBe(0)
})

it("manages per-directory watchers cleanly on non-recursive platforms and closes them on requiresWarm", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-watch-linux-")))
  const root = join(temp, "workspace")
  const src = join(root, "src")
  await mkdir(src, { recursive: true })
  await mkdir(join(root, ".git"), { recursive: true })
  await mkdir(join(root, "node_modules/pkg"), { recursive: true })
  await writeFile(join(src, "App.tsx"), "export default 1")

  const fake = createFakeVite()
  const registry = createFakeWatchRegistry()
  const initial = await scanWorkspaceTree(root)
  const observer = observeWorkspace(root, "linux-test", fake.vite, initial, undefined, {
    watch: registry.watch,
    recursiveWatch: false,
    debounceMs: 10,
    consumerFallbackMs: 50
  })

  try {
    expect(registry.watchers.map((w) => w.dir).sort()).toEqual([root, src].sort())
    expect(registry.watchers.every((w) => !w.recursive)).toBe(true)

    // Adding an empty directory attaches a watcher for it; removing it closes that watcher.
    const emptyDir = join(src, "components")
    await mkdir(emptyDir)
    const srcWatcher = registry.watchers.find((w) => w.dir === src)!
    srcWatcher.emitFsEvent("rename", "components")
    await expect.poll(() => registry.watchers.some((w) => w.dir === emptyDir && !w.closed), { timeout: 1_000 }).toBe(true)

    await rm(emptyDir, { recursive: true })
    srcWatcher.emitFsEvent("rename", "components")
    await expect.poll(() => registry.watchers.find((w) => w.dir === emptyDir)?.closed, { timeout: 1_000 }).toBe(true)

    // Structural change (adding a file) sets requiresWarm, releases all watchers, and reloads reconnecting clients.
    await writeFile(join(src, "NewPage.tsx"), "export default 2")
    srcWatcher.emitFsEvent("rename", "NewPage.tsx")
    await expect.poll(() => registry.watchers.every((w) => w.closed), { timeout: 1_000 }).toBe(true)
    expect(fake.sent).toContainEqual({ type: "full-reload" })
    expect(await observer.check()).toBe(false)

    const lateClient = fake.connectClient()
    await expect.poll(() => lateClient.sent, { timeout: 1_000 }).toContainEqual({ type: "full-reload" })
    lateClient.disconnect()
  } finally {
    observer.close()
  }

  expect(fake.wsEmitter.listenerCount("vite:client:connect")).toBe(0)
  expect(fake.wsEmitter.listenerCount("vite:client:disconnect")).toBe(0)
})

it("degrades safely when native fs.watch fails without enabling idle polling", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-watch-degraded-")))
  const root = join(temp, "workspace")
  await mkdir(join(root, "src"), { recursive: true })
  const page = join(root, "src/App.tsx")
  await writeFile(page, 'export default "before"')

  const fake = createFakeVite()
  fake.modules.set(page.replaceAll("\\", "/"), new Set([{}]))
  let scanCount = 0
  const observer = observeWorkspace(root, "degraded-test", fake.vite, await scanWorkspaceTree(root), undefined, {
    watch() {
      const error = new Error("ENOSPC: watch limit reached") as NodeJS.ErrnoException
      error.code = "ENOSPC"
      throw error
    },
    scan: async (ws, ex) => {
      scanCount += 1
      return await scanWorkspaceTree(ws, ex)
    },
    consumerFallbackMs: 35
  })

  try {
    await new Promise((r) => setTimeout(r, 140))
    expect(scanCount).toBe(0)

    // Request preflight still catches edits while idle.
    await new Promise((r) => setTimeout(r, 20))
    await writeFile(page, 'export default "after-preflight"')
    expect(await observer.check()).toBe(true)
    expect(fake.invalidated.count).toBe(1)

    // Connected consumer gets fallback polling, then returns to zero polling on disconnect.
    const consumer = fake.connectClient()
    await expect.poll(() => scanCount, { timeout: 1_000 }).toBeGreaterThanOrEqual(3)
    consumer.disconnect()
    await new Promise((r) => setTimeout(r, 45))
    const settled = scanCount
    await new Promise((r) => setTimeout(r, 140))
    expect(scanCount).toBe(settled)
  } finally {
    observer.close()
  }
})

it("reflects edits, adds, renames, and deletes made while consumers are closed and releases resources on suspend/prune", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-watch-reopen-")))
  const root = join(temp, "workspaces/reopen")
  const src = join(root, "src")
  await mkdir(join(src, "pages"), { recursive: true })
  const first = join(src, "pages/first.tsx")
  const pageSource = (s: string) => `export default "${s}"; if (import.meta.hot) import.meta.hot.accept()`
  await writeFile(first, pageSource("initial"))
  await writeFile(join(src, "App.tsx"), "export default function App() { return null }")
  await writeFile(join(src, "router.ts"), 'export const pages = import.meta.glob("./pages/**/*.tsx", { eager: true })')

  server = await startShowRuntimeServer({
    workspaceRoot: join(temp, "workspaces"),
    dependencyRoot,
    cacheRoot: join(temp, "cache"),
    idleTtlMs: 50,
    idlePruneIntervalMs: 0
  })
  const base = `${server.url}/sessions/reopen/app/`
  const get = (path: string, headers?: Record<string, string>) => fetch(base + path, { headers: { ...headers, ...server!.transportHeaders() } })

  // Warm page and open then close an HMR consumer.
  const firstResponse = await get("src/pages/first.tsx")
  const firstEtag = firstResponse.headers.get("etag")!
  expect(await firstResponse.text()).toContain('"initial"')
  if (typeof WebSocket !== "undefined") {
    const client = await (await get("@vite/client")).text()
    const token = client.match(/const wsToken = "([^"]+)"/)?.[1]
    const vite = server.runtime.getSession("reopen")!.vite!
    const messages: Array<{ type: string }> = []
    ws = new WebSocket(`${server.url.replace("http:", "ws:")}${vite.config.base}__vite_hmr?token=${token}`, "vite-hmr", { headers: server!.transportHeaders() })
    ws.addEventListener("message", (e) => messages.push(JSON.parse(String(e.data))))
    await expect.poll(() => messages.some((m) => m.type === "connected")).toBe(true)
    ws.close()
    await expect.poll(() => vite.ws.clients.size).toBe(0)
    ws = undefined
  }

  // Edit while idle -> reopen sees fresh transform (200, not stale 304).
  await new Promise((r) => setTimeout(r, 20))
  await writeFile(first, pageSource("edited-while-idle"))
  const reopenedEdit = await get("src/pages/first.tsx", { "If-None-Match": firstEtag })
  expect(reopenedEdit.status).toBe(200)
  expect(await reopenedEdit.text()).toContain('"edited-while-idle"')

  // Add while idle -> reopen reflects new route.
  const added = join(src, "pages/added.tsx")
  await writeFile(added, pageSource("added-while-idle"))
  expect(await (await get("src/router.ts")).text()).toContain("added.tsx")
  expect(await (await get("src/pages/added.tsx")).text()).toContain('"added-while-idle"')

  // Rename while idle -> old path 404, new path 200, router updated.
  const renamed = join(src, "pages/renamed.tsx")
  await rename(added, renamed)
  expect((await get("src/pages/added.tsx")).status).toBe(404)
  expect(await (await get("src/pages/renamed.tsx")).text()).toContain('"added-while-idle"')
  const routerAfterRename = await (await get("src/router.ts")).text()
  expect(routerAfterRename).not.toContain("added.tsx")
  expect(routerAfterRename).toContain("renamed.tsx")

  // Delete while idle -> 404 and router updated.
  await rm(renamed)
  expect((await get("src/pages/renamed.tsx")).status).toBe(404)
  expect(await (await get("src/router.ts")).text()).not.toContain("renamed.tsx")

  // Suspend releases session Vite/observer, and reopening reflects edits made while suspended.
  const suspended = await server.runtime.suspendSession("reopen")
  expect(suspended.state).toBe("suspended")
  expect(server.runtime.getSession("reopen")?.vite).toBeUndefined()
  await writeFile(first, pageSource("after-suspend"))
  expect(await (await get("src/pages/first.tsx")).text()).toContain('"after-suspend"')

  // Idle pruning releases session Vite/observer cleanly.
  const session = server.runtime.getSession("reopen")!
  session.lastAccessedAt = new Date(Date.now() - 1_000)
  expect(await server.runtime.pruneIdleSessions()).toMatchObject([{ sessionId: "reopen", state: "idle" }])
  expect(session.vite).toBeUndefined()
  await writeFile(first, pageSource("after-prune"))
  expect(await (await get("src/pages/first.tsx")).text()).toContain('"after-prune"')
}, 60_000)
