import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import type { FSWatcher, WatchListener, WatchOptionsWithStringEncoding } from "node:fs"
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import WebSocket from "ws"
import type { ViteDevServer } from "vite"
import { afterEach, expect, it } from "vitest"
import { startShowRuntimeServer } from "./server.js"
import { workspaceFingerprint } from "./workspace-fingerprint.js"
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
  await writeFile(join(root, "public/report%20final.txt"), "percent")
  await writeFile(join(root, "public/report.html"), "<p>other</p>")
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

  const messages: Array<{ type: string; event?: string; data?: { ids: string[] }; updates?: Array<{ path: string }> }> = []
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
  const generation = server.runtime.getSession("test")!.vite!
  expect(await (await get("report.html")).text()).toContain("<p>other</p>")
  expect(await (await get("widget.js")).text()).toContain("widget = 1")
  await mkdir(join(root, "public/other"))
  const foreign = join(root, "public/other/new.js")
  await writeFile(foreign, "window.other = 1")
  // Even if Vite already indexed public/, a newly published URL works on
  // its first request. It must not evict the reader's HMR connection.
  expect(await (await get("other/new.js")).text()).toBe("window.other = 1")
  expect(server.runtime.getSession("test")!.vite).toBe(generation)
  await writeFile(join(root, "public/widget.js"), "window.widget = 2")
  if (ws) await expect.poll(() => messages.find((m) => m.event === "avibe:public-change")?.data?.ids, { timeout: 8_000 }).toEqual([createHash("sha256").update("/widget.js").digest("hex")])
  expect(messages.some((m) => m.type === "full-reload")).toBe(false)
  expect(await (await get("widget.js")).text()).toContain("widget = 2")
  expect(server.runtime.getSession("test")!.vite).toBe(generation)
  // Vite uses index.html as the synthetic importer for a plain miss. None
  // of these URLs should enter the compiler set checked on *every* request.
  for (let i = 0; i < 24; i++) expect((await get(`other/miss-${i}.js`)).status).toBe(404)
  const missing = join(root, "public/other/miss-0.js")
  for (const contents of ["v1", null, "v2"]) {
    messages.length = 0
    if (contents) await writeFile(missing, contents)
    else await rm(missing)
    if (ws) await expect.poll(() => messages.some((m) => m.data?.ids?.includes(
      createHash("sha256").update("/other/miss-0.js").digest("hex")
    )), { timeout: 8_000 }).toBe(true)
    expect(messages.some((m) => m.type === "full-reload")).toBe(false)
    expect(server.runtime.getSession("test")!.vite).toBe(generation)
  }
  expect(await (await get("other/miss-0.js")).text()).toBe("v2")
  expect(server.runtime.getSession("test")!.vite).toBe(generation)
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
  const literal = await get("report%2520final.txt")
  expect(await literal.text()).toBe("percent")
  const literalPath = join(root, "public/report%20final.txt")
  await writeFile(literalPath, "changed")
  expect(await (await get("report%2520final.txt", { "if-none-match": literal.headers.get("etag")! })).text()).toBe("changed")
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

it("treats explicitly imported public files and glob membership as compiler inputs", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-asset-import-")))
  const root = join(temp, "workspaces/test")
  await mkdir(join(root, "public"), { recursive: true })
  await mkdir(join(root, "src"))
  await writeFile(join(root, "src/App.tsx"), "export default () => null")
  await writeFile(join(root, "src/icon.ts"), 'import icon from "/fresh.png"; export default icon')
  await writeFile(join(root, "src/templates.ts"), 'export const pages = import.meta.glob("../**/new*.html", { eager: true, query: "?raw" })')
  await writeFile(join(root, "src/theme.css"), '@import url("../public/site theme.css");')
  await writeFile(join(root, "public/site theme.css"), '.before { color: red }')
  await writeFile(join(root, "src/image.css"), '.tile { background: url("/image.png"); }')
  const input = join(root, "public/input.json")
  await writeFile(input, '{"value":"before"}')
  server = await startShowRuntimeServer({ workspaceRoot: join(temp, "workspaces"), dependencyRoot, cacheRoot: join(temp, "cache") })
  const get = async (path: string, etag?: string) => fetch(`${server!.url}/sessions/test/app/${path}`, {
    headers: { ...server!.transportHeaders(), ...(etag ? { "if-none-match": etag } : {}) }
  })
  const before = await get("public/input.json?raw")
  expect(await before.text()).toContain("before")
  await writeFile(input, '{"value":"second"}')
  expect(await (await get("public/input.json?raw", before.headers.get("etag")!)).text()).toContain("second")
  await writeFile(join(root, "public/fresh.png"), "new")
  const icon = await get("src/icon.ts")
  expect(icon.status).toBe(200)
  expect(await icon.text()).toContain("fresh.png")
  const theme = await get("src/theme.css?direct")
  expect(await theme.text()).toContain(".before")
  await writeFile(join(root, "public/site theme.css"), '.after { color: blue }')
  expect(await (await get("src/theme.css?direct", theme.headers.get("etag")!)).text()).toContain(".after")
  await (await get("src/image.css?direct")).text()
  await writeFile(join(root, "public/image.png"), "image")
  expect(await (await get("src/image.css?direct")).text()).toContain("/show/test/image.png")
  expect(await (await get("src/templates.ts")).text()).not.toContain("new.html")
  await writeFile(join(root, "public/new.html"), "hello")
  expect(await (await get("src/templates.ts")).text()).toContain("new.html")
}, 60_000)

