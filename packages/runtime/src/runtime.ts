import { access, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { createHash } from "node:crypto"
import { builtinModules, createRequire } from "node:module"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import type { Plugin as EsbuildPlugin } from "esbuild"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import {
  createServer as createViteServer,
  defaultClientConditions,
  defaultClientMainFields,
  isCSSRequest
} from "vite"
import type { InlineConfig, Plugin, ViteDevServer } from "vite"
import {
  formatShowEventMessage,
  normalizeShowEvent,
  type AgentMark,
  type MarkAnchor,
  type ShowEvent,
  type ShowEventInput
} from "@avibe/show-sdk"
import type { ShowRuntime, ShowRuntimeOptions, ShowSession, ShowSessionStatus } from "./types.js"
import { createShadcnAlias } from "./aliases.js"
import { showHmrTransitionPlugin } from "./hmr-transition-plugin.js"
import {
  SSR_MARKDOWN_ENVIRONMENT,
  ssrMarkdownEntryPlugin
} from "./ssr-markdown-entry-plugin.js"
import { registerSsrModuleValidationInvalidator } from "./ssr-module-validation-cache.js"
import { hotUpdateEnvironments, publicIndexPlugin } from "./public-assets.js"
import { scopeStaticValidators } from "./static-validators.js"
import { observeWorkspace, scanWorkspaceTree } from "./workspace-freshness.js"
import { ensureSessionTemplate } from "./templates.js"
import { createVendorExternalizePlugins, isProvidedVendorSpecifier } from "./vendor-externalize-plugin.js"
import {
  defaultVendorCacheRoot,
  ensureVendorBundle,
  vendorImportMapPlugin,
  type VendorBundle
} from "./vendor-runtime.js"
import { createDependencyResolver, pruneSupersededCacheDirs, type DependencyResolver } from "./vendor.js"

const DEFAULT_IDLE_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_IDLE_PRUNE_INTERVAL_MS = 5 * 60 * 1000
/** Slack added to the cache-GC age cutoff (#31). An hour, deliberately: reclaiming disk an hour
 * later is free, but the wide margin makes every sub-hour touch/close/reuse race irrelevant — a
 * dir is only ever deleted long after any live process could still be resolving or closing it. */
const CACHE_GC_TRAILING_MARGIN_MS = 60 * 60 * 1000
const SLOW_TIMING_MS = Number(process.env.VIBE_SHOW_RUNTIME_SLOW_TIMING_MS ?? "1000")
const NODE_BUILTIN_SPECIFIERS = new Set([
  ...builtinModules,
  ...builtinModules.map((specifier) => `node:${specifier}`)
])
const RUNTIME_VITE_PACKAGE_ROOT = dirname(createRequire(import.meta.url).resolve("vite/package.json"))
const SSR_MARKDOWN_ACQUISITION_CONTRACT_VERSION = "ssr-markdown-acquisition-v1"
const SSR_OPTIMIZER_BOUNDARY_ERROR = "Show Page SSR dependency optimization was denied by the workspace boundary"
const SSR_MODULE_VALIDATION_CACHE_MAX_ENTRIES = 16_384
const SENSITIVE_FS_DENY_PATTERNS = [
  "**/.git",
  "**/.git/**",
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.crt",
  "**/*.key"
]
const viteCacheWarmLocks = new Map<string, Promise<void>>()
// One shared-install resolver per `node_modules` dir, built lazily on the first extras
// session that needs the fallback and reused across sessions. Anchored at the shared
// install so it resolves `import`-only packages (e.g. `@avibe/show-sdk/*`) that CJS
// `createRequire` cannot. Disposed in `close()`; a disposed entry is rebuilt on demand.
const sharedInstallResolvers = new Map<string, Promise<DependencyResolver>>()

function sharedInstallResolver(sharedNodeModules: string): Promise<DependencyResolver> {
  const existing = sharedInstallResolvers.get(sharedNodeModules)
  if (existing) return existing
  const built = createDependencyResolver(dirname(sharedNodeModules)).catch((error) => {
    if (sharedInstallResolvers.get(sharedNodeModules) === built) sharedInstallResolvers.delete(sharedNodeModules)
    throw error
  })
  sharedInstallResolvers.set(sharedNodeModules, built)
  return built
}

async function disposeSharedInstallResolvers() {
  const resolvers = [...sharedInstallResolvers.values()]
  sharedInstallResolvers.clear()
  await Promise.all(resolvers.map(async (resolver) => {
    await resolver.then((value) => value.cleanup()).catch(() => undefined)
  }))
}

type WorkspaceFileBoundary = {
  workspace: string
  workspaceRoots: string[]
  requestAllowedRoots: string[]
  allowedRoots: string[]
  cacheRoots: string[]
  ssrArtifactRoots: string[]
  validationCache: {
    canonicalTargets: Map<string, { target: string, identity: string }>
    canonicalVerdicts: Map<string, boolean>
    generation: number
  }
}

async function fileBoundaryRoots(paths: string[]): Promise<string[]> {
  const roots = await Promise.all(paths.map(async (path) => {
    const resolved = resolve(path)
    const canonical = await realpath(resolved).catch(() => resolved)
    return [resolved, canonical]
  }))
  return [...new Set(roots.flat())]
}

const CASE_INSENSITIVE_FS = process.platform === "win32" || process.platform === "darwin"
const VITE_TRANSFORM_QUERY_KEYS = new Set([
  "raw",
  "import",
  "url",
  "inline",
  "worker",
  "sharedworker",
  "direct",
  "html-proxy"
])

function workspaceFsDenyPatterns(workspaceRoots: string[]): string[] {
  return [
    ...SENSITIVE_FS_DENY_PATTERNS,
    // Scope the general dot-segment and root data/ rules to the workspace.
    // Runtime installs and shared dependencies legitimately live below dot
    // directories such as ~/.avibe; nested src/data/ and public/data/ stay allowed.
    ...workspaceRoots.flatMap((root) => {
      const workspaceGlob = escapeViteGlobPath(normalizePath(root))
      return [
        `${workspaceGlob}/**/.*`,
        `${workspaceGlob}/**/.*/**`,
        `${workspaceGlob}/data`,
        `${workspaceGlob}/data/**`
      ]
    })
  ]
}

function escapeViteGlobPath(path: string): string {
  return path.replace(/([\\*?[\]{}()!+@])/g, "\\$1")
}

function workspaceFileBoundaryPlugin(
  boundary: WorkspaceFileBoundary,
  observer: () => ReturnType<typeof observeWorkspace> | undefined
): Plugin {
  async function publicInput(file: string, fromLoad = false) {
    for (const base of boundary.workspaceRoots) {
      const path = relative(join(base, "public"), file)
      if (path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`)) {
        await observer()?.assets.input(path, fromLoad ? "load" : "css")
        return
      }
    }
  }

  return {
    name: "avibe-show-workspace-file-boundary",
    enforce: "pre",
    apply: "serve",
    async transform(code, id) {
      const file = ssrModuleFilePath(id)
      if (!file || relativeWithin(boundary.workspaceRoots, file) === undefined) return null
      if (isCSSRequest(id)) {
        // CSS imports are inlined without passing through load(). Tailwind
        // also reports its entire content scan via addWatchFile, so don't
        // treat all of those candidates as imported stylesheet dependencies.
        const references = /(?:@import\s+(?:url\(\s*)?|url\(\s*)(?:"([^"]+)"|'([^']+)'|([^"'()\s;]+))/gi
        for (const match of code.matchAll(references)) {
          const ref = (match[1] ?? match[2] ?? match[3]).replace(/[?#].*$/, "")
          if (!ref || ref.startsWith("//") || /^[a-z]+:/i.test(ref)) continue
          if (ref.startsWith("/")) await observer()?.assets.input(ref, "resolve")
          await publicInput(resolve(ref.startsWith("/") ? boundary.workspace : dirname(file), ref.replace(/^\//, "")))
        }
      } else if (code.includes("import.meta.glob")) {
        const patterns = importGlobSpecifiers(code)
        if (!patterns.length || patterns.some((pattern) => {
          // Compare the directory before the first glob operator. A pattern
          // rooted at the workspace can include public/ without naming it.
          const prefix = pattern.split(/[*?{[(]/, 1)[0]
          const directory = prefix.slice(0, prefix.lastIndexOf("/") + 1)
          const root = resolve(pattern.startsWith("/") ? boundary.workspace : dirname(file), directory.replace(/^\//, ""))
          return boundary.workspaceRoots.some((base) => {
            const published = join(base, "public")
            return relativeWithin([root], published) !== undefined || relativeWithin([published], root) !== undefined
          })
        })) await observer()?.watchPublicGlob()
      }
      return null
    },
    async resolveId(id, importer) {
      // Vite substitutes <root>/index.html for a direct HTTP request. Only
      // real imports (including inline HTML proxies) are compiler inputs.
      if (importer && id.startsWith("/") && !id.startsWith("/@") &&
          !boundary.workspaceRoots.some(root => sameFilesystemPath(importer, join(root, "index.html"))) &&
          relativeWithin(boundary.workspaceRoots, id) === undefined) {
        await observer()?.assets.input(id.replace(/[?#].*$/, ""), "resolve")
      }
      return null
    },
    async load(id) {
      if (id.startsWith("\0")) return null
      const file = ssrModuleFilePath(id)
      if (file) await publicInput(file, true)
      if (this.environment.name === "client") {
        if (await isDeniedClientDataModuleTarget(id, boundary)) {
          throw new Error("Show Page workspace data/ is not served to browsers")
        }
        return null
      }
      if (this.environment.name !== SSR_MARKDOWN_ENVIRONMENT) return null
      if (await isDeniedSsrModuleTarget(id, boundary)) {
        throw new Error("Show Page SSR module access was denied by the workspace boundary")
      }
      // CSS has no semantic output in Markdown. Stop at the validated entry so
      // Vite's CSS compiler cannot acquire nested imports or assets on its own.
      if (isCSSRequest(id)) return ""
      return null
    },
    configureServer(server) {
      // Vite's public/ middleware intentionally skips server.fs checks. Keep one
      // request boundary in front of every Vite serving path so public assets and
      // transformed/root files follow the same policy.
      server.middlewares.use((request, response, next) => {
        void isDeniedWorkspaceRequest(request.url, boundary).then(async (denied) => {
          if (!denied) {
            // Boundary validation above deliberately decodes nested escapes.
            // Vite serves the once-decoded name, including literal escapes.
            const pathname = decodeRequestPath(request.url, 1)
            const current = observer()
            if (current) {
              const asset = pathname && !pathname.startsWith("/@") ? await current.assets.request(pathname) : undefined
              scopeStaticValidators(request, response, asset ?? current.revision)
            }
            next()
            return
          }
          response.statusCode = 404
          response.setHeader("content-type", "text/plain; charset=utf-8")
          response.end("Not found")
        }).catch(next)
      })
    }
  }
}

function ssrOptimizerFileBoundaryPlugin(boundary: WorkspaceFileBoundary): EsbuildPlugin {
  return {
    name: "avibe-show-ssr-optimizer-file-boundary",
    setup(build) {
      // User-configured esbuild plugins run before Vite's dep-pre-bundle plugin.
      // Returning null after validation lets esbuild's default loader read the file.
      build.onLoad({ filter: /.*/, namespace: "file" }, async ({ path }) => {
        if (await isDeniedSsrModuleTarget(path, boundary)) {
          return { errors: [{ text: SSR_OPTIMIZER_BOUNDARY_ERROR }] }
        }
        return null
      })
    }
  }
}

async function isDeniedSsrModuleTarget(
  rawId: string,
  boundary: WorkspaceFileBoundary
): Promise<boolean> {
  const filePath = ssrModuleFilePath(rawId)
  if (!filePath) return true
  while (true) {
    const generation = boundary.validationCache.generation
    const canonical = await canonicalSsrModuleTarget(filePath, boundary)
    if (generation !== boundary.validationCache.generation) continue
    if (!canonical) return true
    const { target, identity } = canonical
    const cached = boundary.validationCache.canonicalVerdicts.get(target)
    if (cached !== undefined) {
      touchBoundedCache(boundary.validationCache.canonicalVerdicts, target, cached)
      if (!cached && cacheableCanonicalLookup(filePath, target, boundary)) {
        touchBoundedCache(boundary.validationCache.canonicalTargets, filePath, canonical)
      }
      return cached
    }
    const denied = relativeWithin(boundary.cacheRoots, target) !== undefined
      ? (() => {
          const artifactRelative = relativeWithin(boundary.ssrArtifactRoots, target)
          return artifactRelative === undefined || hasSensitiveFileSegment(normalizePath(artifactRelative))
        })()
      : isDeniedResolvedTarget(target, boundary)
    if (generation !== boundary.validationCache.generation) continue
    touchBoundedCache(boundary.validationCache.canonicalVerdicts, target, denied)
    if (!denied && cacheableCanonicalLookup(filePath, target, boundary)) {
      touchBoundedCache(boundary.validationCache.canonicalTargets, filePath, {
        target,
        identity
      })
    }
    return denied
  }
}

async function canonicalSsrModuleTarget(
  filePath: string,
  boundary: WorkspaceFileBoundary
): Promise<{ target: string, identity: string } | undefined> {
  let identity = await ssrModuleFileIdentity(filePath)
  if (!identity) {
    boundary.validationCache.canonicalTargets.delete(filePath)
    return undefined
  }
  const cached = boundary.validationCache.canonicalTargets.get(filePath)
  if (cached?.identity === identity) {
    touchBoundedCache(boundary.validationCache.canonicalTargets, filePath, cached)
    return cached
  }
  boundary.validationCache.canonicalTargets.delete(filePath)

  // A path may be replaced while it is being canonicalized. Only grant a
  // target observed under one stable lstat identity; repeated churn fails closed.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const target = await realpath(filePath).catch(() => undefined)
    if (!target) return undefined
    const confirmedIdentity = await ssrModuleFileIdentity(filePath)
    if (!confirmedIdentity) return undefined
    if (confirmedIdentity === identity) return { target, identity }
    identity = confirmedIdentity
  }
  return undefined
}

async function ssrModuleFileIdentity(filePath: string): Promise<string | undefined> {
  try {
    const value = await lstat(filePath, { bigint: true })
    return [
      value.dev,
      value.ino,
      value.mode,
      value.size,
      value.mtimeNs,
      value.ctimeNs
    ].join(":")
  } catch {
    return undefined
  }
}

function cacheableCanonicalLookup(
  filePath: string,
  target: string,
  boundary: WorkspaceFileBoundary
): boolean {
  // Workspace paths stay freshly canonicalized so a retargeted symlink cannot
  // reuse an allowed dependency verdict between invalidation signals.
  return relativeWithin(boundary.workspaceRoots, filePath) === undefined &&
    sameFilesystemPath(filePath, target)
}

function sameFilesystemPath(left: string, right: string): boolean {
  const normalizedLeft = normalizePath(resolve(left))
  const normalizedRight = normalizePath(resolve(right))
  return CASE_INSENSITIVE_FS
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight
}

function touchBoundedCache<Key, Value>(
  cache: Map<Key, Value>,
  key: Key,
  value: Value
): void {
  cache.delete(key)
  cache.set(key, value)
  while (cache.size > SSR_MODULE_VALIDATION_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next()
    if (oldest.done) break
    cache.delete(oldest.value)
  }
}

function clearSsrModuleValidationCache(boundary: WorkspaceFileBoundary): void {
  boundary.validationCache.generation += 1
  boundary.validationCache.canonicalTargets.clear()
  boundary.validationCache.canonicalVerdicts.clear()
}

function ssrModuleFilePath(rawId: string): string | undefined {
  const id = rawId.replace(/[?#].*$/, "")
  if (id.startsWith("file://")) {
    try {
      return resolve(fileURLToPath(id))
    } catch {
      return undefined
    }
  }
  if (id.startsWith("/@fs/")) return viteFsRequestPath(id)
  return isAbsolute(id) ? resolve(id) : undefined
}

async function isDeniedClientDataModuleTarget(
  rawId: string,
  boundary: WorkspaceFileBoundary
): Promise<boolean> {
  const filePath = ssrModuleFilePath(rawId)
  if (!filePath) return false
  const logicalRelative = relativeWithin(boundary.workspaceRoots, filePath)
  if (logicalRelative !== undefined && isRootDataRelativePath(normalizePath(logicalRelative))) return true
  const canonical = await realpath(filePath).catch(() => undefined)
  if (!canonical) return false
  const canonicalRelative = relativeWithin(boundary.workspaceRoots, canonical)
  return canonicalRelative !== undefined && isRootDataRelativePath(normalizePath(canonicalRelative))
}

async function isDeniedWorkspaceRequest(rawUrl: string | undefined, boundary: WorkspaceFileBoundary): Promise<boolean> {
  const pathname = decodeRequestPath(rawUrl)
  if (pathname === undefined) return true

  if (pathname.startsWith("/@fs/")) {
    const filePath = viteFsRequestPath(pathname)
    const workspaceRelative = relativeWithin(boundary.workspaceRoots, filePath)
    if (workspaceRelative !== undefined) {
      const normalized = normalizePath(workspaceRelative)
      if (hasDeniedWorkspaceSegment(normalized) || isRootDataRelativePath(normalized)) return true
    }
    const target = await realpath(filePath).catch(() => undefined)
    return target ? isDeniedResolvedTarget(target, boundary, boundary.requestAllowedRoots) : true
  }

  if (hasDeniedWorkspaceSegment(pathname)) return true

  // Workspace-root `data/` holds runtime files written by `api/` handlers and is
  // never served directly. Keep `public/data/*` readable on plain static requests
  // when a real non-denied file exists under `public/`, while rejecting Vite
  // transform queries (?raw, ?import, ?url, ...) that resolve against workspace root.
  if (isRootDataRelativePath(pathname)) {
    if (hasViteTransformQuery(rawUrl)) return true
    const publicTarget = await workspacePublicFileTarget(pathname, boundary.workspace)
    if (!publicTarget) return true
    return isDeniedResolvedTarget(publicTarget, boundary, boundary.requestAllowedRoots)
  }

  const target = await workspaceRequestFileTarget(pathname, boundary.workspace)
  return target ? isDeniedResolvedTarget(target, boundary, boundary.requestAllowedRoots) : false
}

function viteFsRequestPath(pathname: string): string {
  const rawPath = normalizePath(pathname.slice("/@fs/".length))
  // Vite emits POSIX absolute paths as `/@fs/home/...`, so removing the URL
  // prefix also removes the filesystem root slash. Restore it exactly once;
  // Windows drive paths are already absolute without a leading slash.
  const absolutePath = isAbsolute(rawPath) ? rawPath : `/${rawPath}`
  return resolve(absolutePath)
}

async function workspacePublicFileTarget(pathname: string, workspace: string): Promise<string | undefined> {
  const relativePath = pathname.replace(/^\/+/, "")
  if (!relativePath) return undefined
  try {
    const target = await realpath(resolve(workspace, "public", relativePath))
    if ((await stat(target)).isFile()) return target
  } catch {
    // No matching static file under public/.
  }
  return undefined
}

async function workspaceRequestFileTarget(pathname: string, workspace: string): Promise<string | undefined> {
  const relativePath = pathname.replace(/^\/+/, "")
  // Vite and sirv authorize the requested path, then follow symlinks while opening it.
  // Resolve the file they would serve so a harmless alias cannot hide a denied target.
  const candidates = [
    resolve(workspace, "public", relativePath),
    resolve(workspace, relativePath),
    resolve(workspace, "index.html")
  ]
  for (const candidate of candidates) {
    try {
      const target = await realpath(candidate)
      if ((await stat(target)).isFile()) return target
    } catch {
      // Vite may handle virtual, transformed, or missing paths after this boundary.
    }
  }
  return undefined
}

function isDeniedResolvedTarget(
  target: string,
  boundary: WorkspaceFileBoundary,
  allowedRoots = boundary.allowedRoots
): boolean {
  const workspaceRelative = relativeWithin(boundary.workspaceRoots, target)
  if (workspaceRelative !== undefined) {
    const normalized = normalizePath(workspaceRelative)
    return hasDeniedWorkspaceSegment(normalized) || isRootDataRelativePath(normalized)
  }
  const allowedRelative = relativeWithin(allowedRoots, target)
  if (allowedRelative !== undefined) {
    return hasSensitiveFileSegment(normalizePath(allowedRelative))
  }
  return true
}

function relativeWithin(roots: string[], target: string): string | undefined {
  const normalizedTarget = resolve(target)
  const compareTarget = CASE_INSENSITIVE_FS ? normalizedTarget.toLowerCase() : normalizedTarget
  for (const root of roots) {
    const normalizedRoot = resolve(root)
    const compareRoot = CASE_INSENSITIVE_FS ? normalizedRoot.toLowerCase() : normalizedRoot
    const candidate = relative(compareRoot, compareTarget)
    if (candidate === "" || (
      candidate !== ".." &&
      !candidate.startsWith(`..${sep}`) &&
      !isAbsolute(candidate)
    )) {
      return candidate
    }
  }
  return undefined
}

function decodeRequestPath(rawUrl: string | undefined, passes = 3): string | undefined {
  if (!rawUrl) return "/"
  let pathname: string
  try {
    // Collapse multiple leading slashes so `//data/x.json` cannot be parsed as a
    // scheme-relative host `data` with pathname `/x.json`.
    const normalizedUrl = rawUrl.startsWith("/") ? `/${rawUrl.replace(/^\/+/, "")}` : rawUrl
    pathname = new URL(normalizedUrl, "http://show-runtime.local").pathname
    // Decode more than once so nested encodings cannot turn into traversal or a
    // dot segment in a later middleware layer.
    for (let pass = 0; pass < passes; pass += 1) {
      const decoded = decodeURIComponent(pathname)
      if (decoded === pathname) break
      pathname = decoded
    }
  } catch {
    return undefined
  }
  return pathname.replace(/\\/g, "/")
}

function isRootDataSegment(segment: string): boolean {
  return CASE_INSENSITIVE_FS ? segment.toLowerCase() === "data" : segment === "data"
}

function isRootDataRelativePath(path: string): boolean {
  const first = path.split("/").filter(Boolean)[0]
  return first !== undefined && isRootDataSegment(first)
}

function hasViteTransformQuery(rawUrl: string | undefined): boolean {
  if (!rawUrl || !rawUrl.includes("?")) return false
  try {
    const normalizedUrl = rawUrl.startsWith("/") ? `/${rawUrl.replace(/^\/+/, "")}` : rawUrl
    const params = new URL(normalizedUrl, "http://show-runtime.local").searchParams
    for (const key of params.keys()) {
      if (VITE_TRANSFORM_QUERY_KEYS.has(key.toLowerCase())) return true
    }
  } catch {
    return true
  }
  return false
}

function hasDeniedWorkspaceSegment(path: string): boolean {
  return path.split("/").filter(Boolean).some((segment) =>
    segment.startsWith(".") || isSensitiveFileName(segment)
  )
}

function hasSensitiveFileSegment(path: string): boolean {
  return path.split("/").filter(Boolean).some(isSensitiveFileName)
}

function isSensitiveFileName(segment: string): boolean {
  const lower = segment.toLowerCase()
  return lower === ".git" ||
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".crt") ||
    lower.endsWith(".key")
}

type ShowRuntimeLifecycle = {
  onSessionIdlePruned?: (sessionId: string) => Promise<void>
}

export function createShowRuntime(
  options: ShowRuntimeOptions,
  lifecycle: ShowRuntimeLifecycle = {}
): ShowRuntime {
  const sessions = new Map<string, ShowSession>()
  // The most recently warmed shared vendor bundle. The server serves its assets at a
  // session-independent path; it's set the first time any session warms (the build is
  // cached per dependency root in `ensureVendorBundle`).
  let vendorBundle: VendorBundle | undefined
  // Every Vite optimize-cache root this runtime has warmed into (parent of the per-signature
  // `<hash>` dirs). Usually one, but with no explicit cacheRoot a session with declared extras
  // roots under its own workspace, so we track a set and GC-scan all of them (#31).
  const viteCacheRoots = new Set<string>()
  const idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
  const idlePruneIntervalMs = options.idlePruneIntervalMs ?? DEFAULT_IDLE_PRUNE_INTERVAL_MS
  // Maintenance heartbeat: keep the cache dirs this process owns fresh for the cross-process age GC
  // (#31) — the vendor bundle is memoized for the process lifetime (and non-self-healing if swept),
  // and an active session may go a while between browser fetches. Crucially this runs EVEN when idle
  // pruning is disabled (idlePruneIntervalMs === 0, a supported option): a shared-cache peer can't
  // see our sessions, so without the heartbeat it would delete a dir we are intentionally still
  // serving. Idle pruning still only runs when enabled. unref'd so it never keeps the process alive.
  const maintenanceIntervalMs = idlePruneIntervalMs > 0 ? idlePruneIntervalMs : DEFAULT_IDLE_PRUNE_INTERVAL_MS
  const maintenanceTimer = setInterval(() => {
    void heartbeatCacheDirs()
    if (idlePruneIntervalMs > 0) {
      void pruneIdleSessions().catch((error) => {
        console.error(JSON.stringify({
          level: "warn",
          source: "show-runtime",
          event: "idle-prune-error",
          message: error instanceof Error ? error.message : String(error)
        }))
      })
    }
  }, maintenanceIntervalMs)
  maintenanceTimer.unref?.()

  const retryLiveRefresh = new WeakSet<ShowSession>()
  const observers = new WeakMap<ViteDevServer, ReturnType<typeof observeWorkspace>>()
  const checkedDependencies = new WeakMap<ViteDevServer, string>()

  async function ensureSession(sessionId: string, basePath?: string): Promise<ShowSessionStatus> {
    const started = performance.now()
    const existing = getOrCreateSession(sessionId)
    const normalizedBasePath = normalizeBasePath(basePath, sessionId)
    for (;;) {
      // A single promise owns close -> create -> warm, not just the last step.
      // Publish it before yielding so concurrent module requests cannot create
      // competing generations or mistake a live refresh for a fresh session.
      if (existing.warming || existing.closing) {
        await (existing.warming ?? existing.closing)
        continue
      }
      const generation = existing.vite
      if (await canReuseActiveSession(existing, normalizedBasePath)) break
      if (existing.warming || existing.closing || generation !== existing.vite) continue
      const initializeTemplate = existing.state !== "active" && !retryLiveRefresh.has(existing)
      existing.warming = (async () => {
        if (generation) await closeSession(existing)
        existing.state = "warming"
        existing.updatedAt = new Date()
        try {
          const warmed = await warmSession(existing, normalizedBasePath, initializeTemplate)
          retryLiveRefresh.delete(existing)
          return warmed
        } catch (error) {
          if (!initializeTemplate) retryLiveRefresh.add(existing)
          await closeSession(existing)
          throw error
        }
      })().finally(() => { existing.warming = undefined })
      await existing.warming
      break
    }
    existing.lastAccessedAt = existing.updatedAt = new Date()
    logTiming("ensureSession", sessionId, started, { state: existing.state })
    return toStatus(existing)
  }

  async function canReuseActiveSession(session: ShowSession, basePath: string): Promise<boolean> {
    const vite = session.vite
    if (
      session.state !== "active" ||
      !vite ||
      session.closing ||
      session.warming ||
      session.basePath !== basePath
    ) {
      return false
    }

    const observer = observers.get(vite)
    if (!observer || !await observer.check()) return false
    // The observer already checked all graph inputs. Don't re-read and parse
    // every reachable source twice for every module in an unchanged graph.
    const revision = observer.revision
    const dependencySignature = checkedDependencies.get(vite) === revision
      ? session.dependencySignature
      : await sourceDependencySignature(session.workspace, options.uiPackageName ?? "@avibe/show-ui")
    if (dependencySignature === session.dependencySignature) checkedDependencies.set(vite, revision)
    return session.state === "active" &&
      session.vite === vite &&
      !session.closing &&
      !session.warming &&
      session.basePath === basePath &&
      session.dependencySignature === dependencySignature
  }

  async function getSessionStatus(sessionId: string): Promise<ShowSessionStatus> {
    const session = getOrCreateSession(sessionId)
    await pruneSessionIfIdle(session)
    return toStatus(session)
  }

  async function suspendSession(sessionId: string): Promise<ShowSessionStatus> {
    const session = getOrCreateSession(sessionId)
    await session.warming?.catch(() => undefined)
    await closeSession(session)
    return toStatus(session)
  }

  async function close() {
    clearInterval(maintenanceTimer)
    await Promise.all([...sessions.values()].map((session) => suspendSession(session.id)))
    await disposeSharedInstallResolvers()
  }

  async function pruneIdleSessions(): Promise<ShowSessionStatus[]> {
    const now = Date.now()
    const pruned: ShowSessionStatus[] = []
    for (const session of sessions.values()) {
      const status = await pruneSessionIfIdle(session, now)
      if (status) pruned.push(status)
    }
    return pruned
  }

  async function pruneSessionIfIdle(session: ShowSession, now = Date.now()): Promise<ShowSessionStatus | undefined> {
    if (session.state !== "active" || !session.lastAccessedAt) return undefined
    if (now - session.lastAccessedAt.getTime() <= idleTtlMs) return undefined
    const started = performance.now()
    await closeSession(session, "idle")
    await lifecycle.onSessionIdlePruned?.(session.id)
    logTiming("pruneIdleSession", session.id, started, { idleTtlMs, state: session.state })
    return toStatus(session)
  }

  function getOrCreateSession(sessionId: string): ShowSession {
    const existing = sessions.get(sessionId)
    if (existing) return existing
    const session: ShowSession = {
      id: sessionId,
      workspace: join(options.workspaceRoot, sessionId),
      state: "created",
      updatedAt: new Date(),
      events: [],
      messages: []
    }
    sessions.set(sessionId, session)
    return session
  }

  /** A session is "serving" — and its cache dir must be kept live — unless it has reached a terminal
   * state that released the dir. `closing` keeps its Vite server up until `waitForRequestsIdle()` +
   * `vite.close()` finish, and `warming`/`created`/`active` all own the dir; only `idle`/`suspended`
   * have let go. Keyed on STATE, not the transient `vite` pointer, so the async close window is
   * covered structurally rather than by timing (#31). */
  function isSessionServing(session: ShowSession): boolean {
    return session.state !== "idle" && session.state !== "suspended"
  }

  // Refresh the mtime of every cache dir this process still owns so the age-based GC (#31) never
  // treats a live dir as abandoned: the vendor bundle (memoized for the process lifetime) and every
  // serving session's Vite dir. Best-effort; runs on the maintenance heartbeat. Never throws.
  async function heartbeatCacheDirs(): Promise<void> {
    if (vendorBundle) await touchDir(vendorBundle.result.outDir)
    for (const session of sessions.values()) {
      if (isSessionServing(session)) await touchDir(session.cacheDir)
    }
  }

  /** Basenames of the Vite cache dirs still being served (active or still-closing), which the GC
   * must keep. A suspended/idle-pruned session's dir is NOT live and is allowed to age out. */
  function liveViteCacheDirNames(): string[] {
    return [...sessions.values()]
      .filter(isSessionServing)
      .map((session) => session.cacheDir)
      .filter((dir): dir is string => Boolean(dir))
      .map((dir) => basename(dir))
  }

  // Best-effort GC of superseded vendor + Vite cache-identity dirs (#31). Keeps the current vendor
  // identity and every serving session's Vite dir, and deletes only identity dirs untouched for
  // longer than the cutoff — provably abandoned, since a live dir is touched on warm/access and by
  // the heartbeat. Never throws.
  async function pruneRuntimeCaches(): Promise<void> {
    // The cutoff must exceed how long a live dir can go untouched: the longer of the maintenance
    // heartbeat cadence and the idle-prune cadence, on top of the idle TTL a session can sit before
    // it's pruned, plus an hour of slack. The heartbeat runs even when idle pruning is disabled, so
    // it (not idlePruneIntervalMs) is the real touch cadence — take the max to be safe either way.
    const maxAgeMs = idleTtlMs + Math.max(maintenanceIntervalMs, idlePruneIntervalMs) + CACHE_GC_TRAILING_MARGIN_MS
    try {
      if (vendorBundle) {
        await pruneSupersededCacheDirs(dirname(vendorBundle.result.outDir), {
          keep: [basename(vendorBundle.result.outDir)],
          maxAgeMs
        })
      }
      const liveDirs = liveViteCacheDirNames()
      for (const root of viteCacheRoots) {
        await pruneSupersededCacheDirs(root, { keep: liveDirs, maxAgeMs })
      }
    } catch {
      // Cache GC is best-effort maintenance; never let it disrupt serving.
    }
  }

  async function warmSession(session: ShowSession, basePath: string, initializeTemplate: boolean): Promise<ShowSession> {
    const started = performance.now()
    const mkdirStarted = performance.now()
    await mkdir(session.workspace, { recursive: true })
    logTiming("warmSession.mkdir", session.id, mkdirStarted)
    const templateStarted = performance.now()
    const uiPackageName = options.uiPackageName ?? "@avibe/show-ui"
    // A tree edit may remove a scaffold file deliberately. A live refresh must
    // not replace it with template contents while rebuilding Vite's indexes.
    if (initializeTemplate) await ensureSessionTemplate(session.workspace, uiPackageName)
    logTiming("warmSession.template", session.id, templateStarted)
    const dependencyRoot = await resolveDependencyRoot(options.dependencyRoot, uiPackageName)
    const vendorStarted = performance.now()
    const bundle = await ensureVendorBundle({
      dependencyRoot,
      vendorCacheRoot: defaultVendorCacheRoot(dependencyRoot, options.cacheRoot),
      uiPackageName
    })
    vendorBundle = bundle
    // The bundle's manifest IS the authoritative provided set (exactly what the
    // bundle + import map cover). Externalize + optimize filtering key off it so the
    // browser never sees a bare specifier the import map can't resolve.
    const providedSpecifiers = bundle.result.manifest.specifiers
    logTiming("warmSession.vendorBundle", session.id, vendorStarted, { hash: bundle.result.manifest.hash, baseUrl: bundle.baseUrl })
    const dependencyStarted = performance.now()
    const sourceDependencies = await sourceDependenciesForWorkspace(session.workspace, uiPackageName)
    logTiming("warmSession.sourceDependencies", session.id, dependencyStarted, { signature: sourceDependencies.signature, extraBareImports: sourceDependencies.extraBareImports.length, declaredExtras: sourceDependencies.declaredExtras.entries.length })
    const sharedNodeModules = join(dependencyRoot, "node_modules")
    await access(sharedNodeModules)
    const packageRoots = await resolveAllowedPackageRoots(sharedNodeModules, [uiPackageName, "@avibe/show-sdk"])
    const linkStarted = performance.now()
    const sharedDependencies = await ensureSessionDependencies(
      session.workspace,
      sourceDependencies.declaredExtras,
      sharedNodeModules,
      packageRoots,
      uiPackageName
    )
    logTiming("warmSession.dependencyLink", session.id, linkStarted, { nodeModules: sharedDependencies.nodeModules, extrasSignature: sharedDependencies.extrasSignature })
    const cacheStarted = performance.now()
    const cacheDir = await viteCacheDir(sharedDependencies.nodeModules, options.cacheRoot, sourceDependencies.signature, bundle.result.manifest.hash)
    session.cacheDir = cacheDir
    viteCacheRoots.add(dirname(cacheDir))
    logTiming("warmSession.cacheDir", session.id, cacheStarted, { cacheDir })
    // The vendor + Vite dirs this warm serves from were already touched at their resolution
    // chokepoints (ensureVendorBundle / viteCacheDir), so we can reclaim abandoned identity dirs
    // now — anything untouched past the (hours-wide) cutoff belongs to no live process (#31).
    void pruneRuntimeCaches()
    const workspaceRoots = await fileBoundaryRoots([session.workspace])
    const requestAllowedRoots = await fileBoundaryRoots([
      session.workspace,
      cacheDir,
      RUNTIME_VITE_PACKAGE_ROOT,
      sharedDependencies.nodeModules,
      sharedDependencies.sharedNodeModules,
      ...sharedDependencies.packageRoots
    ])
    const cacheRoots = await fileBoundaryRoots([cacheDir])
    // A configured dependency root may be a symlink forest whose canonical
    // package targets sit outside the logical node_modules directory. Those
    // targets are valid Markdown module origins, but are not added to the human
    // request roots (which intentionally expose only the Runtime's public UI/SDK
    // packages and ordinary dependency directory).
    const ssrAllowedRoots = [
      ...requestAllowedRoots,
      ...await resolveSymlinkedPackageRoots(sharedDependencies.sharedNodeModules)
    ]
    // Derive the environment subdirectory from each logical/canonical cache
    // root, but never realpath the subdirectory itself: a replaced symlink must
    // not turn its outside target into an authorized artifact provenance root.
    const ssrArtifactRoots = cacheRoots.map((root) =>
      resolve(root, `deps_${SSR_MARKDOWN_ENVIRONMENT}`)
    )
    const fileBoundary: WorkspaceFileBoundary = {
      workspace: resolve(session.workspace),
      workspaceRoots,
      requestAllowedRoots,
      allowedRoots: ssrAllowedRoots,
      cacheRoots,
      ssrArtifactRoots,
      validationCache: {
        canonicalTargets: new Map(),
        canonicalVerdicts: new Map(),
        generation: 0
      }
    }
    const ssrOptimizeIncludes = await optimizableBareImports(
      [...new Set([
        ...sourceDependencies.extraBareImports.filter(isSsrJavascriptSpecifier),
        "react",
        "react/jsx-dev-runtime",
        "react/jsx-runtime",
        "react-dom",
        "react-dom/server.browser"
      ])],
      sharedDependencies.nodeModules,
      sharedDependencies.sharedNodeModules,
      fileBoundary
    )
    let observer: ReturnType<typeof observeWorkspace> | undefined
    const viteConfig = {
      // The outer runtime owns the Show Page SPA fallback. Vite's default `spa`
      // middleware also rewrites missing assets and reserved paths to index.html,
      // which makes a typo such as `missing.js` look like a successful document
      // response. `custom` keeps Vite's real-file and transform middleware while
      // letting server.ts retry only route-shaped misses against the entry HTML.
      appType: "custom",
      base: basePath,
      root: session.workspace,
      cacheDir,
      server: {
        watch: null,
        hotUpdateEnvironments,
        middlewareMode: options.server ? { server: options.server } : true,
        hmr: {
          server: options.server,
          path: `__vite_hmr`
        },
        fs: {
          strict: true,
          allow: requestAllowedRoots,
          deny: workspaceFsDenyPatterns(workspaceRoots)
        }
      },
      plugins: [
        publicIndexPlugin,
        workspaceFileBoundaryPlugin(fileBoundary, () => observer),
        ssrMarkdownEntryPlugin(),
        vendorImportMapPlugin(bundle),
        ...createVendorExternalizePlugins(providedSpecifiers),
        // Extras sessions resolve their own declared extras from workspace/node_modules;
        // any other non-provided shared dep falls back to the shared install here (no
        // parent symlink). Skipped when node_modules already IS the shared install.
        ...(sharedDependencies.nodeModules === sharedDependencies.sharedNodeModules
          ? []
          : [sharedResolveFallbackPlugin(sharedDependencies.sharedNodeModules, providedSpecifiers)]),
        showHmrTransitionPlugin({ fallbackDelaySeconds: options.fallbackDelaySeconds }),
        // Tailwind v4 is a built-in runtime capability: `src/styles.css` opts in with
        // `@import "tailwindcss";` (see templates.ensureSessionTemplate), and the plugin
        // scans the workspace `src/**` for utility classes. It only transforms CSS, so it
        // composes with the vendor import-map/externalize plugins (which own JS specifiers)
        // and never sees a bare module they resolve.
        tailwindcss(),
        react()
      ] as InlineConfig["plugins"],
      resolve: {
        alias: createShadcnAlias(uiPackageName) as InlineConfig["resolve"] extends { alias?: infer Alias } ? Alias : never,
        // Singleton guard: even though React is served bare via the import map,
        // dedupe keeps any stray local resolution collapsed to one copy.
        dedupe: ["react", "react-dom"]
      },
      environments: {
        // Keep API handlers on Vite's ordinary Node SSR environment. Only this
        // renderer-owned graph is inlined for evaluation inside the worker VM.
        [SSR_MARKDOWN_ENVIRONMENT]: {
          consumer: "server",
          keepProcessEnv: false,
          resolve: {
            noExternal: true,
            conditions: [...defaultClientConditions],
            mainFields: [...defaultClientMainFields]
          },
          // CJS dependencies need browser-platform prebundling before the fully
          // inlined graph can execute in the authority-free sandbox. The same
          // canonical file validator runs before every optimizer input is read;
          // only this environment's provenance-checked artifact directory is
          // readable by its later module graph.
          optimizeDeps: {
            noDiscovery: true,
            include: ssrOptimizeIncludes,
            esbuildOptions: {
              platform: "browser",
              plugins: [ssrOptimizerFileBoundaryPlugin(fileBoundary)]
            }
          }
        }
      },
      optimizeDeps: {
        noDiscovery: true,
        // The provided vendor set is externalized (left bare for the import map),
        // so the optimizer only handles the app's OWN non-provided bare imports.
        // `exclude` for the provided set is added by the externalize plugin's
        // `config` hook (single source of truth in vendor-externalize-plugin).
        //
        // For extras sessions, a non-provided bare import that does NOT resolve from
        // the session's own node_modules (it lives only in the shared install) is left
        // OUT of `include`: Vite's optimizer can't pre-bundle it from the session root,
        // and the shared resolve fallback serves it on demand instead. Keeping it in
        // `include` would only emit a misleading "Failed to resolve dependency" warning.
        include: await optimizableBareImports(
          sourceDependencies.extraBareImports.filter((specifier) =>
            !isProvidedVendorSpecifier(specifier, providedSpecifiers) &&
            !NODE_BUILTIN_SPECIFIERS.has(specifier)
          ),
          sharedDependencies.nodeModules,
          sharedDependencies.sharedNodeModules
        )
      }
    } satisfies InlineConfig
    await withViteCacheWarmLock(cacheDir, async () => {
      const viteStarted = performance.now()
      const excludedCache = await realpath(dirname(cacheDir))
      const baseline = await scanWorkspaceTree(session.workspace, excludedCache)
      session.vite = await createViteServer(viteConfig)
      observer = observeWorkspace(session.workspace, session.id, session.vite, baseline, excludedCache)
      observers.set(session.vite, observer)
      registerSsrModuleValidationInvalidator(
        session.vite,
        (changedPath) => {
          if (
            changedPath === undefined ||
            relativeWithin(fileBoundary.allowedRoots, resolve(changedPath)) !== undefined
          ) {
            clearSsrModuleValidationCache(fileBoundary)
          }
        }
      )
      logTiming("warmSession.createViteServer", session.id, viteStarted, { cacheDir, basePath })
      const entryStarted = performance.now()
      await warmEntryModuleGraph(session.vite, sourceDependencies.entryRequests)
      logTiming("warmSession.warmEntryModuleGraph", session.id, entryStarted, { entries: sourceDependencies.entryRequests.length })
    })
    session.state = "active"
    session.basePath = basePath
    session.dependencySignature = sourceDependencies.signature
    session.updatedAt = new Date()
    logTiming("warmSession.total", session.id, started, { cacheDir, basePath })
    return session
  }

  async function warmEntryModuleGraph(vite: ViteDevServer, entryRequests: string[]) {
    for (const entryRequest of entryRequests) {
      await vite.warmupRequest(entryRequest)
    }
    await vite.waitForRequestsIdle()
  }

  async function closeSession(session: ShowSession, nextState: ShowSession["state"] = "suspended") {
    if (session.closing) {
      await session.closing
      return
    }
    const vite = session.vite
    if (!vite) {
      session.state = nextState
      session.updatedAt = new Date()
      return
    }
    observers.get(vite)?.close()
    observers.delete(vite)
    session.state = "closing"
    session.updatedAt = new Date()
    session.closing = (async () => {
      try {
        await vite.waitForRequestsIdle()
        await vite.close()
      } finally {
        if (session.vite === vite) {
          session.vite = undefined
        }
        session.closing = undefined
        session.state = nextState
        session.updatedAt = new Date()
      }
    })()
    await session.closing
  }

  return {
    ensureSession,
    getSessionStatus,
    pruneIdleSessions,
    getSession: (sessionId: string) => sessions.get(sessionId),
    getVendorBundle: () => vendorBundle,
    suspendSession,
    recordAgentMark(sessionId: string, mark: AgentMark, anchor?: MarkAnchor) {
      return recordShowEvent(sessionId, { type: "assistant.mark.created", mark, anchor })
    },
    recordShowEvent,
    listSessionEvents(sessionId: string) {
      return [...getOrCreateSession(sessionId).events]
    },
    listSessionMessages(sessionId: string) {
      return [...getOrCreateSession(sessionId).messages]
    },
    close
  }

  function recordShowEvent(sessionId: string, payload: ShowEventInput | ShowEvent) {
    const session = getOrCreateSession(sessionId)
    const event = normalizeShowEvent(payload, sessionId)
    const content = formatShowEventMessage(event)
    session.events.push(event)
    if (content) {
      session.messages.push({
        id: `${event.id}:message`,
        role: messageRoleForEvent(event),
        content,
        createdAt: event.createdAt,
        eventId: event.id
      })
    }
    session.updatedAt = new Date()
    return event
  }
}

function messageRoleForEvent(event: ShowEvent): "assistant" | "user" | "system" {
  if (event.type.startsWith("assistant.")) return "assistant"
  if (event.type.startsWith("human.")) return "user"
  return "system"
}

function normalizeBasePath(basePath: string | undefined, sessionId: string) {
  const fallback = `/show/${encodeURIComponent(sessionId)}/`
  const raw = (basePath || fallback).trim()
  const withLeadingSlash = raw.startsWith("/") ? raw : `/${raw}`
  return withLeadingSlash.endsWith("/") ? withLeadingSlash : `${withLeadingSlash}/`
}

type SharedDependencies = {
  /** node_modules Vite resolves from (the shared symlink, or the session extras dir). */
  nodeModules: string
  /** The shared, pinned install dir (`<dependencyRoot>/node_modules`). */
  sharedNodeModules: string
  /** Extra dirs to add to `server.fs.allow` beyond the shared install + package roots. */
  packageRoots: string[]
  /** Signature of the declared extras the workspace was installed against. */
  extrasSignature: string
}

/**
 * Resolve a session's dependency layering and (re)install per-session extras.
 *
 * The shared install is reached two different ways depending on the layer, but the
 * runtime NEVER mutates anything outside the session's own `workspace/node_modules`
 * (a host app could be configured with `workspaceRoot` pointing at its own root):
 *  - **No declared extras** (today's behavior, unchanged): `workspace/node_modules`
 *    is a symlink to the shared, pinned install — that single dir resolves every
 *    non-provided dep the app uses, and the session shares the global optimize cache.
 *  - **Declared extras**: install ONLY the declared extras (+ their transitive,
 *    non-provided deps) into `workspace/node_modules` as a real, session-private dir.
 *    Vite resolves the extras from there first; any OTHER non-provided shared dep the
 *    app imports is served by the shared-install resolve fallback (`sharedResolveFallbackPlugin`,
 *    wired in `warmSession`), NOT by a symlink into a parent dir. The provided vendor
 *    set (react, `@avibe/show-ui/*`, ...) is never installed per session — it stays
 *    externalized to the shared bundle (Stage R-B), so a session can't fork React.
 */
async function ensureSessionDependencies(
  workspace: string,
  declaredExtras: DeclaredExtras,
  sharedNodeModules: string,
  packageRoots: string[],
  uiPackageName = "@avibe/show-ui"
): Promise<SharedDependencies> {
  if (declaredExtras.entries.length === 0) {
    // Shared-only: workspace/node_modules -> shared install. Drop any stale extras
    // real dir from a previous warm so reverting to no-extras restores the symlink.
    await ensureSharedSymlink(join(workspace, "node_modules"), sharedNodeModules)
    return { nodeModules: sharedNodeModules, sharedNodeModules, packageRoots, extrasSignature: "shared" }
  }

  // Extras: the session node_modules becomes the private extras install. Non-provided
  // shared deps stay reachable via the resolve fallback (see warmSession), so we never
  // touch a parent/shared `node_modules` that may be a real host directory.
  const extrasDir = await ensureSessionExtrasInstall(workspace, declaredExtras)
  // The human CSS pipeline and the fully inlined Markdown graph cannot use the
  // shared JS fallback for every Runtime-owned package. Link the pinned copies
  // into the private install: Tailwind/UI serve CSS filesystem resolution, while
  // React/React DOM and Motion give Markdown one physical singleton source.
  // Browser JS still externalizes to the shared vendor import map.
  for (const packageName of ["tailwindcss", uiPackageName, "react", "react-dom", "motion"]) {
    await ensureSharedPackageLink(extrasDir, sharedNodeModules, packageName)
  }
  const declaredPackageRoots = await resolveAllowedPackageRoots(extrasDir, declaredExtras.packageNames)
  return {
    nodeModules: extrasDir,
    sharedNodeModules,
    packageRoots: [...packageRoots, extrasDir, sharedNodeModules, ...declaredPackageRoots],
    extrasSignature: declaredExtras.signature
  }
}

/**
 * Symlink one runtime-owned package from the shared install into a session's private
 * (extras) `node_modules`, so CSS filesystem resolution and Markdown dependency
 * prebundling find the pinned singleton without forking it per session. Idempotent
 * and confined to the session's own node_modules.
 *
 * Replaces any NON-shared occupant: a directly-declared `tailwindcss` extra is dropped by
 * `isRuntimeOwnedDependency`, but an extra can still pull `tailwindcss` in as a peer/
 * transitive dep, leaving a real (possibly version-mismatched, or even v3) copy here.
 * `@tailwindcss/vite` resolves the workspace copy first, so that drifted copy must be
 * swapped for the runtime-owned one or the page can render unstyled. No-ops when the
 * shared install doesn't provide the package.
 */
async function ensureSharedPackageLink(nodeModules: string, sharedNodeModules: string, packageName: string) {
  const target = join(sharedNodeModules, packageName)
  try {
    await access(target)
  } catch {
    return
  }
  const linkPath = join(nodeModules, packageName)
  try {
    const stats = await lstat(linkPath)
    if (stats.isSymbolicLink()) {
      const currentTarget = resolve(dirname(linkPath), await readlink(linkPath))
      if (currentTarget === resolve(target)) return
      await rm(linkPath)
    } else {
      // A per-session or transitively-installed copy — replace it with the runtime-owned
      // package so `@import "tailwindcss";` can't resolve a drifted/incompatible version.
      // (Guarded: linkPath is always inside the session's own extras node_modules.)
      await rm(linkPath, { recursive: true, force: true })
    }
  } catch {
    // Nothing at the link path yet; create it below.
  }
  // Ensure the scope dir exists for a scoped package (e.g. `@avibe/show-ui` → `@avibe/`).
  await mkdir(dirname(linkPath), { recursive: true })
  await symlink(target, linkPath, "junction")
}

/**
 * Point the session-owned `linkPath` (`workspace/node_modules`) at the shared install,
 * replacing any stale symlink target or a session-private extras dir from a prior warm.
 *
 * Only ever called for the session's OWN `workspace/node_modules` — never a parent or
 * shared dir — so removing a real directory here is safe (it can only be this session's
 * earlier extras install). It refuses to delete anything else as a guardrail.
 */
async function ensureSharedSymlink(linkPath: string, sharedNodeModules: string) {
  try {
    const stats = await lstat(linkPath)
    if (stats.isSymbolicLink()) {
      const currentTarget = resolve(dirname(linkPath), await readlink(linkPath))
      if (currentTarget === sharedNodeModules) return
      await rm(linkPath)
    } else {
      // A previous extras warm left this session's real node_modules here; clear it
      // before linking. (Guarded: `linkPath` is always the session-owned dir.)
      await rm(linkPath, { recursive: true, force: true })
    }
  } catch {
    // Nothing to replace; create the link below.
  }
  await symlink(sharedNodeModules, linkPath, "junction")
}

/**
 * A Vite resolve FALLBACK that serves a session's non-provided bare imports from the
 * shared, pinned install when the session's own `node_modules` can't resolve them.
 *
 * Used only for declared-extras sessions, whose `workspace/node_modules` holds ONLY the
 * declared extras (so a bare import of any other shared dep would otherwise fail). This
 * replaces the old parent symlink at `workspaceRoot/node_modules`, which could clobber a
 * host app's real `node_modules`.
 *
 * It deliberately serves `@avibe/show-sdk` (+ subpaths): the SDK ships its values from
 * the shared install but is NOT part of the vendor bundle/import map (it's filtered out
 * of the per-session extras install as runtime-owned), so without this fallback a page
 * importing an SDK value in an extras session would have no resolver. The skip-set is
 * aligned with what is ACTUALLY externalized — the React family + the EXACT members of
 * the vendor manifest's provided set (`isProvidedVendorSpecifier`, the same source of
 * truth `createVendorExternalizePlugins` uses). A `@avibe/show-ui` subpath NOT in the
 * manifest (e.g. a custom UI package whose wildcard `exports` couldn't be enumerated)
 * is therefore neither externalized here nor skipped — it falls through to the shared
 * resolver below, matching the shared-only session (where the symlink would resolve it).
 * Local/virtual ids are left to Vite.
 *
 * Resolution goes through an `import.meta.resolve` resolver anchored at the shared
 * install (not CJS `createRequire`, which throws `ERR_PACKAGE_PATH_NOT_EXPORTED` on the
 * `import`-only `@avibe/show-sdk/*` subpaths).
 */
function sharedResolveFallbackPlugin(
  sharedNodeModules: string,
  providedSpecifiers: string[]
): Plugin {
  return {
    name: "avibe-show-shared-resolve-fallback",
    enforce: "post",
    apply: "serve",
    async resolveId(source, importer, options) {
      if (!isBareImport(source) || isExternalizedImport(source, providedSpecifiers)) {
        return null
      }
      // Only act as a fallback: defer to the session's own resolution first.
      const own = await this.resolve(source, importer, { ...options, skipSelf: true })
      if (own) return null
      try {
        return (await sharedInstallResolver(sharedNodeModules)).resolveToPath(source)
      } catch {
        return null
      }
    }
  }
}

/**
 * Whether the shared-install fallback must leave a bare specifier alone because it is
 * already externalized for the import map (resolved there, never forked here). This is
 * the EXACT externalized set, so the fallback's skip-list and the externalizer stay in
 * lockstep:
 *  - the React family (singletons that must collapse to the one shared copy), and
 *  - the exact members of the vendor manifest's provided specifiers
 *    (`isProvidedVendorSpecifier` — the same source of truth the externalize plugins
 *    use).
 *
 * Everything else falls through to `this.resolve` → the shared resolver, INCLUDING a
 * `@avibe/show-ui` subpath that is NOT in the manifest (e.g. a custom UI package whose
 * wildcard `exports` couldn't be enumerated): the externalizer leaves such a subpath
 * bare-unresolved, so the fallback must serve it from the shared install — exactly as
 * the symlink would in a shared-only session. `@avibe/show-sdk` (runtime-owned but NOT
 * in the bundle/import map) likewise falls through, so the fallback is its resolver.
 * Specifiers actually in the vendor import map (e.g. `motion/react`, `lucide-react`)
 * are short-circuited by the `enforce: "pre"` externalize plugin before this `post`
 * fallback runs; a non-provided bare dep like `motion` is still served from the shared
 * install, unchanged.
 */
function isExternalizedImport(specifier: string, providedSpecifiers: string[]): boolean {
  return isReactFamilyImport(specifier) || isProvidedVendorSpecifier(specifier, providedSpecifiers)
}

/** The React singletons that must always collapse to the one shared, externalized copy. */
function isReactFamilyImport(specifier: string): boolean {
  return specifier === "react" ||
    specifier === "react-dom" ||
    specifier === "react-dom/client" ||
    specifier.startsWith("react/")
}

async function resolveAllowedPackageRoots(nodeModules: string, packageNames: string[]) {
  const roots = new Set<string>()
  for (const packageName of packageNames) {
    const packageRoot = packageName.split("/").reduce((current, part) => join(current, part), nodeModules)
    try {
      roots.add(resolve(packageRoot))
      roots.add(await realpath(packageRoot))
    } catch {
      // Optional package aliases may not exist in every runtime install.
    }
  }
  return [...roots]
}

async function resolveSymlinkedPackageRoots(nodeModules: string): Promise<string[]> {
  const logicalModulesRoot = resolve(nodeModules)
  const roots = new Set<string>()
  for (const packageName of await installedPackageNames(nodeModules)) {
    const logicalPackageRoot = packageName.split("/").reduce(
      (current, part) => join(current, part),
      nodeModules
    )
    try {
      const canonicalPackageRoot = await realpath(logicalPackageRoot)
      if (relativeWithin([logicalModulesRoot], canonicalPackageRoot) === undefined) {
        roots.add(resolve(logicalPackageRoot))
        roots.add(canonicalPackageRoot)
      }
    } catch {
      // A concurrently removed optional package is simply unavailable to Vite.
    }
  }
  return [...roots]
}

async function installedPackageNames(nodeModules: string): Promise<string[]> {
  const names: string[] = []
  for (const entry of await readdir(nodeModules, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue
    if (!entry.name.startsWith("@")) {
      if (entry.isDirectory() || entry.isSymbolicLink()) names.push(entry.name)
      continue
    }
    try {
      for (const scoped of await readdir(join(nodeModules, entry.name), { withFileTypes: true })) {
        if (scoped.isDirectory() || scoped.isSymbolicLink()) {
          names.push(`${entry.name}/${scoped.name}`)
        }
      }
    } catch {
      // A concurrently removed scope contributes no packages.
    }
  }
  return names
}

const execFileAsync = promisify(execFile)
const SESSION_EXTRAS_LOCKFILE = ".show-extras.json"

type DeclaredExtras = {
  /** Declared extra packages as `name@range`, sorted for a stable signature. */
  entries: string[]
  /** Package names whose installed roots are authorized build inputs. */
  packageNames: string[]
  /** Stable digest of the declared extras (`"none"` when nothing is declared). */
  signature: string
}

/**
 * Read the OPTIONAL per-session `package.json` and return its declared extra deps.
 *
 * Only `dependencies` are honored (the install surface). The runtime-owned deps (the
 * React family + the whole `@avibe/show-ui` / `@avibe/show-sdk` packages) are never
 * installed per session — any a session lists is dropped here; they're served by the
 * shared bundle / shared install regardless and must not fork React. Sessions that
 * ship no `package.json` (or an empty `dependencies`) report no extras and keep the
 * shared-install fast path untouched.
 *
 * This uses a build-independent ownership predicate (not the import-map externalize
 * set) so the declared-extras signature is stable on the hot reuse path, which has no
 * built bundle to read the manifest from.
 */
async function readDeclaredExtras(workspace: string, uiPackageName: string): Promise<DeclaredExtras> {
  let manifest: { dependencies?: Record<string, string> }
  try {
    manifest = JSON.parse(await readFile(join(workspace, "package.json"), "utf8"))
  } catch {
    return { entries: [], packageNames: [], signature: "none" }
  }
  const dependencies = manifest.dependencies
  if (!dependencies || typeof dependencies !== "object") {
    return { entries: [], packageNames: [], signature: "none" }
  }
  const extras = Object.entries(dependencies)
    .filter(([name]) => !isRuntimeOwnedDependency(name, uiPackageName))
    .sort(([left], [right]) => left.localeCompare(right))
  const entries = extras
    .map(([name, range]) => `${name}@${anchorLocalRange(range, workspace)}`)
  return {
    entries,
    packageNames: extras.map(([name]) => name),
    signature: entries.length ? createHash("sha256").update(entries.join("\n")).digest("hex").slice(0, 16) : "none"
  }
}

/**
 * Rewrite a relative `file:`/`link:` dependency range so it is anchored at the session
 * `workspace`, not the throwaway staging dir the extras are installed from.
 *
 * The per-session extras install runs npm with cwd/`--prefix` = a staging dir (so the
 * workspace `package.json`'s provided/dev deps are never pulled in). A relative local
 * spec like `file:../local` (or `link:`) would therefore resolve against the staging dir,
 * not the workspace that declared it — pointing at the wrong directory (or nowhere). We
 * make it absolute up front. Absolute local specs and every registry/git/url range are
 * left untouched, and the absolute path is folded into the extras signature so a moved
 * target re-installs.
 */
function anchorLocalRange(range: string, workspace: string): string {
  const match = /^(file|link):(.*)$/.exec(range)
  if (!match) return range
  const [, scheme, target] = match
  if (isAbsolute(target)) return range
  return `${scheme}:${resolve(workspace, target)}`
}

/**
 * Whether a declared dependency NAME is owned by the runtime and must never be
 * installed per session. Prefix-matches the whole `@avibe/show-ui` / `@avibe/show-sdk`
 * packages (every subpath shares the shared install) plus the React family, `motion`,
 * and `lucide-react`. `tailwindcss` is owned too: its CSS engine version must match the
 * runtime's `@tailwindcss/vite`/oxide, so it is linked in from the shared install
 * (see ensureSharedPackageLink) rather than forked per session. Distinct from the
 * import-map externalize set (exact-match): ownership is broader than what the bundle
 * enumerates.
 */
function isRuntimeOwnedDependency(name: string, uiPackageName: string): boolean {
  return name === "react" ||
    name === "react-dom" ||
    name.startsWith("react/") ||
    name.startsWith("react-dom/") ||
    name === "motion" ||
    name.startsWith("motion/") ||
    name === "lucide-react" ||
    name === "tailwindcss" ||
    name === uiPackageName ||
    name.startsWith(`${uiPackageName}/`) ||
    name === "@avibe/show-sdk" ||
    name.startsWith("@avibe/show-sdk/")
}

/**
 * Install the declared extras into `workspace/node_modules` (a real, session-private
 * dir) and return that dir. Idempotent: a sidecar lockfile records the signature the
 * dir was installed for, so the install only re-runs when the declared extras change.
 *
 * Installs EXACTLY the declared extras (+ their transitive, non-provided deps). npm
 * resolves into a temp staging dir whose manifest has no dependencies, so the
 * workspace `package.json` is never read during install — even when each extra is
 * named explicitly, an in-place `npm install <extra>` would still ALSO pull the
 * workspace manifest's (provided/dev) deps. The staged `node_modules` then replaces
 * the session one, so the provided vendor set is never installed per session and the
 * workspace `package.json` (the source of truth for declared extras) is untouched.
 */
async function ensureSessionExtrasInstall(workspace: string, declaredExtras: DeclaredExtras): Promise<string> {
  const extrasDir = join(workspace, "node_modules")
  const lockfile = join(workspace, SESSION_EXTRAS_LOCKFILE)
  const installed = await readInstalledExtrasSignature(lockfile)
  // The lock signature alone is not enough: if extras were added → removed (which
  // reverts node_modules to the shared symlink) → re-added the same, the signature
  // matches but node_modules is the symlink, so the extras aren't actually present.
  // Only trust the lock when node_modules is a real (non-symlink) extras dir.
  if (installed === declaredExtras.signature && await isRealDirectory(extrasDir)) {
    return extrasDir
  }
  const staged = await installExtrasToStagingDir(workspace, declaredExtras)
  try {
    // Swap the staged extras install in for the session node_modules (replacing the
    // shared symlink or a stale extras dir from a prior signature).
    await rm(extrasDir, { recursive: true, force: true })
    await rename(staged, extrasDir)
  } finally {
    await rm(dirname(staged), { recursive: true, force: true })
  }
  await writeFile(lockfile, `${JSON.stringify({ signature: declaredExtras.signature, entries: declaredExtras.entries }, null, 2)}\n`, "utf8")
  return extrasDir
}

/**
 * Run `npm install <extra@range> ... --ignore-scripts` in a throwaway staging dir
 * whose manifest has no dependencies, and return the resulting `node_modules` path.
 * Isolating the install keeps npm from also resolving the session `package.json` deps
 * (which include the provided vendor set); `--ignore-scripts` keeps agent/user-authored
 * declared or transitive lifecycle scripts from running on the runtime host. The caller
 * moves the result into the session.
 *
 * Staged next to `workspace` (not in the OS temp dir) so the follow-up `rename` into
 * the session stays on the same filesystem (avoids cross-device `EXDEV`).
 */
async function installExtrasToStagingDir(workspace: string, declaredExtras: DeclaredExtras): Promise<string> {
  const stagingDir = await mkdtemp(join(dirname(workspace), ".avibe-show-extras-"))
  await writeFile(
    join(stagingDir, "package.json"),
    `${JSON.stringify({ name: "avibe-show-session-extras", private: true }, null, 2)}\n`,
    "utf8"
  )
  const npm = await npmInvocation()
  await execFileAsync(npm.executable, [
    ...npm.args,
    "install",
    ...declaredExtras.entries,
    "--no-save",
    "--no-package-lock",
    "--no-audit",
    "--no-fund",
    // Session `package.json` deps are agent/user-authored, so a declared or transitive
    // package's lifecycle scripts (postinstall/prepare/...) would run arbitrary code on
    // the runtime host during warm. Never execute them for per-session extras.
    "--ignore-scripts",
    "--prefix",
    stagingDir
  ], { cwd: stagingDir, env: process.env })
  return join(stagingDir, "node_modules")
}

/** Whether `path` is a real directory on disk (a symlink, file, or missing entry is not). */
async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path)
    return stats.isDirectory()
  } catch {
    return false
  }
}

async function readInstalledExtrasSignature(lockfile: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(lockfile, "utf8")) as { signature?: string }
    return typeof parsed.signature === "string" ? parsed.signature : undefined
  } catch {
    return undefined
  }
}

