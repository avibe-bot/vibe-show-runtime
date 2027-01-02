import { randomUUID } from "node:crypto"
import { watch as fsWatch, type FSWatcher, type WatchListener, type WatchOptionsWithStringEncoding } from "node:fs"
import { lstat, readdir, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ViteDevServer } from "vite"

export const workspaceRevisions = new WeakMap<ViteDevServer, string>()
const CONSUMER_FALLBACK_POLL_MS = 1_000
const NATIVE_DEBOUNCE_MS = 25
const excluded = new Set(["node_modules", ".git", "dist", "build", ".vite-cache", ".show-vendor"])
type FileStamp = { identity: string; mtime: bigint; link: boolean }
export type Snapshot = Map<string, FileStamp>
export type WorkspaceTree = { root: string; files: Snapshot; dirs: Set<string>; excludeDir?: string }

export type NativeWatchFn = (
  filename: string,
  options: WatchOptionsWithStringEncoding,
  listener: WatchListener<string>
) => FSWatcher

export type ObserveWorkspaceOptions = {
  watch?: NativeWatchFn
  recursiveWatch?: boolean
  scan?: (workspace: string, excludeDir?: string) => Promise<WorkspaceTree>
  debounceMs?: number
  consumerFallbackMs?: number
}

function normalizeForCompare(path: string): string {
  const normalized = resolve(path)
  return process.platform === "win32" || process.platform === "darwin"
    ? normalized.toLowerCase()
    : normalized
}

function isSamePath(left: string, right: string): boolean {
  return normalizeForCompare(left) === normalizeForCompare(right)
}