it("keeps plain scripts live outside Vite's client graph", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-plain-")))
  const script = join(temp, "widget.js")
  await writeFile(script, "window.widget = 1")
  await utimes(script, 1000, 1000)
  const fake = createFakeVite()
  const observer = observeWorkspace(temp, "plain", fake.vite, await scanWorkspaceTree(temp), undefined, {
    watch: createFakeWatchRegistry().watch
  })
  try {
    await writeFile(script, "window.widget = 2")
    expect(await observer.check()).toBe(true)
    expect(fake.sent).toContainEqual({ type: "full-reload" })
  } finally {
    observer.close()
  }
})

it("never walks the published archive or reacts to an unused publication", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-public-")))
  const archive = join(temp, "public", "other")
  await mkdir(archive, { recursive: true })
  await writeFile(join(archive, "bundle.js"), "one")
  const tree = await scanWorkspaceTree(temp)
  expect([...tree.dirs]).toEqual([temp])
  expect(tree.files.size).toBe(0)
  const fake = createFakeVite()
  const registry = createFakeWatchRegistry()
  const observer = observeWorkspace(temp, "archive", fake.vite, tree, undefined, { watch: registry.watch, recursiveWatch: true })
  try {
    await writeFile(join(archive, "two.html"), "two")
    await rm(join(archive, "bundle.js"))
    registry.watchers[0]!.emitFsEvent("rename", "public/other/two.html")
    expect(await observer.check()).toBe(true)
    expect(fake.sent).toEqual([])
    expect(fake.invalidated.count).toBe(0)
  } finally {
    observer.close()
  }
})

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

    // New resolver metadata still releases all watchers and reloads reconnecting clients.
    await writeFile(join(src, "package.json"), "{}")
    srcWatcher.emitFsEvent("rename", "package.json")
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