async function npmInvocation(): Promise<{ executable: string; args: string[] }> {
  if (process.platform !== "win32") {
    return { executable: "npm", args: [] }
  }

  // Node 22 rejects direct execFile() launches of .cmd shims on Windows. Invoke
  // npm's JavaScript entry with the current Node executable instead, keeping every
  // package specifier as a distinct argv value (no shell interpolation).
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
  ].filter((candidate): candidate is string => Boolean(candidate))
  for (const candidate of candidates) {
    try {
      await access(candidate)
      return { executable: process.execPath, args: [candidate] }
    } catch {
      // Try the next standard npm CLI location.
    }
  }
  throw new Error("npm CLI could not be located for the session extras install")
}

type SourceDependencies = {
  entryRequests: string[]
  extraBareImports: string[]
  /** Per-session extras declared in the workspace `package.json` (`name@range`, sorted). */
  declaredExtras: DeclaredExtras
  signature: string
}

const SOURCE_DEPENDENCY_EXTENSIONS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".mts"])
const HTML_MODULE_SCRIPT_RE = /<script\b(?=[^>]*\btype\s*=\s*["']module["'])(?=[^>]*\bsrc\s*=\s*["']([^"']+)["'])[^>]*>/gi

async function sourceDependenciesForWorkspace(workspace: string, uiPackageName: string): Promise<SourceDependencies> {
  const extraBareImports = new Set<string>()
  const entries = await workspaceEntryFiles(workspace)
  for (const sourceFile of await reachableSourceFiles(entries.map((entry) => entry.file), workspace)) {
    const source = await readFile(sourceFile, "utf8")
    for (const { specifier } of importSpecifiers(source)) {
      if (isRuntimeManagedImport(specifier, uiPackageName)) {
        continue
      }
      if (isBareImport(specifier)) {
        extraBareImports.add(specifier)
      }
    }
  }
  const sorted = [...extraBareImports].sort()
  const declaredExtras = await readDeclaredExtras(workspace, uiPackageName)
  // The signature keys both warm-change detection and the Vite optimize cache, so
  // it must move when EITHER the scanned bare imports OR the declared extras change
  // (a `package.json` version bump alone must still re-install + re-optimize).
  const signatureSource = `${sorted.join("\n")}\0${declaredExtras.signature}`
  return {
    entryRequests: entries.map((entry) => entry.request),
    extraBareImports: sorted,
    declaredExtras,
    signature: sorted.length || declaredExtras.entries.length
      ? createHash("sha256").update(signatureSource).digest("hex").slice(0, 16)
      : "shared"
  }
}

async function sourceDependencySignature(workspace: string, uiPackageName: string) {
  return (await sourceDependenciesForWorkspace(workspace, uiPackageName)).signature
}

async function workspaceEntryFiles(workspace: string): Promise<Array<{ file: string; request: string }>> {
  const entries = new Map<string, { file: string; request: string }>()
  try {
    const html = stripHtmlComments(await readFile(join(workspace, "index.html"), "utf8"))
    for (const match of html.matchAll(HTML_MODULE_SCRIPT_RE)) {
      const sourcePath = workspaceLocalImportPath(workspace, workspace, match[1])
      if (sourcePath) {
        entries.set(sourcePath, { file: sourcePath, request: normalizeViteRequestPath(match[1]) })
      }
    }
  } catch {
    // Fall back to the runtime-owned client shell when index.html is absent.
  }
  if (!entries.size) {
    const fallback = join(workspace, "src", "main.tsx")
    entries.set(fallback, { file: fallback, request: "/src/main.tsx" })
  }
  return [...entries.values()]
}

async function reachableSourceFiles(entries: string[], workspace: string): Promise<string[]> {
  const seen = new Set<string>()
  const queue = [...entries]
  for (let index = 0; index < queue.length; index += 1) {
    const file = await resolveSourceFile(queue[index])
    if (!file || seen.has(file)) {
      continue
    }
    seen.add(file)
    let source = ""
    try {
      source = await readFile(file, "utf8")
    } catch {
      continue
    }
    for (const { specifier } of importSpecifiers(source)) {
      const localPath = workspaceLocalImportPath(workspace, dirname(file), specifier)
      if (localPath) {
        queue.push(localPath)
      }
    }
    for (const localPath of await globSourceFiles(workspace, dirname(file), importGlobSpecifiers(source))) {
      queue.push(localPath)
    }
  }
  return [...seen]
}

async function resolveSourceFile(path: string): Promise<string | undefined> {
  if (SOURCE_DEPENDENCY_EXTENSIONS.has(extname(path)) && await isFile(path)) {
    return path
  }
  for (const extension of SOURCE_DEPENDENCY_EXTENSIONS) {
    const candidate = `${path}${extension}`
    if (await isFile(candidate)) {
      return candidate
    }
  }
  for (const extension of SOURCE_DEPENDENCY_EXTENSIONS) {
    const candidate = join(path, `index${extension}`)
    if (await isFile(candidate)) {
      return candidate
    }
  }
  return undefined
}

async function isFile(path: string) {
  try {
    return (await lstat(path)).isFile()
  } catch {
    return false
  }
}

function importSpecifiers(source: string) {
  const specifiers: Array<{ specifier: string }> = []
  const tokens = javascriptTokens(source)
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.value === "import") {
      const nextToken = tokens[index + 1]
      if (nextToken?.value === "(") {
        const specifierToken = tokens[index + 2]
        if (specifierToken?.kind === "string") {
          specifiers.push({ specifier: specifierToken.value })
        }
        continue
      }
      if (nextToken?.kind === "string") {
        specifiers.push({ specifier: nextToken.value })
        continue
      }
      const fromIndex = findNextKeyword(tokens, index + 1, "from")
      const specifierToken = fromIndex === undefined ? undefined : tokens[fromIndex + 1]
      if (specifierToken?.kind === "string" && !isTypeOnlyImportClause(tokens.slice(index + 1, fromIndex))) {
        specifiers.push({ specifier: specifierToken.value })
      }
      continue
    }
    if (token.value === "export") {
      const fromIndex = findNextKeyword(tokens, index + 1, "from")
      const specifierToken = fromIndex === undefined ? undefined : tokens[fromIndex + 1]
      if (specifierToken?.kind === "string" && !isTypeOnlyImportClause(tokens.slice(index + 1, fromIndex))) {
        specifiers.push({ specifier: specifierToken.value })
      }
      continue
    }
    if (token.value === "require" && tokens[index + 1]?.value === "(") {
      const specifierToken = tokens[index + 2]
      if (specifierToken?.kind === "string") {
        specifiers.push({ specifier: specifierToken.value })
      }
    }
  }
  return specifiers
}

function importGlobSpecifiers(source: string) {
  const specifiers: string[] = []
  const tokens = javascriptTokens(source)
  for (let index = 0; index < tokens.length; index += 1) {
    if (
      tokens[index].value === "import" &&
      tokens[index + 1]?.value === "." &&
      tokens[index + 2]?.value === "meta" &&
      tokens[index + 3]?.value === "." &&
      tokens[index + 4]?.value === "glob"
    ) {
      let cursor = index + 5
      if (tokens[cursor]?.value === "<") {
        let depth = 0
        do {
          const value = tokens[cursor]?.value
          if (value === "<") depth += 1
          // The tokenizer emits the arrow in `() => JSX.Element` as `=` then
          // `>`. That `>` is part of the function type, not the generic close.
          if (value === ">" && tokens[cursor - 1]?.value !== "=") depth -= 1
          cursor += 1
        } while (cursor < tokens.length && depth > 0)
      }
      if (tokens[cursor]?.value === "(" && tokens[cursor + 1]?.kind === "string") {
        specifiers.push(tokens[cursor + 1].value)
      }
    }
  }
  return specifiers
}

type JavaScriptToken = {
  kind: "identifier" | "string" | "punctuation"
  value: string
}

function javascriptTokens(source: string) {
  const tokens: JavaScriptToken[] = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]

    if (/\s/.test(char)) {
      index += 1
      continue
    }

    if (char === "/" && next === "/") {
      index += 2
      while (index < source.length && source[index] !== "\n") {
        index += 1
      }
      continue
    }

    if (char === "/" && next === "*") {
      index += 2
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        index += 1
      }
      index = Math.min(index + 2, source.length)
      continue
    }

    if (char === "\"" || char === "'") {
      const result = readQuotedString(source, index, char)
      tokens.push({ kind: "string", value: result.value })
      index = result.nextIndex
      continue
    }

    if (char === "`") {
      index = skipTemplateLiteral(source, index)
      continue
    }

    if (isIdentifierStart(char)) {
      const start = index
      index += 1
      while (index < source.length && isIdentifierPart(source[index])) {
        index += 1
      }
      tokens.push({ kind: "identifier", value: source.slice(start, index) })
      continue
    }

    tokens.push({ kind: "punctuation", value: char })
    index += 1
  }
  return tokens
}