function isWithinDir(candidate: string, dir: string): boolean {
  const rel = relative(normalizeForCompare(dir), normalizeForCompare(candidate))
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function isStrictlyWithinDir(candidate: string, dir: string): boolean {
  const rel = relative(normalizeForCompare(dir), normalizeForCompare(candidate))
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function isExcludedNativeEvent(
  watchedDir: string,
  filename: string | Buffer | null | undefined,
  recursive: boolean,
  dataDir: string,
  canonicalExclude?: string
): boolean {
  const name = typeof filename === "string" ? filename : filename ? String(filename) : ""
  if (!name) return false
  if (recursive) {
    const segments = name.split(/[\\/]+/).filter(Boolean)
    if (segments.some((segment) => excluded.has(segment))) return true
  } else if (excluded.has(name)) {
    return true
  }
  const target = join(watchedDir, name)
  if (isStrictlyWithinDir(target, dataDir)) return true
  if (canonicalExclude && isWithinDir(target, canonicalExclude)) return true
  return false
}

// Metadata only. Follow the workspace root (it can itself be a symlink),
// never directory entries that point elsewhere. A symlink's own identity is
// part of the snapshot; authorized targets in the workspace are scanned once.
export async function scanWorkspaceTree(workspace: string, excludeDir?: string): Promise<WorkspaceTree> {
  const root = await realpath(workspace)
  const dataDir = join(root, "data")
  // Vite serves public files from disk. Observe the ones actually used, not
  // every published site beside them (see observePublicAssets).
  const publicDir = join(root, "public")
  const resolvedExclude = excludeDir ? await realpath(excludeDir).catch(() => resolve(excludeDir)) : undefined
  const canonicalExclude = resolvedExclude && isStrictlyWithinDir(resolvedExclude, root) ? resolvedExclude : undefined
  const files: Snapshot = new Map()
  const dirs = new Set<string>()
  async function visit(dir: string) {
    // Dirent is a hint from the parent listing. Recheck before and after the
    // listing so a replaced directory cannot admit its target's children.
    if (await realpath(dir) !== dir) return
    const entries = await readdir(dir, { withFileTypes: true })
    if (await realpath(dir) !== dir) return
    dirs.add(dir)
    for (const entry of entries) {
      const file = join(dir, entry.name)
      if (
        excluded.has(entry.name) ||
        (entry.isDirectory() && (isSamePath(file, dataDir) || isSamePath(file, publicDir))) ||
        (canonicalExclude && isWithinDir(file, canonicalExclude))
      ) continue
      try {
        if (entry.isDirectory()) await visit(file)
        else {
          const s = await lstat(file, { bigint: true })
          files.set(file, { identity: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, mtime: s.mtimeMs, link: s.isSymbolicLink() })
        }
      } catch (error) {
        // A save/rename overlapped the scan. Never follow a vanished entry.
        if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
      }
    }
  }
  await visit(root)
  return { root, files, dirs, excludeDir: canonicalExclude }
}

export async function workspaceSnapshot(workspace: string, excludeDir?: string): Promise<Snapshot> {
  return (await scanWorkspaceTree(workspace, excludeDir)).files
}

// public/ is not a source tree. Keep metadata only for URLs that passed the
// request boundary. Re-resolve on every check: never follow a replaced parent
// out of public/ (in particular, into the workspace's private data/).
function observePublicAssets(vite: ViteDevServer, workspace: string) {
  const root = join(workspace, "public")
  const files = new Map<string, string>()

  async function identity(path: string) {
    try {
      const target = await realpath(path)
      if (!isStrictlyWithinDir(target, root)) return
      const s = await lstat(target, { bigint: true })
      if (s.isFile()) return `${target}:${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }

  async function track(pathname: string) {
    const path = join(root, pathname)
    if (!isStrictlyWithinDir(path, root) || files.has(path)) return
    const stamp = await identity(path)
    if (!stamp || files.has(path)) return
    files.set(path, stamp)
    // Vite caches public directory membership at startup, even with watch:null.
    // Register a first use before its middleware runs, including a file that
    // was published after startup with no native event.
    vite.watcher.emit("add", join(vite.config.publicDir, pathname))
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  async function changes() {
    const changed = new Map<string, string | undefined>()
    for (const [path, stamp] of files) {
      const current = await identity(path)
      if (current !== stamp) changed.set(path, current)
    }
    return changed
  }

  function publish(changed: Awaited<ReturnType<typeof changes>>) {
    if (!changed.size) return
    const paths: string[] = []
    for (const [path, stamp] of changed) {
      if (stamp) files.set(path, stamp)
      else files.delete(path)
      paths.push(`/${relative(root, path).split(sep).join("/")}`)
    }
    workspaceRevisions.set(vite, randomUUID())
    vite.ws.send("avibe:public-change", { paths })
  }

  return { root, track, changes, publish, tracks: (path: string) => files.has(path) }
}

// Idle warmed sessions never poll on a timer: passive native fs.watch delivers
// file notifications with zero periodic I/O, while request preflight check()
// guarantees freshness for reopened pages and requests even if native events
// are dropped. While at least one HMR WebSocket consumer is connected, a
// consumer-gated fallback check preserves live updates on filesystems that drop
// native events and stops immediately when the last consumer disconnects.
//
// The request preflight, native notifications, and consumer fallback share ONE
// ordered history. A request arriving during a scan gets the following pass,
// never a sample started before that request; concurrent waiters share it.
export function observeWorkspace(
  workspace: string,
  sessionId: string,
  vite: ViteDevServer,
  initial: WorkspaceTree,
  excludeDir?: string,
  options: ObserveWorkspaceOptions = {}
) {
  workspaceRevisions.set(vite, randomUUID())
  const watchImpl: NativeWatchFn = options.watch ?? ((target, opts, listener) => fsWatch(target, opts, listener))
  const recursiveWatch = options.recursiveWatch ?? (process.platform === "darwin" || process.platform === "win32")
  const scanTree = options.scan ?? scanWorkspaceTree
  const debounceMs = options.debounceMs ?? NATIVE_DEBOUNCE_MS
  const consumerFallbackMs = options.consumerFallbackMs ?? CONSUMER_FALLBACK_POLL_MS
  const resolvedExclude = initial.excludeDir ?? (excludeDir ? resolve(excludeDir) : undefined)
  const canonicalExclude = resolvedExclude && isStrictlyWithinDir(resolvedExclude, initial.root) ? resolvedExclude : undefined

  const watchedRoot = initial.root
  const dataDir = join(watchedRoot, "data")
  const assets = observePublicAssets(vite, watchedRoot)
  let previous = initial.files
  let fallbackDelay = consumerFallbackMs
  let requiresWarm = false
  let closed = false
  let running: Promise<void> | undefined
  let queued: Promise<void> | undefined
  let debounceTimer: ReturnType<typeof setTimeout> | undefined
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined
  const nativeWatchers = new Map<string, FSWatcher>()
  let nativeDegraded = false
  let degradedReason: string | undefined
  let degradedLogged = false

  function hasLiveConsumers(): boolean {
    return (vite.ws?.clients?.size ?? 0) > 0
  }

  function clearDebounceTimer() {
    if (!debounceTimer) return
    clearTimeout(debounceTimer)
    debounceTimer = undefined
  }

  function clearFallbackTimer() {
    if (!fallbackTimer) return
    clearTimeout(fallbackTimer)
    fallbackTimer = undefined
  }

  function closeNativeWatchers() {
    for (const watcher of nativeWatchers.values()) {
      try { watcher.close() } catch {}
    }
    nativeWatchers.clear()
  }

  function releaseWatchersAndTimers() {
    clearDebounceTimer()
    clearFallbackTimer()
    closeNativeWatchers()
  }

  function markDegraded(error: unknown, logRuntimeError: boolean) {
    nativeDegraded = true
    const message = error instanceof Error ? error.message : String(error)
    degradedReason ??= message
    if (logRuntimeError && !degradedLogged) {
      degradedLogged = true
      console.error(JSON.stringify({
        level: "warn",
        source: "show-runtime",
        event: "workspace-watch-degraded",
        sessionId,
        message
      }))
    }
  }

  function scheduleNativeScan() {
    if (closed || requiresWarm) return
    clearDebounceTimer()
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      runBackgroundCheck("native")
    }, debounceMs)
    debounceTimer.unref?.()
  }

  function scheduleFallbackPoll() {
    if (closed || requiresWarm || fallbackTimer || !hasLiveConsumers() || consumerFallbackMs <= 0) return
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined
      if (closed || requiresWarm || !hasLiveConsumers()) return
      runBackgroundCheck("fallback")
    }, fallbackDelay)
    fallbackTimer.unref?.()
  }

  function attachWatcher(dir: string, recursive: boolean, logRuntimeError: boolean) {
    if (closed || requiresWarm || nativeWatchers.has(dir)) return
    try {
      const watcher = watchImpl(dir, { recursive, persistent: false }, (_eventType, filename) => {
        if (closed || requiresWarm) return
        if (isExcludedNativeEvent(dir, filename, recursive, dataDir, canonicalExclude)) return
        if (filename && isStrictlyWithinDir(join(dir, filename), assets.root) && !assets.tracks(join(dir, filename))) return
        scheduleNativeScan()
      })
      watcher.on("error", (error) => {
        if (nativeWatchers.get(dir) === watcher) nativeWatchers.delete(dir)
        try { watcher.close() } catch {}
        if (closed || requiresWarm) return
        if (recursive) markDegraded(error, true)
        scheduleNativeScan()
      })
      nativeWatchers.set(dir, watcher)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (!recursive && (code === "ENOENT" || code === "ENOTDIR")) {
        scheduleNativeScan()
        return
      }
      markDegraded(error, logRuntimeError)
    }
  }

  function syncDirectoryWatchers(dirs: Set<string>, logRuntimeError: boolean) {
    if (closed || requiresWarm) return
    for (const [dir, watcher] of nativeWatchers) {
      if (dirs.has(dir)) continue
      nativeWatchers.delete(dir)
      try { watcher.close() } catch {}
    }
    for (const dir of dirs) {
      if (!nativeWatchers.has(dir)) attachWatcher(dir, false, logRuntimeError)
    }
  }

  async function scan() {
    if (closed || requiresWarm) return
    const started = performance.now()
    const [current, publicChanges] = await Promise.all([scanTree(workspace, excludeDir), assets.changes()])
    if (closed) return
    // Slow volumes and unusually large source trees should never keep a
    // consumer in a continuous scan. Native events and requests don't wait.
    fallbackDelay = Math.max(consumerFallbackMs, Math.min(30_000, (performance.now() - started) * 50))
    const changed = new Map<string, "change" | "add" | "unlink">()
    for (const [file, signature] of current.files) {
      const old = previous.get(file)
      if (old?.identity === signature.identity) continue
      changed.set(file, old ? "change" : "add")
    }
    for (const file of previous.keys()) if (!current.files.has(file)) changed.set(file, "unlink")
    if (current.root !== watchedRoot) requiresWarm = true
    for (const [file, event] of changed) {
      const old = previous.get(file)
      const stamp = current.files.get(file)
      // Config, resolution and compiler inputs have caches outside the graph;
      // a non-increasing mtime can fool Tailwind's internal scanner. A new,
      // unrelated file is not in itself a reason to evict a whole session.
      const name = relative(watchedRoot, file).split(sep).join("/")
      if (old?.link || stamp?.link || vite.config.configFile || name === "index.html" ||
          /(?:^|\/)(?:[^/]*config\.[^/]+|package\.json|\.env(?:\..*)?)$/i.test(name) ||
          (event === "change" && (stamp!.mtime <= old!.mtime || !/\.[cm]?[jt]sx?$/i.test(name))) ||
          (event === "unlink" && Object.values(vite.environments).some(env => env.moduleGraph.getModulesByFile(file.replaceAll("\\", "/"))?.size))) {
        requiresWarm = true
        break
      }
    }
    previous = current.files
    if (requiresWarm) {
      releaseWatchersAndTimers()
      // Module resolution (not just transforms) and public-file/glob indexes
      // depend on tree membership. Reuse the runtime's normal warm path on the
      // next request, including the reload requested by an already-open page.
      vite.ws.send({ type: "full-reload" })
    } else {
      if (!recursiveWatch) syncDirectoryWatchers(current.dirs, true)
      assets.publish(publicChanges)
      if (changed.size) {
        // A cached module may inline other inputs (e.g. CSS @import), or have
        // multiple URL/query variants. Invalidate before ANY conditional GET;
        // then let Vite deliver its normal plugin hooks and React HMR messages.
        workspaceRevisions.set(vite, randomUUID())
        for (const env of Object.values(vite.environments)) env.moduleGraph.invalidateAll()
        // Let Vite match add/unlink against its actual glob importers. Vite
        // otherwise broadcasts every HTML change in middleware mode.
        for (const [file, event] of changed) {
          if (!file.endsWith(".html")) vite.watcher.emit(event, file)
        }
      }
    }
  }

  function startScan() {
    clearDebounceTimer()
    clearFallbackTimer()
    running = scan().finally(() => {
      running = undefined
      if (!closed && !requiresWarm && hasLiveConsumers()) scheduleFallbackPoll()
    })
    return running
  }

  async function check() {
    if (closed || requiresWarm) return false
    if (!running) await startScan()
    else {
      queued ??= running.catch(() => {}).then(() => { queued = undefined; return startScan() })
      await queued
    }
    return !requiresWarm
  }

  function runBackgroundCheck(trigger: "native" | "fallback" | "connect") {
    if (closed || requiresWarm) return
    if (trigger === "fallback" && running) return
    if (trigger !== "fallback" && running && queued) return
    void check().catch((error) => {
      console.error(JSON.stringify({ level: "warn", source: "show-runtime", event: "workspace-poll-error", sessionId, trigger, message: String(error) }))
    })
  }

  const onClientConnect = (_data: unknown, client?: { send?: (payload: { type: "full-reload" }) => void; socket?: { readyState?: number } }) => {
    if (closed) return
    if (requiresWarm) {
      queueMicrotask(() => {
        if (!closed && requiresWarm && (client?.socket?.readyState === undefined || client.socket.readyState === 1)) {
          client?.send?.({ type: "full-reload" })
        }
      })
      return
    }
    scheduleFallbackPoll()
    runBackgroundCheck("connect")
  }

  const onClientDisconnect = () => {
    if (!hasLiveConsumers()) clearFallbackTimer()
  }

  if (recursiveWatch) attachWatcher(watchedRoot, true, false)
  else syncDirectoryWatchers(initial.dirs, false)

  if (typeof vite.ws?.on === "function") {
    vite.ws.on("vite:client:connect", onClientConnect)
    vite.ws.on("vite:client:disconnect", onClientDisconnect)
  }

  if (hasLiveConsumers()) scheduleFallbackPoll()

  if (!nativeDegraded && nativeWatchers.size > 0) {
    console.error(JSON.stringify({
      level: "info",
      source: "show-runtime",
      event: "workspace-watch",
      sessionId,
      mode: "native",
      recursive: recursiveWatch,
      watchedDirs: nativeWatchers.size,
      idlePolling: false,
      consumerFallbackIntervalMs: consumerFallbackMs
    }))
  } else {
    degradedLogged = true
    console.error(JSON.stringify({
      level: "warn",
      source: "show-runtime",
      event: "workspace-watch",
      sessionId,
      mode: "request-and-consumer",
      idlePolling: false,
      consumerFallbackIntervalMs: consumerFallbackMs,
      reason: degradedReason ?? "native-watch-unavailable"
    }))
  }

  return {
    check,
    trackPublic: assets.track,
    close() {
      if (closed) return
      closed = true
      releaseWatchersAndTimers()
      if (typeof vite.ws?.off === "function") {
        vite.ws.off("vite:client:connect", onClientConnect)
        vite.ws.off("vite:client:disconnect", onClientDisconnect)
      }
    }
  }
}