it("does not reload or re-warm Vite when an api handler writes to root data/, while keeping src/data/ and Markdown fingerprints live", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-watch-data-")))
  const root = join(temp, "workspaces/notes")
  const src = join(root, "src")
  await mkdir(join(src, "pages"), { recursive: true })
  await mkdir(join(src, "data"), { recursive: true })
  await mkdir(join(root, "api"), { recursive: true })
  await writeFile(join(src, "data/items.ts"), 'export const label = "v1"; if (import.meta.hot) import.meta.hot.accept()')
  await writeFile(
    join(src, "pages/index.tsx"),
    'import { label } from "../data/items"\nexport default function Page() { return label }\nif (import.meta.hot) import.meta.hot.accept()\n'
  )
  await writeFile(join(src, "App.tsx"), 'export default function App() { return null }')
  await writeFile(
    join(root, "api/notes.ts"),
    [
      'import { mkdir, readFile, rm, writeFile } from "node:fs/promises"',
      'import { join } from "node:path"',
      'export async function GET(_req: Request, ctx: { session: { workspace: string } }) {',
      '  const file = join(ctx.session.workspace, "data", "notes.json")',
      '  try { return new Response(await readFile(file, "utf8"), { headers: { "content-type": "application/json" } }) }',
      '  catch { return Response.json({ text: "" }) }',
      '}',
      'export async function POST(req: Request, ctx: { session: { workspace: string } }) {',
      '  const dir = join(ctx.session.workspace, "data")',
      '  await mkdir(dir, { recursive: true })',
      '  const body = await req.json()',
      '  await writeFile(join(dir, "notes.json"), JSON.stringify(body), "utf8")',
      '  return Response.json({ ok: true, ...body })',
      '}',
      'export async function DELETE(_req: Request, ctx: { session: { workspace: string } }) {',
      '  await rm(join(ctx.session.workspace, "data", "notes.json"), { force: true })',
      '  return Response.json({ ok: true })',
      '}',
      ""
    ].join("\n")
  )

  server = await startShowRuntimeServer({
    workspaceRoot: join(temp, "workspaces"),
    dependencyRoot,
    cacheRoot: join(temp, "cache")
  })
  const base = `${server.url}/sessions/notes/app/`
  const req = (path: string, init: RequestInit = {}) =>
    fetch(base + path, { ...init, headers: { ...init.headers, ...server!.transportHeaders() } })

  expect(await (await req("src/pages/index.tsx")).text()).toContain("items")
  expect(await (await req("src/data/items.ts")).text()).toContain('"v1"')
  const viteBefore = server.runtime.getSession("notes")!.vite!
  expect(viteBefore.config.server.watch).toBeNull()

  const messages: Array<{ type: string; updates?: Array<{ path: string }> }> = []
  if (typeof WebSocket !== "undefined") {
    const client = await (await req("@vite/client")).text()
    const token = client.match(/const wsToken = "([^"]+)"/)?.[1]
    expect(token).toBeTruthy()
    ws = new WebSocket(`${server.url.replace("http:", "ws:")}${viteBefore.config.base}__vite_hmr?token=${token}`, "vite-hmr", { headers: server.transportHeaders() })
    ws.addEventListener("message", (e) => messages.push(JSON.parse(String(e.data))))
    await expect.poll(() => messages.some((m) => m.type === "connected")).toBe(true)
    messages.length = 0
  }

  const fingerprintBefore = await workspaceFingerprint(root)

  // Creating data/ and writing notes.json via api/ must not reload or recreate Vite.
  const firstPost = await req("api/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "first" })
  })
  expect(firstPost.status).toBe(200)
  const secondPost = await req("api/notes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "second" })
  })
  expect(secondPost.status).toBe(200)

  // Wait past one consumer-fallback interval (1s) and fetch saved data back.
  await new Promise((r) => setTimeout(r, 1_250))
  expect(await (await req("api/notes")).json()).toEqual({ text: "second" })
  expect(messages.filter((m) => m.type === "full-reload")).toEqual([])
  expect(server.runtime.getSession("notes")!.vite).toBe(viteBefore)

  // Agent Markdown rendering still observes changed data/ through workspaceFingerprint.
  const fingerprintAfterWrite = await workspaceFingerprint(root)
  expect(fingerprintAfterWrite).not.toBe(fingerprintBefore)

  // Deleting inside data/ also must not reload or recreate Vite.
  expect((await req("api/notes", { method: "DELETE" })).status).toBe(200)
  await new Promise((r) => setTimeout(r, 1_250))
  expect(messages.filter((m) => m.type === "full-reload")).toEqual([])
  expect(server.runtime.getSession("notes")!.vite).toBe(viteBefore)

  // Editing nested src/data/ must still update and notify connected clients.
  await new Promise((r) => setTimeout(r, 20))
  await writeFile(join(src, "data/items.ts"), 'export const label = "v2"; if (import.meta.hot) import.meta.hot.accept()')
  if (ws) {
    await expect.poll(
      () => messages.some((m) => m.type === "full-reload" || m.updates?.some((u) => u.path === "/src/data/items.ts")),
      { timeout: 8_000 }
    ).toBe(true)
  }
  expect(await (await req("src/data/items.ts")).text()).toContain('"v2"')
}, 60_000)