function readQuotedString(source: string, start: number, quote: "\"" | "'") {
  let value = ""
  let index = start + 1
  let escaped = false
  while (index < source.length) {
    const char = source[index]
    if (escaped) {
      value += char
      escaped = false
    } else if (char === "\\") {
      escaped = true
    } else if (char === quote) {
      return { value, nextIndex: index + 1 }
    } else {
      value += char
    }
    index += 1
  }
  return { value, nextIndex: index }
}

function skipTemplateLiteral(source: string, start: number) {
  let index = start + 1
  let escaped = false
  while (index < source.length) {
    const char = source[index]
    if (escaped) {
      escaped = false
    } else if (char === "\\") {
      escaped = true
    } else if (char === "`") {
      return index + 1
    }
    index += 1
  }
  return index
}

function findNextKeyword(tokens: JavaScriptToken[], start: number, keyword: string) {
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index].value === keyword) {
      return index
    }
    if (tokens[index].value === ";" || tokens[index].value === "\n") {
      return undefined
    }
  }
  return undefined
}

function isTypeOnlyImportClause(tokens: JavaScriptToken[]) {
  const meaningful = tokens.filter((token) => token.value !== "\n")
  if (!meaningful.length) {
    return false
  }
  if (meaningful[0].value === "type") {
    return true
  }
  if (meaningful[0].value !== "{" || meaningful[meaningful.length - 1].value !== "}") {
    return false
  }
  const body = meaningful.slice(1, -1)
  if (!body.length) {
    return false
  }
  let segment: JavaScriptToken[] = []
  for (const token of [...body, { kind: "punctuation" as const, value: "," }]) {
    if (token.value !== ",") {
      segment.push(token)
      continue
    }
    if (segment.length && (segment.length < 2 || segment[0].value !== "type")) {
      return false
    }
    segment = []
  }
  return true
}

function workspaceLocalImportPath(workspace: string, importerDir: string, specifier: string) {
  if (!isExecutableSourceSpecifier(specifier)) {
    return undefined
  }
  const path = stripViteImportSuffix(specifier)
  if (path.startsWith("./") || path.startsWith("../")) {
    return resolve(importerDir, path)
  }
  if (path.startsWith("/src/")) {
    return resolve(workspace, path.slice(1))
  }
  return undefined
}

async function globSourceFiles(workspace: string, importerDir: string, specifiers: string[]) {
  const files = new Set<string>()
  for (const specifier of specifiers) {
    const basePath = workspaceLocalImportPath(workspace, importerDir, specifier)
    if (!basePath) {
      continue
    }
    const pattern = normalizePath(relative(workspace, basePath))
    for (const file of await sourceFilesUnder(workspace)) {
      const relativeFile = normalizePath(relative(workspace, file))
      if (globMatches(pattern, relativeFile)) {
        files.add(file)
      }
    }
  }
  return [...files]
}

async function sourceFilesUnder(root: string) {
  const files: string[] = []
  async function visit(directory: string) {
    let entries = []
    try {
      entries = await readdir(directory, { encoding: "utf8", withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") {
        continue
      }
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        await visit(path)
      } else if (entry.isFile() && SOURCE_DEPENDENCY_EXTENSIONS.has(extname(path))) {
        files.push(path)
      }
    }
  }
  await visit(root)
  return files
}