it("handles root data/ case-insensitively on macOS/Windows and keeps symlinks, regular files named data, and src/data/ safe", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-watch-data-edge-")))

  // 1. Real root data/ directory vs nested src/data/ (recursive and non-recursive).
  const root = join(temp, "ws-dir")
  const srcData = join(root, "src/data")
  const rootData = join(root, "data")
  await mkdir(srcData, { recursive: true })
  await mkdir(join(rootData, "nested"), { recursive: true })
  await writeFile(join(srcData, "items.ts"), 'export const items = ["a"]')
  await writeFile(join(rootData, "state.json"), '{"count":1}')
  await writeFile(join(rootData, "nested/app.db"), "db-bytes")

  const tree = await scanWorkspaceTree(root)
  expect([...tree.files.keys()]).toEqual([join(srcData, "items.ts")])
  expect([...tree.dirs].sort()).toEqual([root, join(root, "src"), srcData].sort())

  // Recursive mode: native events under data/ trigger zero scans; src/data/ still triggers scans.
  const fakeRec = createFakeVite()
  const srcDataFile = join(srcData, "items.ts")
  fakeRec.modules.set(srcDataFile.replaceAll("\\", "/"), new Set([{}]))
  const recRegistry = createFakeWatchRegistry()
  let recScans = 0
  const recObserver = observeWorkspace(root, "data-rec", fakeRec.vite, tree, undefined, {
    watch: recRegistry.watch,
    recursiveWatch: true,
    scan: async (ws, ex) => { recScans += 1; return await scanWorkspaceTree(ws, ex) },
    debounceMs: 10,
    consumerFallbackMs: 50
  })
  try {
    recRegistry.watchers[0]!.emitFsEvent("change", "data/state.json")
    recRegistry.watchers[0]!.emitFsEvent("change", "data/nested/app.db")
    if (process.platform === "darwin" || process.platform === "win32") {
      recRegistry.watchers[0]!.emitFsEvent("change", "Data/state.json")
      recRegistry.watchers[0]!.emitFsEvent("change", "DATA/nested/app.db")
    }
    await new Promise((r) => setTimeout(r, 60))
    expect(recScans).toBe(0)

    const recChanges: string[] = []
    fakeRec.watcher.on("change", (file: string) => recChanges.push(file))
    await new Promise((r) => setTimeout(r, 20))
    await writeFile(srcDataFile, 'export const items = ["b"]')
    recRegistry.watchers[0]!.emitFsEvent("change", "src/data/items.ts")
    await expect.poll(() => recChanges.includes(srcDataFile), { timeout: 1_000 }).toBe(true)
  } finally {
    recObserver.close()
  }

  // Non-recursive mode (Linux): never attaches a watcher to root data/, still watches src/data/.
  const fakeLinux = createFakeVite()
  const linuxRegistry = createFakeWatchRegistry()
  const linuxObserver = observeWorkspace(root, "data-linux", fakeLinux.vite, tree, undefined, {
    watch: linuxRegistry.watch,
    recursiveWatch: false,
    debounceMs: 10,
    consumerFallbackMs: 50
  })
  try {
    expect(linuxRegistry.watchers.map((w) => w.dir).sort()).toEqual([root, join(root, "src"), srcData].sort())
  } finally {
    linuxObserver.close()
  }

  // 2. Mixed-case root Data/ directory: excluded on macOS and Windows, distinct on Linux.
  const caseRoot = join(temp, "ws-case")
  await mkdir(join(caseRoot, "Data"), { recursive: true })
  await mkdir(join(caseRoot, "src"), { recursive: true })
  await writeFile(join(caseRoot, "Data/state.json"), '{"v":1}')
  await writeFile(join(caseRoot, "src/App.tsx"), "export default 1")
  const caseTree = await scanWorkspaceTree(caseRoot)
  if (process.platform === "darwin" || process.platform === "win32") {
    expect([...caseTree.files.keys()]).toEqual([join(caseRoot, "src/App.tsx")])
    expect(caseTree.dirs.has(join(caseRoot, "Data"))).toBe(false)
  } else {
    expect([...caseTree.files.keys()].sort()).toEqual([join(caseRoot, "Data/state.json"), join(caseRoot, "src/App.tsx")].sort())
  }

  // 3. Regular file named `data` at root: still tracked (only a data/ directory is excluded), and src/ stays watched.
  const fileRoot = join(temp, "ws-file")
  await mkdir(join(fileRoot, "src"), { recursive: true })
  const dataFile = join(fileRoot, "data")
  const fileApp = join(fileRoot, "src/App.tsx")
  await writeFile(dataFile, "plain-file-v1")
  await writeFile(fileApp, "export default 1")
  const fileTree = await scanWorkspaceTree(fileRoot)
  expect([...fileTree.files.keys()].sort()).toEqual([dataFile, fileApp].sort())

  const fakeFile = createFakeVite()
  const fileRegistry = createFakeWatchRegistry()
  const fileObserver = observeWorkspace(fileRoot, "data-file", fakeFile.vite, fileTree, undefined, {
    watch: fileRegistry.watch,
    recursiveWatch: true,
    debounceMs: 10,
    consumerFallbackMs: 50
  })
  try {
    await new Promise((r) => setTimeout(r, 20))
    await writeFile(dataFile, "plain-file-v2")
    fileRegistry.watchers[0]!.emitFsEvent("change", "data")
    await expect.poll(() => fakeFile.sent, { timeout: 1_000 }).toContainEqual({ type: "full-reload" })
    expect(await fileObserver.check()).toBe(false)
  } finally {
    fileObserver.close()
  }

  // 4. Symlinks named `data` (pointing to src/, workspace root ., or outside the page):
  // recorded only as a symlink entry, never traversed, and never unwatch src/ or anything else.
  const outside = join(temp, "outside-target")
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, "secret.txt"), "outside")

  for (const [label, targetFor] of [
    ["to-src", (ws: string) => join(ws, "src")],
    ["to-root", (ws: string) => ws],
    ["to-outside", () => outside]
  ] as const) {
    const linkRoot = join(temp, `ws-link-${label}`)
    await mkdir(join(linkRoot, "src"), { recursive: true })
    const linkApp = join(linkRoot, "src/App.tsx")
    await writeFile(linkApp, 'export default "before"')
    await symlink(targetFor(linkRoot), join(linkRoot, "data"), process.platform === "win32" ? "junction" : "dir")

    const linkTree = await scanWorkspaceTree(linkRoot)
    // Link entry itself is tracked, target's children are never duplicated or unwatched.
    expect([...linkTree.files.keys()].sort()).toEqual([join(linkRoot, "data"), linkApp].sort())
    expect(linkTree.files.get(join(linkRoot, "data"))?.link).toBe(true)
    expect(linkTree.dirs.has(join(linkRoot, "src"))).toBe(true)

    const fakeLink = createFakeVite()
    fakeLink.modules.set(linkApp.replaceAll("\\", "/"), new Set([{}]))
    const linkRegistry = createFakeWatchRegistry()
    const linkChanges: string[] = []
    fakeLink.watcher.on("change", (file: string) => linkChanges.push(file))
    const linkObserver = observeWorkspace(linkRoot, `data-link-${label}`, fakeLink.vite, linkTree, undefined, {
      watch: linkRegistry.watch,
      recursiveWatch: true,
      debounceMs: 10,
      consumerFallbackMs: 50
    })
    try {
      await new Promise((r) => setTimeout(r, 20))
      await writeFile(linkApp, 'export default "after"')
      linkRegistry.watchers[0]!.emitFsEvent("change", "src/App.tsx")
      await expect.poll(() => linkChanges.includes(linkApp), { timeout: 1_000 }).toBe(true)
    } finally {
      linkObserver.close()
    }
  }
})