function globMatches(pattern: string, value: string) {
  let expression = ""
  for (let index = 0; index < pattern.length;) {
    if (pattern.startsWith("**/", index)) {
      expression += "(?:.*/)?"
      index += 3
    } else if (pattern.startsWith("**", index)) {
      expression += ".*"
      index += 2
    } else if (pattern[index] === "*") {
      expression += "[^/]*"
      index += 1
    } else {
      expression += escapeRegExp(pattern[index])
      index += 1
    }
  }
  const regex = new RegExp(`^${expression}$`)
  return regex.test(value)
}

function stripHtmlComments(source: string) {
  return source.replace(/<!--[\s\S]*?-->/g, "")
}

function stripViteImportSuffix(specifier: string) {
  const queryIndex = specifier.search(/[?#]/)
  return queryIndex === -1 ? specifier : specifier.slice(0, queryIndex)
}

function isExecutableSourceSpecifier(specifier: string) {
  const suffix = specifier.match(/[?#](.*)$/)?.[1]
  if (!suffix) {
    return true
  }
  const params = new URLSearchParams(suffix.replace(/^#/, ""))
  return params.has("worker") || params.has("sharedworker")
}

function normalizeViteRequestPath(path: string) {
  const normalized = stripViteImportSuffix(path)
  return normalized.startsWith("/") ? normalized : `/${normalized}`
}

function normalizePath(path: string) {
  return path.split(sep).join("/")
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isIdentifierStart(char: string) {
  return /[A-Za-z_$]/.test(char)
}

function isIdentifierPart(char: string) {
  return /[A-Za-z0-9_$]/.test(char)
}

function isRuntimeManagedImport(specifier: string, uiPackageName: string) {
  return specifier === "react" ||
    specifier === "react-dom/client" ||
    specifier.startsWith("react/") ||
    specifier === uiPackageName ||
    specifier.startsWith(`${uiPackageName}/`) ||
    specifier === "@avibe/show-sdk" ||
    specifier.startsWith("@avibe/show-sdk/") ||
    specifier.startsWith("@/") ||
    specifier.startsWith("./") ||
    specifier.startsWith("../") ||
    specifier.startsWith("/") ||
    specifier.startsWith("virtual:") ||
    specifier.startsWith("\0")
}

function isBareImport(specifier: string) {
  return !specifier.startsWith("./") &&
    !specifier.startsWith("../") &&
    !specifier.startsWith("/") &&
    !specifier.startsWith("virtual:") &&
    !specifier.startsWith("\0")
}

function isSsrJavascriptSpecifier(specifier: string): boolean {
  const clean = specifier.replace(/[?#].*$/, "")
  return isBareImport(specifier) &&
    !NODE_BUILTIN_SPECIFIERS.has(clean) &&
    !/\.(?:css|less|sass|scss|styl|stylus|svg|png|jpe?g|gif|webp|avif)$/i.test(clean)
}

/**
 * Filter `optimizeDeps.include` to specifiers Vite's dep optimizer can actually resolve
 * from the session's own `node_modules`.
 *
 * A specifier that does not resolve from the session's own install is dropped: the
 * optimizer (rooted at the session) cannot pre-bundle it. This also matters for
 * Runtime-owned SSR imports when a test or embedder supplies a deliberately minimal
 * dependency root; Vite can still load those modules from their physical source, but
 * should not advertise them as optimizer entries for that session.
 */
async function optimizableBareImports(
  specifiers: string[],
  nodeModules: string,
  _sharedNodeModules: string,
  boundary?: WorkspaceFileBoundary
): Promise<string[]> {
  // Anchor a resolver at the session workspace (the parent of its node_modules).
  const sessionRequire = createRequire(join(dirname(nodeModules), "__avibe-show-session-resolver.js"))
  const included: string[] = []
  for (const specifier of specifiers) {
    let target: string
    try {
      target = sessionRequire.resolve(specifier)
    } catch {
      continue
    }
    if (boundary && await isDeniedSsrModuleTarget(target, boundary)) {
      throw new Error(SSR_OPTIMIZER_BOUNDARY_ERROR)
    }
    included.push(specifier)
  }
  return included
}

// Keyed by workspace source signature, vendor content, and the Markdown acquisition
// contract. The last term prevents an artifact produced before provenance validation
// existed from being reused merely because its package inputs are otherwise unchanged.
async function viteCacheDir(dependencyRoot: string, cacheRoot: string | undefined, dependencySignature = "shared", vendorHash = "") {
  const root = resolve(cacheRoot ?? join(dirname(dependencyRoot), ".vite-cache"))
  const digest = createHash("sha256")
    .update(`${dependencyRoot}\0${dependencySignature}\0${vendorHash}\0${SSR_MARKDOWN_ACQUISITION_CONTRACT_VERSION}`)
    .digest("hex")
    .slice(0, 16)
  const cacheDir = join(root, digest)
  await mkdir(cacheDir, { recursive: true })
  // Single liveness chokepoint for the Vite optimize cache (#31): every resolution of a session's
  // cache dir passes through here, so touching on resolve makes "any use ⟹ recently touched" a
  // structural guarantee, mirroring ensureVendorBundle for the vendor pool.
  await touchDir(cacheDir)
  return cacheDir
}

/** Best-effort mtime bump marking a cache dir as live for the age-based GC (#31). Never throws. */
async function touchDir(path: string | undefined): Promise<void> {
  if (!path) return
  const now = new Date()
  await utimes(path, now, now).catch(() => {})
}

async function withViteCacheWarmLock<T>(cacheDir: string, callback: () => Promise<T>): Promise<T> {
  const previous = viteCacheWarmLocks.get(cacheDir) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.catch(() => undefined).then(() => current)
  viteCacheWarmLocks.set(cacheDir, tail)
  await previous.catch(() => undefined)
  try {
    return await callback()
  } finally {
    release()
    if (viteCacheWarmLocks.get(cacheDir) === tail) {
      viteCacheWarmLocks.delete(cacheDir)
    }
  }
}

/** Resolve the dependency root whose `node_modules` is the shared, pinned install. */
async function resolveDependencyRoot(dependencyRoot?: string, uiPackageName = "@avibe/show-ui"): Promise<string> {
  if (!dependencyRoot) {
    return await findNearestDependencyRoot(uiPackageName)
  }
  const root = resolve(dependencyRoot)
  const missing = await missingDependencyRootPackages(root, uiPackageName)
  if (missing.length) {
    throw new Error(`Invalid Show Runtime dependency root ${root}: missing ${missing.join(", ")}`)
  }
  return root
}

async function findNearestDependencyRoot(uiPackageName = "@avibe/show-ui") {
  let current = dirname(fileURLToPath(import.meta.url))
  const skipped: string[] = []
  while (current !== dirname(current)) {
    const candidate = join(current, "node_modules")
    try {
      await access(candidate)
      const missing = await missingDependencyRootPackages(current, uiPackageName)
      if (missing.length === 0) {
        return current
      }
      skipped.push(`${candidate} (missing ${missing.join(", ")})`)
    } catch {
      // No node_modules at this level.
    }
    current = dirname(current)
  }
  const detail = skipped.length ? `; skipped incomplete candidates: ${skipped.join("; ")}` : ""
  throw new Error(`Unable to locate shared node_modules for Show Runtime${detail}`)
}

async function missingDependencyRootPackages(dependencyRoot: string, uiPackageName: string): Promise<string[]> {
  const required = ["react", "react-dom", "motion", uiPackageName, "@avibe/show-sdk"]
  const missing: string[] = []
  for (const packageName of required) {
    const packageJson = join(packageRoot(dependencyRoot, packageName), "package.json")
    try {
      await access(packageJson)
    } catch {
      missing.push(packageName)
    }
  }
  return missing
}

function packageRoot(dependencyRoot: string, packageName: string) {
  return packageName.split("/").reduce((current, part) => join(current, part), join(dependencyRoot, "node_modules"))
}

export function toStatus(session: ShowSession): ShowSessionStatus {
  return {
    sessionId: session.id,
    state: session.state,
    workspace: session.workspace,
    updatedAt: session.updatedAt.toISOString(),
    lastAccessedAt: session.lastAccessedAt?.toISOString(),
    eventCount: session.events.length,
    messageCount: session.messages.length
  }
}

function logTiming(event: string, sessionId: string, started: number, extra: Record<string, unknown> = {}) {
  const durationMs = Math.round(performance.now() - started)
  if (durationMs < SLOW_TIMING_MS) return
  console.error(JSON.stringify({
    level: "info",
    source: "show-runtime",
    event,
    sessionId,
    durationMs,
    ...extra
  }))
}