it("denies direct HTTP access to workspace-root data/ while keeping api/, src/data/, and public/data/ readable", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "show-data-http-")))
  const root = join(temp, "workspaces/vaulted")
  await mkdir(join(root, "src/pages"), { recursive: true })
  await mkdir(join(root, "src/data"), { recursive: true })
  await mkdir(join(root, "public/data"), { recursive: true })
  await mkdir(join(root, "data"), { recursive: true })
  await mkdir(join(root, "api"), { recursive: true })

  const secretFile = join(root, "data/x.json")
  await writeFile(secretFile, JSON.stringify({ secret: "top-secret-data" }))
  await writeFile(join(root, "data/app.db"), "sqlite-secret-bytes")
  await writeFile(join(root, "public/data/pub.json"), JSON.stringify({ public: "pub-data-ok" }))
  await writeFile(join(root, "src/data/items.ts"), 'export const label = "src-data-ok"')
  await writeFile(join(root, "src/pages/index.tsx"), 'export default function Page() { return <main>ok</main> }')
  await writeFile(join(root, "src/App.tsx"), 'export default function App() { return null }')
  await writeFile(
    join(root, "api/notes.ts"),
    [
      'import { readFile } from "node:fs/promises"',
      'import { join } from "node:path"',
      'export async function GET(_req: Request, ctx: { session: { workspace: string } }) {',
      '  return new Response(await readFile(join(ctx.session.workspace, "data", "x.json"), "utf8"), {',
      '    headers: { "content-type": "application/json" }',
      '  })',
      '}',
      ""
    ].join("\n")
  )

  if (process.platform !== "win32") {
    await symlink("data/x.json", join(root, "leak-root.json"))
    await symlink("../data/x.json", join(root, "public/leak-public.json"))
    await symlink("../../data/x.json", join(root, "public/data/leak-pubdata.json"))
    await symlink("../data/x.json", join(root, "src/leak-src.json"))
  }

  server = await startShowRuntimeServer({
    workspaceRoot: join(temp, "workspaces"),
    dependencyRoot,
    cacheRoot: join(temp, "cache")
  })
  const base = `${server.url}/sessions/vaulted/app/`
  const get = (path: string, extraHeaders: Record<string, string> = {}) =>
    fetch(base + path, { headers: { ...extraHeaders, ...server!.transportHeaders() } })

  // Warm session first via ordinary app module.
  expect(await (await get("src/data/items.ts")).text()).toContain("src-data-ok")

  const posixSecret = secretFile.replaceAll("\\", "/").replace(/^\/+/, "")
  const posixUpperSecret = posixSecret.replace(/\/data\/x\.json$/, "/Data/x.json")
  const posixEncodedSlashSecret = posixSecret.replace(/\/data\/x\.json$/, "/data%2Fx.json")

  const deniedPaths = [
    "data/x.json",
    "data/app.db",
    "data/x.json?raw",
    "data/x.json?import",
    "data/x.json?url",
    "data/x.json?inline",
    "Data/x.json",
    "DATA/x.json",
    "%64ata/x.json",
    "%2564ata/x.json",
    "data%2Fx.json",
    "data%2fx.json",
    "data%252Fx.json",
    "data%5Cx.json",
    "%64ata%2Fx.json",
    "src/../data/x.json",
    "src/..%2Fdata/x.json",
    "public/../data/x.json",
    "public/..%2Fdata/x.json",
    "/data/x.json",
    `@fs/${posixSecret}`,
    `@fs/${posixSecret}?raw`,
    `@fs/${posixSecret}?import`,
    `@fs/${posixSecret}?url`,
    `@fs/${posixUpperSecret}`,
    `@fs/${posixEncodedSlashSecret}`,
    "data/pub.json?raw",
    "data/pub.json?import",
    "data/pub.json?url",
    ...(process.platform !== "win32"
      ? ["leak-root.json", "leak-public.json", "data/leak-pubdata.json", "src/leak-src.json", "src/leak-src.json?raw"]
      : [])
  ]

  for (const context of ["private", "shared"] as const) {
    const headers = { "x-avibe-show-context": context }
    for (const path of deniedPaths) {
      const res = await get(path, headers)
      const body = await res.text()
      expect(res.status, `${context} ${path}`).toBe(404)
      expect(body, `${context} ${path}`).not.toContain("top-secret-data")
      expect(body, `${context} ${path}`).not.toContain("sqlite-secret-bytes")
    }

    // The page's own api/ handler, src/data/, and public/data/ continue to work.
    const apiRes = await get("api/notes", headers)
    expect(apiRes.status).toBe(200)
    expect(await apiRes.json()).toEqual({ secret: "top-secret-data" })

    const srcDataRes = await get("src/data/items.ts", headers)
    expect(srcDataRes.status).toBe(200)
    expect(await srcDataRes.text()).toContain("src-data-ok")

    const pubDataRes = await get("data/pub.json", headers)
    expect(pubDataRes.status).toBe(200)
    expect(await pubDataRes.json()).toEqual({ public: "pub-data-ok" })

    const pubDataVersioned = await get("data/pub.json?v=1", headers)
    expect(pubDataVersioned.status).toBe(200)
    expect(await pubDataVersioned.json()).toEqual({ public: "pub-data-ok" })
  }

  // Raw HTTP wire checks (without fetch client-side path normalization) for traversal,
  // double-slash, uppercase, and encoded-slash paths.
  const parsedUrl = new URL(server.url)
  const rawGet = (rawPath: string) => new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
    const req = httpRequest(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        method: "GET",
        path: rawPath,
        headers: server!.transportHeaders()
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => resolveReq({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }))
      }
    )
    req.on("error", rejectReq)
    req.end()
  })

  for (const rawPath of [
    "/sessions/vaulted/app/src/../data/x.json",
    "/sessions/vaulted/app/public/../data/x.json",
    "/sessions/vaulted/app//data/x.json",
    "/sessions/vaulted/app/data%2Fx.json",
    "/sessions/vaulted/app/src/..%2Fdata/x.json",
    "/sessions/vaulted/app/%64ata/x.json",
    "/sessions/vaulted/app/DATA/x.json"
  ]) {
    const res = await rawGet(rawPath)
    expect(res.status, rawPath).toBe(404)
    expect(res.body, rawPath).not.toContain("top-secret-data")
  }
}, 60_000)
