import { EventEmitter } from "node:events"
import { fork, spawn, type ChildProcess, type ForkOptions } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { access, chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { get as httpGet } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { ViteDevServer } from "vite"
import { createNodeImportMeta } from "vite/module-runner"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  createMarkdownRenderer,
  createModuleGraphSsrWorker,
  DEFAULT_MARKDOWN_LOAD_TIMEOUT_MS,
  MarkdownRenderError,
  SsrWorkerUnavailableError,
  type MarkdownRenderPhaseTiming,
  type MarkdownRenderRequest,
  type SsrMarkdownWorker
} from "./markdown-renderer.js"
import { convertSsrRenderedHtmlToMarkdown } from "./ssr-markdown-conversion.js"
import {
  assertSsrMarkdownIpcValue,
  serializeSsrMarkdownError,
  SsrMarkdownIpcBudget,
  SsrMarkdownIpcLimitError,
  SSR_MARKDOWN_IPC_CONTROL_MAX_BYTES,
  SSR_MARKDOWN_IPC_ERROR_MAX_BYTES,
  SSR_MARKDOWN_IPC_MODULE_MAX_BYTES
} from "./ssr-markdown-protocol.js"
import {
  startShowRuntimeServer,
  type ShowRuntimeServerDependencies
} from "./server.js"
import { SSR_MARKDOWN_ENVIRONMENT } from "./ssr-markdown-entry-plugin.js"
import { registerSsrModuleValidationInvalidator } from "./ssr-module-validation-cache.js"
import { SsrSandboxEvaluator } from "./ssr-markdown-sandbox.js"
import type { ShowRuntimeOptions } from "./types.js"
import type { WorkspaceFingerprinter } from "./workspace-fingerprint.js"

const transportKey = randomBytes(32).toString("hex")
const transport = { "x-avibe-show-transport": transportKey }
function fetch(url: string, options?: RequestInit) {
  const headers = new Headers(options?.headers)
  headers.set("x-avibe-show-transport", transportKey)
  return globalThis.fetch(url, { ...options, headers, redirect: "manual" })
}

const sourceDirectory = dirname(fileURLToPath(import.meta.url))
const fixtureRoot = join(sourceDirectory, "__fixtures__", "ssr-markdown")
const dependencyRoot = resolve(sourceDirectory, "../../..")
const SCHEDULED_WORK_LOAD_TIMEOUT_MS = 30_000
const SCHEDULED_WORK_INTERVAL_DELAY_MS = 35_000
const cleanups: Array<() => Promise<void>> = []
const routerCapabilityError = {
  code: "router_not_ssr_capable",
  message: "This Show Page router does not support Markdown for subpages. Export an SSR-capable SsrRouterProvider from src/router.tsx."
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

async function startFixtureServer(
  fixtures: string[],
  options: Partial<ShowRuntimeOptions> = {},
  dependencies: ShowRuntimeServerDependencies = {}
) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), "avibe-show-ssr-endpoint-"))
  for (const fixture of fixtures) {
    await cp(join(fixtureRoot, fixture), join(workspaceRoot, fixture), { recursive: true })
  }
  const markdownWorker = dependencies.markdownWorker ?? createModuleGraphSsrWorker(
    dependencies.markdownRendererOptions?.childFactory,
    workspaceRoot
  )
  const server = await startShowRuntimeServer({
    workspaceRoot,
    dependencyRoot,
    cacheRoot: join(workspaceRoot, ".vite-cache"),
    idlePruneIntervalMs: 0,
    ...options
  }, { ...dependencies, markdownWorker, transportKey })
  cleanups.push(async () => {
    await server.close()
    await rm(workspaceRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100
    })
  })
  return { ...server, workspaceRoot, markdownWorker }
}

function markdownUrl(runtimeUrl: string, sessionId: string): string {
  return `${runtimeUrl}/sessions/${sessionId}/render-markdown`
}

async function observeRouterChanges(
  vite: ViteDevServer,
  routerPath: string,
  worker: SsrMarkdownWorker,
  sessionId: string
) {
  // Attach before the first Markdown request binds its own watcher listener.
  // Session readiness includes the workspace observer's initial snapshot.
  const modulePath = (await realpath(routerPath)).replaceAll("\\", "/")
  const listeners = vite.watcher.listeners("change")
  expect(listeners).toHaveLength(1)
  const [onViteChange] = listeners
  let pending: { resolve(): void; reject(error: unknown): void } | undefined
  let pendingWorker: typeof pending
  const invalidate = worker.invalidateSession.bind(worker)
  vi.spyOn(worker, "invalidateSession").mockImplementation((id) => {
    const completion = invalidate(id)
    if (id === sessionId && pendingWorker) {
      const change = pendingWorker
      pendingWorker = undefined
      void completion.then(change.resolve, change.reject)
    }
    return completion
  })
  const onChange = (file: string, ...args: unknown[]) => {
    // Preserve Vite's real handler and the observer's file-change event. Its returned
    // promise covers watchChange hooks, module invalidation, and HMR propagation,
    // including changes that correctly produce no hot.send payload.
    const completion: unknown = onViteChange.call(vite.watcher, file, ...args)
    if (!(completion instanceof Promise)) {
      throw new Error("Vite's file-change handler no longer exposes completion")
    }
    if (file.replaceAll("\\", "/") === modulePath && pending) {
      const change = pending
      pending = undefined
      void completion.then(change.resolve, change.reject)
    }
  }
  vite.watcher.off("change", onViteChange)
  vite.watcher.on("change", onChange)
  cleanups.push(async () => {
    vite.watcher.off("change", onChange)
    vite.watcher.on("change", onViteChange)
  })
  return () => {
    expect(pending).toBeUndefined()
    expect(pendingWorker).toBeUndefined()
    return {
      viteDone: new Promise<void>((resolve, reject) => { pending = { resolve, reject } }),
      workerDone: new Promise<void>((resolve, reject) => { pendingWorker = { resolve, reject } })
    }
  }
}

function intrinsicReport(markdown: string): Record<string, any> {
  const match = /IntrinsicReportBegin`(.+)`IntrinsicReportEnd/.exec(markdown)
  if (!match) throw new Error(`Intrinsic report was absent from Markdown: ${markdown}`)
  return JSON.parse(match[1]) as Record<string, any>
}

function legacyLocationReport(markdown: string): Record<string, any> {
  const match = /LegacyLocationReport:(\{.+\})/.exec(markdown)
  if (!match) throw new Error(`Legacy location report was absent from Markdown: ${markdown}`)
  return JSON.parse(match[1]) as Record<string, any>
}

function routerContractReport(markdown: string): Record<string, any> {
  const match = /RouterContractReport:(\{.+\})/.exec(markdown)
  if (!match) throw new Error(`Router contract report was absent from Markdown: ${markdown}`)
  return JSON.parse(match[1]) as Record<string, any>
}

async function prepareLegacyContractConsumer(
  runtime: Awaited<ReturnType<typeof startFixtureServer>>,
  newline: "LF" | "CRLF" | "custom",
  consumer: "RouteContractPage" | "MotionContractPage" | "location"
) {
  const src = join(runtime.workspaceRoot, "legacy-router-field", "src")
  const routerPath = join(src, "router.tsx")
  const original = (await readFile(routerPath, "utf8")).replaceAll("\r\n", "\n")
  const source = newline === "CRLF" ? original.replaceAll("\n", "\r\n")
    : newline === "custom" ? `${original}\n// Semantically unchanged legacy fallback\n` : original
  await writeFile(routerPath, source)
  await cp(join(fixtureRoot, "legacy-contract-consumers.tsx"), join(src, "contract-consumers.tsx"))
  const pageConsumer = consumer === "location" ? "RouteContractPage" : consumer
  for (const [page, relative] of [
    ["index.tsx", "../contract-consumers"],
    ["second.tsx", "../contract-consumers"],
    ["teams/[team].tsx", "../../contract-consumers"]
  ]) {
    await writeFile(
      join(src, "pages", page),
      `export { ${pageConsumer} as default } from "${relative}"\n`
    )
  }
  if (consumer === "location") {
    const page = await readFile(join(fixtureRoot, "legacy-location-facade/src/App.tsx"), "utf8")
    await writeFile(join(src, "pages/index.tsx"), `
if (typeof window !== "undefined") throw new Error("No location facade is allowed during module load")
${page}`)
  }
  return { routerPath, source }
}

function capturedError(operation: () => unknown) {
  try {
    operation()
    return { name: "none", code: 0 }
  } catch (error) {
    const candidate = error as { name?: unknown; code?: unknown }
    return {
      name: String(candidate.name ?? "Error"),
      code: typeof candidate.code === "number" ? candidate.code : 0
    }
  }
}

function hostEncodeInto(value: string, size: number) {
  const destination = new Uint8Array(size)
  return {
    result: new TextEncoder().encodeInto(value, destination),
    bytes: [...destination]
  }
}

function hostIntrinsicReport() {
  const decoder = new TextDecoder()
  const streamingDecoder = new TextDecoder()
  const streamingText = streamingDecoder.decode(new Uint8Array([0xe2, 0x82]), { stream: true }) +
    streamingDecoder.decode(new Uint8Array([0xac]))
  const params = new URLSearchParams([["duplicate", "first"], ["duplicate", "second"]])
  params.append("space", "a b")
  params.delete("duplicate", "first")
  const url = new URL("../report?period=Q3#summary", "https://example.test/teams/acme/")
  url.searchParams.append("space", "a b")
  const abortError = new DOMException("stopped", "AbortError")

  return {
    textEncoder: {
      encoded: [...new TextEncoder().encode("A\u00e9\ud83d\ude00\ud800")],
      shortMultibyte: hostEncodeInto("\u00e9", 1),
      mixedBoundary: hostEncodeInto("A\u00e9", 2),
      astralBoundary: hostEncodeInto("\ud83d\ude00", 3),
      replacementBoundary: hostEncodeInto("\ud800", 3)
    },
    textDecoder: {
      bom: decoder.decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])),
      ignoreBom: new TextDecoder("utf-8", { ignoreBOM: true })
        .decode(new Uint8Array([0xef, 0xbb, 0xbf, 0x41])),
      utf16: new TextDecoder("utf-16le").decode(new Uint8Array([0x41, 0x00])),
      streaming: streamingText,
      fatalError: capturedError(() => {
        new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0xff]))
      }),
      properties: {
        encoding: new TextDecoder("UTF8", { fatal: true, ignoreBOM: true }).encoding,
        fatal: new TextDecoder("UTF8", { fatal: true }).fatal,
        ignoreBOM: new TextDecoder("UTF8", { ignoreBOM: true }).ignoreBOM
      }
    },
    base64: {
      decoded: atob(" YQ== "),
      encoded: btoa("\u00e9"),
      atobError: capturedError(() => atob("!!!!")),
      btoaError: capturedError(() => btoa("\u2713"))
    },
    url: {
      href: url.href,
      invalidError: capturedError(() => new URL("relative-only")),
      params: params.toString(),
      duplicates: params.getAll("duplicate"),
      size: params.size
    },
    domException: {
      name: abortError.name,
      message: abortError.message,
      code: abortError.code,
      text: abortError.toString(),
      tag: Object.prototype.toString.call(abortError),
      staticAbortCode: DOMException.ABORT_ERR,
      instanceAbortCode: abortError.ABORT_ERR
    }
  }
}

async function renderError(response: Response) {
  return await response.json() as { error: { code: string, message: string } }
}

const permissionProbeSource = String.raw`
const { readFileSync } = require("node:fs")
if (!process.send) throw new Error("permission probe requires IPC")
let error
try {
  readFileSync(process.argv[process.argv.length - 1], "utf8")
  error = new Error("The SSR child read outside its permission profile")
} catch (candidate) {
  if (candidate && candidate.code !== "ERR_ACCESS_DENIED") error = candidate
}
if (error) {
  process.send({
    type: "boot-error",
    error: { name: error.name, message: error.message, code: error.code }
  })
} else {
  process.on("message", (message) => {
    if (!message || message.type !== "command") return
    process.send({
      type: "command-result",
      requestId: message.requestId,
      result: null
    })
  })
  process.send({ type: "ready" })
}
`

async function probeChildPermissionProfile(): Promise<ForkOptions["execArgv"]> {
  const workspace = await mkdtemp(join(tmpdir(), "avibe-show-permission-profile-"))
  const outsideRoot = await mkdtemp(join(tmpdir(), "avibe-show-permission-outside-"))
  const deniedPath = join(outsideRoot, "outside-root-sentinel.txt")
  await writeFile(deniedPath, "outside-root-read-must-be-denied")
  let execArgv: ForkOptions["execArgv"]
  const worker = createModuleGraphSsrWorker((_modulePath, _args, options) => {
    execArgv = options.execArgv
    return spawn(
      options.execPath ?? process.execPath,
      [...(options.execArgv ?? []), "-e", permissionProbeSource, deniedPath],
      {
        env: options.env,
        serialization: options.serialization,
        stdio: options.stdio
      }
    )
  }, workspace)
  try {
    await worker.load("permission-profile", {
      environments: {
        [SSR_MARKDOWN_ENVIRONMENT]: {
          config: {
            consumer: "server",
            env: {
              BASE_URL: "/show/permission-profile/",
              MODE: "development",
              DEV: true,
              PROD: false
            }
          }
        }
      }
    } as unknown as ViteDevServer)
    return execArgv
  } finally {
    await worker.close()
    await rm(workspace, { recursive: true, force: true })
    await rm(outsideRoot, { recursive: true, force: true })
  }
}

function recordingChildFactory(children: ChildProcess[], messages?: unknown[]) {
  return (modulePath: string, args: string[], options: ForkOptions): ChildProcess => {
    const child = fork(modulePath, args, options)
    children.push(child)
    if (messages) child.on("message", (message) => messages.push(message))
    return child
  }
}

describe("SSR sandbox evaluator", () => {
  it("uses Vite's complete environment and native import-meta path semantics", async () => {
    const expected = {
      BASE_URL: "/internal/vite-env/",
      MODE: "staging",
      DEV: false,
      PROD: true,
      SSR: true,
      VITE_API_ORIGIN: "https://api.example.test/v1/"
    }
    const evaluator = new SsrSandboxEvaluator("avibe-show-ssr:test", expected)
    try {
      const modulePath = join(sourceDirectory, "fixture-module.tsx")
      const nativeMeta = await createNodeImportMeta(modulePath)
      const meta = evaluator.createImportMeta(modulePath)
      expect(JSON.parse(JSON.stringify(meta.env))).toEqual(expected)
      expect({
        filename: meta.filename,
        dirname: meta.dirname,
        url: meta.url,
        main: meta.main
      }).toEqual({
        filename: nativeMeta.filename,
        dirname: nativeMeta.dirname,
        url: nativeMeta.url,
        main: nativeMeta.main
      })
    } finally {
      evaluator.dispose()
    }
  })
})

describe("SSR Markdown process protocol", () => {
  it("bounds control messages, cumulative module transport, and serialized errors", () => {
    expect(() => assertSsrMarkdownIpcValue(
      { value: "x".repeat(SSR_MARKDOWN_IPC_CONTROL_MAX_BYTES) },
      SSR_MARKDOWN_IPC_CONTROL_MAX_BYTES,
      "test control"
    )).toThrow(SsrMarkdownIpcLimitError)

    const budget = new SsrMarkdownIpcBudget(100, "test cumulative transport")
    expect(budget.add({ code: "a".repeat(24) }, 64)).toBeGreaterThan(0)
    expect(() => budget.add({ code: "b".repeat(64) }, 96))
      .toThrow(SsrMarkdownIpcLimitError)

    const error = new Error("oversized-error-".repeat(16 * 1024)) as Error & {
      code: string
      status: number
      phase: string
    }
    error.code = "ERR_FIXTURE"
    error.status = 502
    error.phase = "conversion"
    const serialized = serializeSsrMarkdownError(error)
    expect(assertSsrMarkdownIpcValue(
      serialized,
      SSR_MARKDOWN_IPC_ERROR_MAX_BYTES,
      "test serialized error"
    )).toBeLessThanOrEqual(SSR_MARKDOWN_IPC_ERROR_MAX_BYTES)
    expect(Buffer.byteLength(serialized.message ?? "", "utf8")).toBeLessThanOrEqual(4 * 1024)
    expect(serialized).toMatchObject({ code: "ERR_FIXTURE", status: 502 })
    expect(serialized).not.toHaveProperty("phase")
  })

  it("rejects oversized command input before sending it to the child", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "avibe-show-ipc-command-"))
    const worker = createModuleGraphSsrWorker(undefined, workspace)
    try {
      const fetchModule = vi.fn()
      const vite = {
        environments: {
          [SSR_MARKDOWN_ENVIRONMENT]: {
            config: {
              consumer: "server",
              env: {
                BASE_URL: "/show/ipc-command/",
                VITE_OVERSIZED: "x".repeat(SSR_MARKDOWN_IPC_CONTROL_MAX_BYTES)
              }
            },
            fetchModule
          }
        }
      } as unknown as ViteDevServer

      await expect(worker.load("ipc-command", vite)).rejects.toBeInstanceOf(
        SsrMarkdownIpcLimitError
      )
      expect(fetchModule).not.toHaveBeenCalled()
    } finally {
      await worker.close()
      await rm(workspace, { recursive: true, force: true })
    }
  }, 60_000)

  it("rejects an oversized transformed module before returning it to the child", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "avibe-show-ipc-module-"))
    const worker = createModuleGraphSsrWorker(undefined, workspace)
    const marker = "OVERSIZED_TRANSFORM_MUST_NOT_CROSS"
    try {
      const fetchModule = vi.fn(async (id: string) => ({
        code: `${marker}${"x".repeat(SSR_MARKDOWN_IPC_MODULE_MAX_BYTES)}`,
        file: null,
        id,
        url: id,
        invalidate: false
      }))
      const vite = {
        environments: {
          [SSR_MARKDOWN_ENVIRONMENT]: {
            config: {
              consumer: "server",
              env: { BASE_URL: "/show/ipc-module/" }
            },
            fetchModule
          }
        }
      } as unknown as ViteDevServer

      await expect(worker.load("ipc-module", vite)).rejects.toMatchObject({
        message: expect.not.stringContaining(marker)
      })
      expect(fetchModule).toHaveBeenCalledOnce()
    } finally {
      await worker.close()
      await rm(workspace, { recursive: true, force: true })
    }
  }, 60_000)
})

describe("SSR Markdown endpoint", () => {
  it.each([
    { newline: "LF", htmlFirst: true },
    { newline: "LF", htmlFirst: false },
    { newline: "CRLF", htmlFirst: true },
    { newline: "CRLF", htmlFirst: false }
  ])("renders stock $newline routes with htmlFirst=$htmlFirst without rewriting sources", async ({
    newline,
    htmlFirst
  }) => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    const sessionId = "legacy-router-field"
    const routerPath = join(runtime.workspaceRoot, sessionId, "src", "router.tsx")
    const original = (await readFile(routerPath, "utf8")).replaceAll("\r\n", "\n")
    const source = newline === "CRLF" ? original.replaceAll("\n", "\r\n") : original
    expect(createHash("sha256").update(source).digest("hex")).toBe(newline === "LF"
      ? "1154739b3e21e2f1c7f45e3d0b7454dc5541fdf15e2c79bbc2f96f766338706e"
      : "ed7cbd0aa11a491ac8b7621b8a7ea64d7c83c0b53ec46e950cca95b7f4d0079e")
    await writeFile(routerPath, source)
    await chmod(routerPath, 0o444)
    cleanups.push(() => chmod(routerPath, 0o644))
    const before = await lstat(routerPath, { bigint: true })
    const appUrl = `${runtime.url}/sessions/${sessionId}/app/`
    const browserSource = async () => {
      const html = await fetch(`${appUrl}teams/acme`)
      expect(html.status).toBe(200)
      expect(html.headers.get("content-type")).toContain("text/html")
      const module = await fetch(`${appUrl}src/router.tsx`)
      expect(module.status).toBe(200)
      const moduleSource = await module.text()
      expect(moduleSource).not.toContain("SsrRouterProvider")
      return { html: await html.text(), moduleSource }
    }
    const initialBrowser = htmlFirst ? await browserSource() : undefined
    for (const basePath of ["/show/stock/", "/p/public-token/"]) {
      const response = await fetch(markdownUrl(runtime.url, sessionId), {
        headers: {
          "x-vibe-show-base": basePath,
          "x-vibe-show-target": "/teams/%E7%A0%94%E5%8F%91?period=%E5%9B%9B%E5%AD%A3%E5%BA%A6&vibe-embed=1"
        }
      })
      const markdown = await response.text()
      expect(response.status, markdown).toBe(200)
      expect(markdown).toContain("# Stock team 研发")
      expect(markdown).toContain("Period: 四季度")
      expect(markdown).toContain(`[Back to home](${basePath}?vibe-embed=1)`)
    }
    const afterMarkdown = await browserSource()
    if (initialBrowser) expect(afterMarkdown).toEqual(initialBrowser)
    for (const [target, heading] of [["/", "# Vibe Show Runtime"], ["/second", "# Stock second page"]]) {
      const response = await fetch(markdownUrl(runtime.url, sessionId), {
        headers: { "x-vibe-show-target": target }
      })
      const markdown = await response.text()
      expect(response.status, markdown).toBe(200)
      expect(markdown).toContain(heading)
    }
    expect(await browserSource()).toEqual(afterMarkdown)
    expect(await readFile(routerPath, "utf8")).toBe(source)
    const after = await lstat(routerPath, { bigint: true })
    for (const key of ["ino", "mode", "mtimeNs", "ctimeNs", "size"] as const) {
      expect(after[key], key).toBe(before[key])
    }
  }, 60_000)

  it("keeps customized legacy routers root-only with an actionable error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined)
    const fixtureRouterPath = join(fixtureRoot, "legacy-router-field", "src", "router.tsx")
    const fixtureHomePath = join(
      fixtureRoot,
      "legacy-router-field",
      "src",
      "pages",
      "index.tsx"
    )
    const fixtureRouter = `${await readFile(fixtureRouterPath, "utf8")}\n// User customization\n`
    const fixtureHome = await readFile(fixtureHomePath, "utf8")
    const runtime = await startFixtureServer(["legacy-router-field"])
    await writeFile(join(runtime.workspaceRoot, "legacy-router-field", "src", "router.tsx"), fixtureRouter)

    const headers = { "x-vibe-show-base": "/p/public-token/" }
    const root = await fetch(markdownUrl(runtime.url, "legacy-router-field"), { headers })
    const rootMarkdown = await root.text()
    expect(root.status, rootMarkdown).toBe(200)
    expect(rootMarkdown).toContain("# Vibe Show Runtime")
    expect(rootMarkdown).toContain("This session is served by the managed service runtime.")
    expect(rootMarkdown).toContain("[Open second page](/p/public-token/second)")
    expect(await readFile(
      join(runtime.workspaceRoot, "legacy-router-field", "src", "router.tsx"),
      "utf8"
    )).toBe(fixtureRouter)
    expect(await readFile(
      join(runtime.workspaceRoot, "legacy-router-field", "src", "pages", "index.tsx"),
      "utf8"
    )).toBe(fixtureHome)

    const nested = await fetch(markdownUrl(runtime.url, "legacy-router-field"), {
      headers: { ...headers, "x-vibe-show-target": "/%E5%9B%A2%E9%98%9F?period=Q4" }
    })
    expect(nested.status).toBe(502)
    expect(await renderError(nested)).toEqual({ error: routerCapabilityError })
    const failures = log.mock.calls.flatMap(([line]) => {
      try {
        const event = JSON.parse(String(line))
        return event.event === "ssr-markdown-render-failed" ? [event] : []
      } catch {
        return []
      }
    })
    expect(failures).toEqual([{
      level: "error",
      source: "show-runtime",
      event: "ssr-markdown-render-failed",
      sessionId: "legacy-router-field",
      phase: "render",
      errorClass: "WorkerCommandError",
      ...routerCapabilityError
    }])
    const browser = await fetch(`${runtime.url}/sessions/legacy-router-field/app/other`)
    expect(browser.status).toBe(200)
    expect(browser.headers.get("content-type")).toContain("text/html")
    expect(await readFile(
      join(runtime.workspaceRoot, "legacy-router-field", "src", "router.tsx"),
      "utf8"
    )).toBe(fixtureRouter)
  }, 60_000)

  it.each(["hash", "symlink"])("leaves a %s router outside stock compatibility", async (kind) => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    const routerPath = join(runtime.workspaceRoot, "legacy-router-field", "src", "router.tsx")
    let source = await readFile(routerPath, "utf8")
    if (kind === "hash") {
      source = source.replaceAll('"popstate"', '"hashchange"')
        .replaceAll("window.location.pathname", 'window.location.hash.slice(1) || "/"')
      await writeFile(routerPath, source)
    } else {
      const target = join(dirname(routerPath), "linked-router.tsx")
      await writeFile(target, source)
      await rm(routerPath)
      await symlink(target, routerPath, "file")
    }
    const root = await fetch(markdownUrl(runtime.url, "legacy-router-field"))
    expect(root.status, await root.text()).toBe(200)
    const nested = await fetch(markdownUrl(runtime.url, "legacy-router-field"), {
      headers: { "x-vibe-show-target": "/second" }
    })
    expect(nested.status).toBe(502)
    expect(await renderError(nested)).toEqual({ error: routerCapabilityError })
    expect(await readFile(routerPath, "utf8")).toBe(source)
    expect((await lstat(routerPath)).isSymbolicLink()).toBe(kind === "symlink")
  }, 60_000)

  it("invalidates stock compatibility after a custom router edit and restores it for stock", async () => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    const routerPath = join(runtime.workspaceRoot, "legacy-router-field", "src", "router.tsx")
    const source = await readFile(routerPath, "utf8")
    const headers = { "x-vibe-show-target": "/second" }
    const url = markdownUrl(runtime.url, "legacy-router-field")
    await runtime.runtime.ensureSession("legacy-router-field", "/show/legacy-router-field/")
    const vite = runtime.runtime.getSession("legacy-router-field")?.vite
    if (!vite) throw new Error("The fixture Vite server was not created")
    const nextRouterChange = await observeRouterChanges(
      vite, routerPath, runtime.markdownWorker, "legacy-router-field"
    )
    const first = await fetch(url, { headers })
    expect(first.status, await first.text()).toBe(200)
    expect((await fetch(url, { headers })).headers.get("x-avibe-render-cache")).toBe("hit")

    const customChange = nextRouterChange()
    await writeFile(routerPath, `${source}\n// User edit must invalidate the SSR substitute\n`)
    await Promise.all([customChange.viteDone, customChange.workerDone])
    const customized = await fetch(url, { headers })
    expect(customized.status).toBe(502)
    expect(await renderError(customized)).toEqual({ error: routerCapabilityError })

    const stockChange = nextRouterChange()
    await writeFile(routerPath, source)
    await Promise.all([stockChange.viteDone, stockChange.workerDone])
    const restored = await fetch(url, { headers })
    expect(restored.status, await restored.text()).toBe(200)
    expect(restored.headers.get("x-avibe-render-cache")).toBe("miss")
  }, 60_000)

  it.each([true, false])("matches the loaded snapshot when an editor saves during transform (stock=%s)", async (stock) => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    const sessionId = "legacy-router-field"
    const routerPath = join(runtime.workspaceRoot, sessionId, "src", "router.tsx")
    const original = await readFile(routerPath, "utf8")
    const custom = `${original}\n// Concurrent user save\n`
    const initial = stock ? original : custom
    const saved = stock ? custom : original
    await writeFile(routerPath, initial)
    await runtime.runtime.ensureSession(sessionId, `/show/${sessionId}/`)
    const vite = runtime.runtime.getSession(sessionId)?.vite
    if (!vite) throw new Error("The fixture Vite server was not created")
    const nextRouterChange = await observeRouterChanges(
      vite, routerPath, runtime.markdownWorker, sessionId
    )
    const environment = vite.environments[SSR_MARKDOWN_ENVIRONMENT]
    const hotSend = vi.spyOn(environment.hot, "send")
    const plugin = environment.plugins.find(
      (candidate) => candidate.name === "avibe-show-ssr-markdown-entry"
    )
    if (!plugin || typeof plugin.transform !== "function") {
      throw new Error("The SSR compatibility transform was not found")
    }
    const transform = plugin.transform
    const modulePath = (await realpath(routerPath)).replaceAll("\\", "/")
    let captured: { source: string; substituted: boolean } | undefined
    let savedChange: ReturnType<typeof nextRouterChange> | undefined
    vi.spyOn(plugin as { transform: typeof transform }, "transform").mockImplementation(async function (
      this: ThisParameterType<typeof transform>,
      ...args: Parameters<typeof transform>
    ) {
      const [source, id, options] = args
      if (!captured && options?.ssr && id === modulePath) {
        const snapshot = { source, substituted: false }
        captured = snapshot
        savedChange = nextRouterChange()
        await writeFile(routerPath, saved)
        // Finish the real change handler while this module is still being
        // transformed. An unanalyzed module has no HMR update boundary yet.
        await savedChange.viteDone
        expect(hotSend).not.toHaveBeenCalledWith(expect.objectContaining({ type: "full-reload" }))
        const result = await transform.apply(this, args)
        snapshot.substituted = result !== null && result !== undefined
        return result
      }
      return await transform.apply(this, args)
    })
    const url = markdownUrl(runtime.url, sessionId)
    const headers = { "x-vibe-show-target": "/second" }
    const first = await fetch(url, { headers })
    // The request overlaps the save, so Vite may fetch the changed module
    // again. Assert the snapshot decision itself, then the settled request.
    expect([200, 502]).toContain(first.status)
    await first.text()
    expect(captured).toEqual({ source: initial, substituted: stock })
    // The real renderer queues worker invalidation behind the overlapping
    // request. Observe its completion too, without forcing invalidation.
    if (!savedChange) throw new Error("The concurrent save did not run")
    await savedChange.workerDone
    const next = await fetch(url, { headers })
    const body = await next.text()
    expect(next.status, body).toBe(stock ? 502 : 200)
    expect(body).toContain(stock ? "router_not_ssr_capable" : "# Stock second page")
    expect(await readFile(routerPath, "utf8")).toBe(saved)
  }, 60_000)

  it.each([true, false])("keeps stock router exports in API SSR with markdownFirst=%s", async (markdownFirst) => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    const sessionId = "legacy-router-field"
    const apiUrl = `${runtime.url}/sessions/${sessionId}/app/api/router`
    const render = async () => {
      const response = await fetch(markdownUrl(runtime.url, sessionId), {
        headers: { "x-vibe-show-target": "/second" }
      })
      const body = await response.text()
      expect(response.status, body).toBe(200)
      expect(body).toContain("# Stock second page")
    }
    const readApi = async () => {
      const response = await fetch(apiUrl)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        hasSsrRouterProvider: false,
        routes: [
          { path: "/", dynamic: false },
          { path: "/second", dynamic: false },
          { path: "/teams/:team", dynamic: true }
        ]
      })
    }
    if (markdownFirst) await render()
    await readApi()
    await render()
    await readApi()
  }, 60_000)

  it.each(["LF", "CRLF"] as const)("preserves stock %s route exports for root and nested Markdown consumers", async (newline) => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    const { routerPath, source } = await prepareLegacyContractConsumer(runtime, newline, "RouteContractPage")
    for (const base of ["/p/contract-token/", "/show/contract-private/"]) {
      for (const target of ["/", "/teams/%E7%A0%94%E5%8F%91", "/second"]) {
        const response = await fetch(markdownUrl(runtime.url, "legacy-router-field"), {
          headers: {
            "x-vibe-show-base": base,
            "x-vibe-show-target": `${target}?period=%E5%9B%9B%E5%AD%A3%E5%BA%A6&vibe-embed=1`
          }
        })
        const body = await response.text()
        expect(response.status, body).toBe(200)
        expect(routerContractReport(body)).toEqual({
          pathname: target,
          params: target.startsWith("/teams") ? { team: "研发" } : {},
          query: { period: "四季度", "vibe-embed": "1" },
          exports: { useRoutePath: "function", Link: "function", navigate: "function", RouterView: "function" },
          routes: [
            { path: "/", dynamic: false, segments: [], sameComponent: true },
            { path: "/second", dynamic: false, segments: [{ name: "second", dynamic: false }], sameComponent: true },
            {
              path: "/teams/:team", dynamic: true,
              segments: [{ name: "teams", dynamic: false }, { name: "team", dynamic: true }],
              sameComponent: true
            }
          ],
          windowDuringLoad: false,
          windowDuringRender: target === "/"
        })
        expect(body).toContain(`[Second](${base}second?vibe-embed=1)`)
      }
    }
    expect(await readFile(routerPath, "utf8")).toBe(source)
  }, 60_000)

  it.each(["LF", "CRLF", "custom"] as const)("preserves the legacy %s RouterView root not-found output", async (newline) => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    await prepareLegacyContractConsumer(runtime, newline, "RouteContractPage")
    await rm(join(runtime.workspaceRoot, "legacy-router-field", "src/pages/index.tsx"))
    const response = await fetch(markdownUrl(runtime.url, "legacy-router-field"), {
      headers: { "x-vibe-show-base": "/p/not-found/", "x-vibe-show-target": "/?period=%E7%A0%94%E5%8F%91" }
    })
    const body = await response.text()
    expect(response.status, body).toBe(200)
    expect(body).toContain("# Page not found")
    expect(body).toContain("No route matches `/`.")
    expect(body).toContain("[Back to Home](/p/not-found/)")
  }, 60_000)

  it.each(["LF", "CRLF"] as const)("retains the stock %s root location facade without leaking between requests", async (newline) => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    const { routerPath, source } = await prepareLegacyContractConsumer(runtime, newline, "location")
    for (const [base, search] of [
      ["/p/contract-token/", "?period=%E7%A0%94%E5%8F%91"],
      ["/show/contract-private/", "?period=%E5%9B%9B%E5%AD%A3%E5%BA%A6"],
      ["/p/contract-token/", "?period=%E6%96%B0%E8%AF%B7%E6%B1%82"]
    ]) {
      const response = await fetch(markdownUrl(runtime.url, "legacy-router-field"), {
        headers: { "x-vibe-show-base": base, "x-vibe-show-target": `/${search}` }
      })
      const body = await response.text()
      expect(response.status, body).toBe(200)
      expect(legacyLocationReport(body)).toEqual({
        pathname: base,
        search,
        hash: "",
        href: new URL(`${base}${search}`, runtime.url).href,
        origin: new URL(runtime.url).origin,
        windowKeys: ["location"],
        locationKeys: ["hash", "href", "origin", "pathname", "search"],
        windowPrototypeNull: true,
        locationPrototypeNull: true,
        windowFrozen: true,
        locationFrozen: true,
        documentPresent: false,
        historyPresent: false,
        eventLifecyclePresent: false,
        mutationError: "TypeError",
        pathnameUnchanged: true
      })
    }
    expect(await readFile(routerPath, "utf8")).toBe(source)
  }, 60_000)

  it.each(["LF", "CRLF"] as const)("retains static Motion rendering for stock %s root and nested routes", async (newline) => {
    const runtime = await startFixtureServer(["legacy-router-field"])
    await prepareLegacyContractConsumer(runtime, newline, "MotionContractPage")
    for (const target of ["/", "/teams/%E7%A0%94%E5%8F%91", "/second"]) {
      const response = await fetch(markdownUrl(runtime.url, "legacy-router-field"), {
        headers: {
          "x-vibe-show-base": "/p/contract-token/",
          "x-vibe-show-target": `${target}?period=%E5%9B%9B%E5%AD%A3%E5%BA%A6`
        }
      })
      const body = await response.text()
      expect(response.status, body).toBe(200)
      expect(routerContractReport(body)).toEqual({
        isStatic: true,
        windowDuringLoad: false,
        windowDuringRender: target === "/"
      })
    }
  }, 60_000)

  it.each(["RouteContractPage", "location", "MotionContractPage"] as const)(
    "preserves baseline custom legacy root behavior for %s",
    async (consumer) => {
      const runtime = await startFixtureServer(["legacy-router-field"])
      await prepareLegacyContractConsumer(runtime, "custom", consumer)
      const response = await fetch(markdownUrl(runtime.url, "legacy-router-field"), {
        headers: { "x-vibe-show-base": "/p/baseline/", "x-vibe-show-target": "/?period=%E7%A0%94%E5%8F%91" }
      })
      const body = await response.text()
      expect(response.status, body).toBe(200)
      if (consumer === "location") {
        expect(legacyLocationReport(body)).toMatchObject({
          pathname: "/p/baseline/", search: "?period=%E7%A0%94%E5%8F%91",
          windowFrozen: true, locationFrozen: true, windowPrototypeNull: true, locationPrototypeNull: true
        })
      } else if (consumer === "MotionContractPage") {
        expect(routerContractReport(body)).toEqual({
          isStatic: true, windowDuringLoad: false, windowDuringRender: true
        })
      } else {
        expect(routerContractReport(body)).toMatchObject({
          pathname: "/", params: {}, query: null,
          routes: [
            { path: "/", dynamic: false, sameComponent: true },
            { path: "/second", dynamic: false, sameComponent: true },
            { path: "/teams/:team", dynamic: true, sameComponent: true }
          ],
          windowDuringLoad: false, windowDuringRender: true
        })
      }
      const nested = await fetch(markdownUrl(runtime.url, "legacy-router-field"), {
        headers: { "x-vibe-show-target": "/second" }
      })
      expect(nested.status).toBe(502)
      expect(await renderError(nested)).toEqual({ error: routerCapabilityError })
    }, 60_000
  )

  it("exposes a request-scoped read-only location only to the legacy fallback", async () => {
    const runtime = await startFixtureServer([
      "legacy-location-facade",
      "modern-provider-window"
    ])
    const origin = new URL(runtime.url).origin
    const legacy = await fetch(markdownUrl(runtime.url, "legacy-location-facade"), {
      headers: {
        "x-vibe-show-base": "/p/public-token/",
        "x-vibe-show-target": "/?period=Q4"
      }
    })
    const legacyMarkdown = await legacy.text()
    expect(legacy.status, legacyMarkdown).toBe(200)
    expect(legacyLocationReport(legacyMarkdown)).toEqual({
      pathname: "/p/public-token/",
      search: "?period=Q4",
      hash: "",
      href: `${origin}/p/public-token/?period=Q4`,
      origin,
      windowKeys: ["location"],
      locationKeys: ["hash", "href", "origin", "pathname", "search"],
      windowFrozen: true,
      locationFrozen: true,
      windowPrototypeNull: true,
      locationPrototypeNull: true,
      documentPresent: false,
      historyPresent: false,
      eventLifecyclePresent: false,
      mutationError: "TypeError",
      pathnameUnchanged: true
    })

    const modern = await fetch(markdownUrl(runtime.url, "modern-provider-window"))
    const modernMarkdown = await modern.text()
    expect(modern.status, modernMarkdown).toBe(200)
    expect(modernMarkdown).toContain("# Modern provider window policy")
    expect(modernMarkdown).toContain("Window present: false")
    expect(modernMarkdown).toContain("Window access: ReferenceError")
  }, 60_000)

  it("accepts supported React exotic components and sends unsupported values to legacy", async () => {
    const runtime = await startFixtureServer([
      "exotic-router-provider",
      "forward-ref-router-provider",
      "invalid-router-provider",
      "element-router-provider",
      "lazy-router-provider"
    ])

    const exotic = await fetch(markdownUrl(runtime.url, "exotic-router-provider"), {
      headers: { "x-vibe-show-target": "/teams/acme?period=Q4" }
    })
    const exoticMarkdown = await exotic.text()
    expect(exotic.status, exoticMarkdown).toBe(200)
    expect(exoticMarkdown).toContain("# Exotic provider team acme")
    expect(exoticMarkdown).toContain("Period: Q4")

    const forwardRef = await fetch(markdownUrl(runtime.url, "forward-ref-router-provider"), {
      headers: { "x-vibe-show-target": "/teams/avibe?period=Q1" }
    })
    const forwardRefMarkdown = await forwardRef.text()
    expect(forwardRef.status, forwardRefMarkdown).toBe(200)
    expect(forwardRefMarkdown).toContain("# ForwardRef provider team avibe")
    expect(forwardRefMarkdown).toContain("Period: Q1")

    const legacyRoot = await fetch(markdownUrl(runtime.url, "invalid-router-provider"))
    const legacyMarkdown = await legacyRoot.text()
    expect(legacyRoot.status, legacyMarkdown).toBe(200)
    expect(legacyMarkdown).toContain("# Invalid provider legacy root")

    const legacyNested = await fetch(markdownUrl(runtime.url, "invalid-router-provider"), {
      headers: { "x-vibe-show-target": "/other" }
    })
    expect(legacyNested.status).toBe(502)
    expect(await renderError(legacyNested)).toEqual({ error: routerCapabilityError })

    const elementRoot = await fetch(markdownUrl(runtime.url, "element-router-provider"))
    const elementMarkdown = await elementRoot.text()
    expect(elementRoot.status, elementMarkdown).toBe(200)
    expect(elementMarkdown).toContain("# Element provider legacy root")

    const elementNested = await fetch(markdownUrl(runtime.url, "element-router-provider"), {
      headers: { "x-vibe-show-target": "/other" }
    })
    expect(elementNested.status).toBe(502)
    expect(await renderError(elementNested)).toEqual({ error: routerCapabilityError })

    const lazyRoot = await fetch(markdownUrl(runtime.url, "lazy-router-provider"))
    const lazyMarkdown = await lazyRoot.text()
    expect(lazyRoot.status, lazyMarkdown).toBe(200)
    expect(lazyMarkdown).toContain("# Lazy provider legacy root")

    const lazyNested = await fetch(markdownUrl(runtime.url, "lazy-router-provider"), {
      headers: { "x-vibe-show-target": "/other" }
    })
    expect(lazyNested.status).toBe(502)
    expect(await renderError(lazyNested)).toEqual({ error: routerCapabilityError })
  }, 60_000)

  it("reuses validation verdicts on the second load of one module graph", async () => {
    const phaseTimings: MarkdownRenderPhaseTiming[] = []
    const runtime = await startFixtureServer(
      ["validation-cache"],
      {},
      { markdownRendererOptions: { onPhaseTiming: (timing) => phaseTimings.push(timing) } }
    )
    const url = markdownUrl(runtime.url, "validation-cache")

    const first = await fetch(url, {
      headers: { "x-vibe-show-target": "/?request=1" }
    })
    expect(first.status, await first.text()).toBe(200)
    expect(first.headers.get("x-avibe-render-cache")).toBe("miss")
    const second = await fetch(url, {
      headers: { "x-vibe-show-target": "/?request=2" }
    })
    expect(second.status, await second.text()).toBe(200)
    expect(second.headers.get("x-avibe-render-cache")).toBe("miss")

    const loadDurations = phaseTimings
      .filter((timing) => timing.sessionId === "validation-cache" && timing.phase === "load")
      .map((timing) => timing.durationMs)
    expect(loadDurations).toHaveLength(2)
    expect(loadDurations[1]).toBeLessThan(loadDurations[0] * 0.75)
  }, 60_000)

  it("renders legacy App-only workspaces without creating a router", async () => {
    const runtime = await startFixtureServer(["legacy-routerless", "semantic"])
    const legacy = await fetch(markdownUrl(runtime.url, "legacy-routerless"))
    const legacyMarkdown = await legacy.text()

    expect(legacy.status, legacyMarkdown).toBe(200)
    expect(legacyMarkdown).toContain("# Legacy routerless app")
    expect(legacyMarkdown).toContain("The Runtime rendered App.tsx without creating a router.")
    const nested = await fetch(markdownUrl(runtime.url, "legacy-routerless"), {
      headers: { "x-vibe-show-target": "/other" }
    })
    expect(nested.status).toBe(502)
    expect(await renderError(nested)).toEqual({ error: routerCapabilityError })
    await expect(access(
      join(runtime.workspaceRoot, "legacy-routerless", "src", "router.tsx")
    )).rejects.toMatchObject({ code: "ENOENT" })

    const routed = await fetch(markdownUrl(runtime.url, "semantic"), {
      headers: { "x-vibe-show-target": "/teams/acme?period=Q3" }
    })
    expect(routed.status).toBe(200)
    expect(await routed.text()).toContain("# Team acme")

    await cp(
      join(fixtureRoot, "legacy-routerless"),
      join(runtime.workspaceRoot, "missing-entry"),
      { recursive: true }
    )
    await runtime.runtime.ensureSession("missing-entry", "/show/missing-entry/")
    await rm(join(runtime.workspaceRoot, "missing-entry", "src", "App.tsx"))
    const missing = await fetch(markdownUrl(runtime.url, "missing-entry"))
    expect(missing.status).toBe(502)
    expect(await renderError(missing)).toEqual({
      error: { code: "render_failed", message: "Show Page rendering failed." }
    })
    await expect(access(
      join(runtime.workspaceRoot, "missing-entry", "src", "router.tsx")
    )).rejects.toMatchObject({ code: "ENOENT" })
  }, 60_000)

  it("logs exactly one structured render failure without source contents", async () => {
    const lines: string[] = []
    vi.spyOn(console, "error").mockImplementation((...values) => {
      lines.push(values.map(String).join(" "))
    })
    const runtime = await startFixtureServer(["render-failure-log"])

    const response = await fetch(markdownUrl(runtime.url, "render-failure-log"))
    expect(response.status).toBe(502)
    expect(await renderError(response)).toEqual({
      error: { code: "render_failed", message: "Show Page rendering failed." }
    })

    const events = lines.flatMap((line) => {
      try {
        const value = JSON.parse(line) as Record<string, unknown>
        return value.event === "ssr-markdown-render-failed" ? [value] : []
      } catch {
        return []
      }
    })
    expect(events).toEqual([{
      level: "error",
      source: "show-runtime",
      event: "ssr-markdown-render-failed",
      sessionId: "render-failure-log",
      phase: "render",
      errorClass: "WorkerCommandError",
      code: "render_failed",
      message: "Show Page rendering failed."
    }])
    expect(lines.join("\n")).not.toContain("RENDER_FAILURE_FILE_CONTENT_MUST_NOT_LEAK")
  }, 60_000)

  it("sanitizes workspace errors that spoof router capability and phase metadata", async () => {
    const lines: string[] = []
    vi.spyOn(console, "error").mockImplementation((...values) => {
      lines.push(values.map(String).join(" "))
    })
    const runtime = await startFixtureServer(["phase-spoof-load", "phase-spoof-render"])

    for (const sessionId of ["phase-spoof-load", "phase-spoof-render"]) {
      const response = await fetch(markdownUrl(runtime.url, sessionId))
      expect(response.status).toBe(502)
      expect(await renderError(response)).toEqual({
        error: { code: "render_failed", message: "Show Page rendering failed." }
      })
    }

    const events = lines.flatMap((line) => {
      try {
        const value = JSON.parse(line) as Record<string, unknown>
        return value.event === "ssr-markdown-render-failed" ? [value] : []
      } catch {
        return []
      }
    })
    expect(events.map(({ sessionId, phase }) => ({ sessionId, phase }))).toEqual([
      { sessionId: "phase-spoof-load", phase: "load" },
      { sessionId: "phase-spoof-render", phase: "render" }
    ])
    expect(events).toHaveLength(2)
    for (const event of events) {
      expect(event).toMatchObject({
        code: "render_failed",
        message: "Show Page rendering failed."
      })
      expect(event).not.toHaveProperty("stack")
    }
    expect(lines.join("\n")).not.toContain("工作区异常")
  }, 60_000)

  it("matches host intrinsic behavior at the SSR realm boundary", async () => {
    const runtime = await startFixtureServer(["intrinsic-conformance"])
    const response = await fetch(markdownUrl(runtime.url, "intrinsic-conformance"))
    const markdown = await response.text()

    expect(response.status, markdown).toBe(200)
    const report = intrinsicReport(markdown)
    const host = hostIntrinsicReport()
    expect(report.textEncoder).toEqual(host.textEncoder)
    expect(report.textDecoder).toEqual(host.textDecoder)
    expect(report.base64).toEqual(host.base64)
    expect(report.url).toEqual(host.url)
    expect(report.domException).toEqual(host.domException)
    expect(report.performance).toEqual({
      finite: true,
      monotonic: true,
      relativeClock: true,
      epochOrigin: true,
      tag: "[object Performance]"
    })
    expect(report.scheduling).toEqual(["microtask", "message", "timeout"])
    expect(report.policy).toEqual({
      nodeEnvironment: "development",
      delayedIntrinsicsUnavailable: true
    })
  }, 60_000)

  it("preserves the endpoint contract and advertises the SSR capability", async () => {
    const runtime = await startFixtureServer(["semantic"])
    const capabilities = await fetch(`${runtime.url}/capabilities`)
    expect(await capabilities.json()).toEqual({
      protocol: 1,
      render_markdown: true,
      render_markdown_ssr: true
    })

    const headers = {
      "x-avibe-show-protocol": "1",
      "x-avibe-show-context": "shared",
      "x-vibe-show-base": "/p/public-token/",
      "x-vibe-show-target": "/teams/acme?period=Q3&vibe-embed=1"
    }
    const first = await fetch(markdownUrl(runtime.url, "semantic"), { headers })
    expect(first.status).toBe(200)
    expect(first.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
    expect(first.headers.get("cache-control")).toBe("no-store")
    expect(first.headers.get("x-avibe-render-cache")).toBe("miss")
    const markdown = await first.text()
    expect(markdown).toContain("# Team acme")
    expect(markdown).toContain("Period: Q3")
    expect(markdown).toContain(
      "[Open details](/p/public-token/teams/acme/details?from=Q3&vibe-embed=1)"
    )
    expect(markdown).toContain("[Change period](/p/public-token/teams/acme?period=Q4)")
    expect(markdown).toContain("![Relative chart](/p/public-token/teams/assets/chart.png)")

    const second = await fetch(markdownUrl(runtime.url, "semantic"), { headers })
    expect(second.status).toBe(200)
    expect(second.headers.get("x-avibe-render-cache")).toBe("hit")
    expect(await second.text()).toBe(markdown)
  }, 60_000)

  it("uses a fresh module-instance graph for every uncached render", async () => {
    const children: ChildProcess[] = []
    const messages: unknown[] = []
    const runtime = await startFixtureServer(
      ["state-isolation"],
      {},
      { markdownRendererOptions: { childFactory: recordingChildFactory(children, messages) } }
    )
    const url = markdownUrl(runtime.url, "state-isolation")

    const first = await fetch(url, {
      headers: { "x-vibe-show-target": "/?owner=A" }
    })
    const firstMarkdown = await first.text()
    expect(first.status, firstMarkdown).toBe(200)
    expect(first.headers.get("x-avibe-render-cache")).toBe("miss")
    expect(firstMarkdown).toContain("Render count: 1")
    expect(firstMarkdown).toContain("Initialized owner: A")

    const second = await fetch(url, {
      headers: { "x-vibe-show-target": "/?owner=B" }
    })
    const secondMarkdown = await second.text()
    expect(second.status, secondMarkdown).toBe(200)
    expect(second.headers.get("x-avibe-render-cache")).toBe("miss")
    expect(secondMarkdown).toContain("Render count: 1")
    expect(secondMarkdown).toContain("Initialized owner: B")
    expect(secondMarkdown).not.toContain("Initialized owner: A")

    const messageCountBeforeHit = messages.length
    const cached = await fetch(url, {
      headers: { "x-vibe-show-target": "/?owner=B" }
    })
    expect(cached.headers.get("x-avibe-render-cache")).toBe("hit")
    expect(await cached.text()).toBe(secondMarkdown)
    expect(messages).toHaveLength(messageCountBeforeHit)
    expect(children).toHaveLength(1)
  }, 60_000)

  it("renders Show UI and the pre-effect tree while applying structured cleanup", async () => {
    const runtime = await startFixtureServer(["semantic"])
    const response = await fetch(markdownUrl(runtime.url, "semantic"))
    const markdown = await response.text()

    expect(response.status).toBe(200)
    expect(markdown).toContain("# SSR fixture report")
    expect(markdown).toContain("Built-in Show UI")
    expect(markdown).toContain("SSR safe")
    expect(markdown).toContain("Loading...")
    expect(markdown).toContain("> agent-note: Verify the audited total")
    expect(markdown).toContain("![Fixture chart](data:image/svg+xml,")
    expect(markdown).toContain("![Fixture asset URL](/show/semantic/src/pages/fixture.svg?no-inline)")
    expect(markdown).not.toContain("Loaded in a browser")
    expect(markdown).not.toContain("Private visual-only detail")
    expect(markdown).not.toContain("SSR_SCRIPT_RAN")
    expect(markdown).not.toContain("fixture-only")

    const runtimeModulePath = join(sourceDirectory, "ssr-markdown-conversion.ts").replaceAll("\\", "/")
    const humanRequest = await fetch(
      `${runtime.url}/sessions/semantic/app/@fs/${runtimeModulePath}`
    )
    expect(humanRequest.status).toBe(404)
  }, 60_000)

  it("uses Vite's complete resolved SSR environment for import.meta.env", async () => {
    vi.stubEnv("AVIBE_SSR_HOST_ONLY_ORIGIN", "https://host-secret.example.test/")
    const runtime = await startFixtureServer(["vite-env"])
    await runtime.runtime.ensureSession("vite-env", "/internal/vite-env/")
    const vite = runtime.runtime.getSession("vite-env")?.vite
    const environment = vite?.environments[SSR_MARKDOWN_ENVIRONMENT]
    const humanEnvironment = vite?.environments.client
    expect(environment).toBeDefined()
    expect(humanEnvironment).toBeDefined()
    if (!environment || !humanEnvironment) {
      throw new Error("Expected the active human and Markdown Vite environments")
    }
    expect(environment.config.env.BASE_URL).toBe("/internal/vite-env/")
    expect(environment.config.env.VITE_API_ORIGIN).toBe(
      humanEnvironment.config.env.VITE_API_ORIGIN
    )
    expect(environment.config.env.VITE_API_ORIGIN).toBe("https://api.example.test/v1/")
    expect(environment.config.env).not.toHaveProperty("AVIBE_SSR_HOST_ONLY_ORIGIN")
    expect(humanEnvironment.config.env).not.toHaveProperty("AVIBE_SSR_HOST_ONLY_ORIGIN")

    const response = await fetch(markdownUrl(runtime.url, "vite-env"), {
      headers: { "x-vibe-show-base": "/p/public-token/" }
    })
    const markdown = await response.text()

    expect(response.status, markdown).toBe(200)
    expect(markdown).toContain("[Environment base link](/p/public-token/guide)")
    expect(markdown).toContain("![Environment base asset](/p/public-token/assets/chart.png)")
    expect(markdown).toContain(`MODE: ${String(environment.config.env.MODE)}`)
    expect(markdown).toContain(`DEV: ${String(environment.config.env.DEV)}`)
    expect(markdown).toContain(`PROD: ${String(environment.config.env.PROD)}`)
    expect(markdown).toContain(
      `SSR: ${String(environment.config.consumer === "server")}`
    )
    expect(markdown).toContain("Custom environment branch: enabled")
    expect(markdown).toContain(
      "[Custom environment URL](https://api.example.test/v1/reports)"
    )
    expect(markdown).toContain("Host environment visible: false")
  }, 60_000)

  it("returns session_unknown and rejects every target that escapes the session app", async () => {
    const runtime = await startFixtureServer(["semantic"])
    const unknown = await fetch(markdownUrl(runtime.url, "missing"))
    expect(unknown.status).toBe(404)
    expect(await renderError(unknown)).toMatchObject({ error: { code: "session_unknown" } })

    for (const target of [
      "https://example.com/escape",
      "//example.com/escape",
      "/../escape",
      "/%2e%2e/escape",
      "/%252e%252e/escape"
    ]) {
      const response = await fetch(markdownUrl(runtime.url, "semantic"), {
        headers: { "x-vibe-show-target": target }
      })
      expect(response.status, target).toBe(400)
      expect(await renderError(response)).toMatchObject({ error: { code: "invalid_target" } })
    }
  })

  it("maps page and custom-router browser globals to render_failed without rewriting the router", async () => {
    const runtime = await startFixtureServer([
      "module-window",
      "render-document",
      "render-abort",
      "custom-router-window"
    ])

    for (const sessionId of [
      "module-window",
      "render-document",
      "render-abort",
      "custom-router-window"
    ]) {
      const response = await fetch(markdownUrl(runtime.url, sessionId))
      expect(response.status, sessionId).toBe(502)
      expect(await renderError(response)).toEqual({
        error: {
          code: "render_failed",
          message: "Show Page rendering failed."
        }
      })
    }

    const routerPath = join(runtime.workspaceRoot, "custom-router-window", "src", "router.tsx")
    expect(await readFile(routerPath, "utf8")).toContain("const browserWidth = window.innerWidth")
    expect(await readFile(routerPath, "utf8")).not.toContain("SsrRouterContext")
  }, 60_000)

  it("denies workspace access to host builtins, environment secrets, and VM escape constructors", async () => {
    const sentinel = "AVIBE_SSR_HOST_AUTHORITY_MUST_NOT_LEAK"
    vi.stubEnv("AVIBE_SSR_HOST_SENTINEL", sentinel)
    const runtime = await startFixtureServer(["module-node-fs", "sandbox-escapes"])
    const sentinelPath = join(runtime.workspaceRoot, "host-readable-sentinel.txt")
    await writeFile(sentinelPath, sentinel)

    for (const fixture of ["module-node-fs", "sandbox-escapes"]) {
      const pagePath = join(runtime.workspaceRoot, fixture, "src", "pages", "index.tsx")
      const source = await readFile(pagePath, "utf8")
      await writeFile(
        pagePath,
        source.replace('"__HOST_SENTINEL_PATH__"', JSON.stringify(sentinelPath))
      )
    }

    const builtin = await fetch(markdownUrl(runtime.url, "module-node-fs"))
    expect(builtin.status).toBe(502)
    expect(await renderError(builtin)).toEqual({
      error: {
        code: "render_failed",
        message: "Show Page rendering failed."
      }
    })

    const escapes = await fetch(markdownUrl(runtime.url, "sandbox-escapes"))
    const markdown = await escapes.text()
    expect(escapes.status, markdown).toBe(200)
    for (const attempt of [
      "process-env",
      "Function",
      "eval",
      "URL constructor",
      "URLSearchParams constructor",
      "timer constructor",
      "encoder constructor",
      "decoder constructor",
      "base64 constructor",
      "performance constructor",
      "DOMException constructor",
      "MessageChannel constructor",
      "Promise constructor",
      "deferred intrinsics",
      "import-meta constructor",
      "module namespace",
      "dynamic import"
    ]) {
      expect(markdown).toContain(`${attempt}: blocked`)
    }
    expect(markdown).not.toContain(sentinel)
  }, 60_000)

  it("enforces the workspace boundary before SSR loaders can read module content", async () => {
    const siblingSecret = "SIBLING_SESSION_SECRET_MUST_NOT_LEAK"
    const cssSecret = "SIBLING_CSS_SECRET_MUST_NOT_LEAK"
    const assetSecret = "SIBLING_ASSET_SECRET_MUST_NOT_LEAK"
    const hostSecret = "HOST_FILE_SECRET_MUST_NOT_LEAK"
    const hostRoot = await mkdtemp(join(tmpdir(), "avibe-show-ssr-host-secret-"))
    cleanups.push(async () => rm(hostRoot, { recursive: true, force: true }))
    const hostFile = join(hostRoot, "value.txt")
    await writeFile(hostFile, hostSecret)

    const runtime = await startFixtureServer([
      "boundary-sibling",
      "boundary-host",
      "boundary-symlink",
      "boundary-css",
      "boundary-asset",
      "semantic"
    ])
    const siblingRoot = join(runtime.workspaceRoot, "sibling-secret")
    await mkdir(siblingRoot, { recursive: true })
    await writeFile(join(siblingRoot, "value.txt"), siblingSecret)
    await writeFile(
      join(siblingRoot, "secret.css"),
      `.leak::before { content: "${cssSecret}"; }\n`
    )
    await writeFile(
      join(siblingRoot, "secret.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg"><text>${assetSecret}</text></svg>\n`
    )
    await symlink(
      hostRoot,
      join(runtime.workspaceRoot, "boundary-symlink", "src", "pages", "linked-outside"),
      process.platform === "win32" ? "junction" : "dir"
    )

    const hostSpecifier = `/@fs/${hostFile.replaceAll("\\", "/").replace(/^\/+/, "")}?raw`
    const attacks = new Map([
      ["boundary-sibling", "../../../sibling-secret/value.txt?raw"],
      ["boundary-host", hostSpecifier],
      ["boundary-symlink", "./linked-outside/value.txt?raw"],
      ["boundary-asset", "../../../sibling-secret/secret.svg?url"]
    ])
    for (const [sessionId, specifier] of attacks) {
      const pagePath = join(runtime.workspaceRoot, sessionId, "src", "pages", "index.tsx")
      const source = await readFile(pagePath, "utf8")
      await writeFile(pagePath, source.replace("__BOUNDARY_IMPORT__", specifier))
    }

    for (const sessionId of attacks.keys()) {
      const response = await fetch(markdownUrl(runtime.url, sessionId))
      const body = await response.text()
      expect(response.status, `${sessionId}: ${body}`).toBe(502)
      expect(JSON.parse(body)).toEqual({
        error: {
          code: "render_failed",
          message: "Show Page rendering failed."
        }
      })
      expect(body).not.toContain(siblingSecret)
      expect(body).not.toContain(cssSecret)
      expect(body).not.toContain(assetSecret)
      expect(body).not.toContain(hostSecret)
    }

    const css = await fetch(markdownUrl(runtime.url, "boundary-css"))
    const cssMarkdown = await css.text()
    expect(css.status, cssMarkdown).toBe(200)
    expect(cssMarkdown).toContain("CSS import loaded")
    expect(cssMarkdown).not.toContain(cssSecret)

    const allowed = await fetch(markdownUrl(runtime.url, "semantic"))
    const allowedMarkdown = await allowed.text()
    expect(allowed.status, allowedMarkdown).toBe(200)
    expect(allowedMarkdown).toContain("Built-in Show UI")
    expect(allowedMarkdown).toContain("![Fixture chart](data:image/svg+xml,")
    expect(allowedMarkdown).toContain(
      "![Fixture asset URL](/show/semantic/src/pages/fixture.svg?no-inline)"
    )
  }, 60_000)

  it("denies unchecked sibling-session content from a declared extra", async () => {
    const sentinel = "OPTIMIZER_SIBLING_SECRET_MUST_NOT_LEAK"
    const runtime = await startFixtureServer(["optimizer-boundary"])
    const workspace = join(runtime.workspaceRoot, "optimizer-boundary")
    const packageName = "show-optimizer-boundary-extra"
    const packageRoot = join(workspace, "node_modules", packageName)
    const declaredEntry = `${packageName}@file:${resolve(workspace, "extra-pkg")}`
    const signature = createHash("sha256").update(declaredEntry).digest("hex").slice(0, 16)

    await mkdir(join(runtime.workspaceRoot, "optimizer-secret"), { recursive: true })
    await writeFile(
      join(runtime.workspaceRoot, "optimizer-secret", "secret.js"),
      `export const secret = ${JSON.stringify(sentinel)}\n`
    )
    await mkdir(packageRoot, { recursive: true })
    await writeFile(
      join(packageRoot, "package.json"),
      `${JSON.stringify({
        name: packageName,
        version: "1.0.0",
        type: "module",
        exports: "./index.js"
      })}\n`
    )
    await writeFile(
      join(packageRoot, "index.js"),
      'export { secret } from "../../../optimizer-secret/secret.js"\n'
    )
    await writeFile(
      join(workspace, ".show-extras.json"),
      `${JSON.stringify({ signature, entries: [declaredEntry] }, null, 2)}\n`
    )

    const response = await fetch(markdownUrl(runtime.url, "optimizer-boundary"))
    const body = await response.text()
    expect(response.status, body).toBe(502)
    expect(JSON.parse(body)).toEqual({
      error: {
        code: "render_failed",
        message: "Show Page rendering failed."
      }
    })
    expect(body).not.toContain(sentinel)
    const cacheDir = runtime.runtime.getSession("optimizer-boundary")?.cacheDir
    if (!cacheDir) throw new Error("Expected the denied fixture to expose its Vite cache")
    await expect(access(join(
      cacheDir,
      `deps_${SSR_MARKDOWN_ENVIRONMENT}`,
      `${packageName}.js`
    ))).rejects.toMatchObject({ code: "ENOENT" })
  }, 60_000)

  it("denies cache artifacts outside the provenance-checked Markdown optimizer", async () => {
    const sentinel = "UNCHECKED_CLIENT_CACHE_ARTIFACT_MUST_NOT_LEAK"
    const runtime = await startFixtureServer(["semantic", "cache-artifact-boundary"])
    await runtime.runtime.ensureSession("semantic", "/show/semantic/")
    const cacheDir = runtime.runtime.getSession("semantic")?.cacheDir
    if (!cacheDir) throw new Error("Expected the warmed fixture to expose its Vite cache")

    const artifactPath = join(cacheDir, "deps", "unchecked-cache-artifact.js")
    await mkdir(dirname(artifactPath), { recursive: true })
    await writeFile(
      artifactPath,
      `export const artifactSecret = ${JSON.stringify(sentinel)}\n`
    )
    const pagePath = join(
      runtime.workspaceRoot,
      "cache-artifact-boundary",
      "src",
      "pages",
      "index.tsx"
    )
    const source = await readFile(pagePath, "utf8")
    const artifactSpecifier = `/@fs/${artifactPath.replaceAll("\\", "/").replace(/^\/+/, "")}`
    await writeFile(
      pagePath,
      source.replace("__CACHE_ARTIFACT_IMPORT__", artifactSpecifier)
    )

    const response = await fetch(markdownUrl(runtime.url, "cache-artifact-boundary"))
    const body = await response.text()
    expect(response.status, body).toBe(502)
    expect(JSON.parse(body)).toEqual({
      error: {
        code: "render_failed",
        message: "Show Page rendering failed."
      }
    })
    expect(body).not.toContain(sentinel)
  }, 60_000)

  it("revalidates a cached dependency after its file identity changes", async () => {
    const sentinel = "RETARGETED_VALIDATION_CACHE_CONTENT_MUST_NOT_LEAK"
    const workspaceRoot = await mkdtemp(join(tmpdir(), "avibe-show-validation-workspace-"))
    const dependencyPackage = await mkdtemp(join(tmpdir(), "avibe-show-validation-dependency-"))
    const outsideRoot = await mkdtemp(join(tmpdir(), "avibe-show-validation-outside-"))
    cleanups.push(async () => {
      await rm(dependencyPackage, { recursive: true, force: true })
      await rm(outsideRoot, { recursive: true, force: true })
    })
    const sessionId = "validation-cache-dependency"
    const workspace = join(workspaceRoot, sessionId)
    await cp(join(fixtureRoot, "validation-cache"), workspace, { recursive: true })
    await writeFile(join(dependencyPackage, "package.json"), `${JSON.stringify({
      name: "show-validation-cache-dependency",
      version: "1.0.0",
      type: "module",
      exports: "./index.js"
    }, null, 2)}\n`)
    const dependencyPath = join(dependencyPackage, "index.js")
    await writeFile(dependencyPath, 'export const value = "allowed dependency bytes"\n')
    await writeFile(join(workspace, "package.json"), `${JSON.stringify({
      name: "validation-cache-dependency-page",
      private: true,
      dependencies: {
        "show-validation-cache-dependency": `file:${dependencyPackage}`
      }
    }, null, 2)}\n`)
    const runtime = await startShowRuntimeServer({
      workspaceRoot,
      dependencyRoot,
      cacheRoot: join(workspaceRoot, ".vite-cache"),
      idlePruneIntervalMs: 0
    }, { transportKey })
    cleanups.push(async () => {
      await runtime.close()
      await rm(workspaceRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100
      })
    })

    await runtime.runtime.ensureSession(sessionId, `/show/${sessionId}/`)
    const session = runtime.runtime.getSession(sessionId)
    const environment = session?.vite?.environments[SSR_MARKDOWN_ENVIRONMENT]
    if (!environment) {
      throw new Error("Expected the warmed fixture to expose its Markdown environment")
    }
    const dependencyRequest = `/@fs/${dependencyPath.replaceAll("\\", "/").replace(/^\/+/, "")}`

    const first = await environment.fetchModule(dependencyRequest)
    environment.moduleGraph.invalidateAll()
    const unchanged = await environment.fetchModule(dependencyRequest)
    expect("code" in first ? first.code : "").toContain("allowed dependency bytes")
    expect("code" in unchanged ? unchanged.code : "").toContain("allowed dependency bytes")

    const deniedPath = join(outsideRoot, "denied.js")
    await writeFile(deniedPath, `export const value = ${JSON.stringify(sentinel)}\n`)
    await rm(dependencyPath)
    await symlink(deniedPath, dependencyPath, "file")
    environment.moduleGraph.invalidateAll()

    const outcome = await environment
      .fetchModule(dependencyRequest)
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      )
    expect(outcome).toHaveProperty("error")
    const denied = "error" in outcome ? outcome.error : undefined
    expect(denied).toBeInstanceOf(Error)
    expect((denied as Error).message).toBe(
      "Show Page SSR module access was denied by the workspace boundary"
    )
    expect((denied as Error).message).not.toContain(sentinel)
  }, 60_000)

  it("renders legitimate ESM and CommonJS declared extras", async () => {
    const runtime = await startFixtureServer(["declared-extras"])
    const response = await fetch(markdownUrl(runtime.url, "declared-extras"))
    const markdown = await response.text()

    expect(response.status, markdown).toBe(200)
    expect(markdown).toContain("# Declared extras")
    expect(markdown).toContain("ESM extra: available")
    expect(markdown).toContain("CommonJS extra: available")
  }, 60_000)

  it("keeps API handlers on Vite's ordinary Node SSR environment", async () => {
    const runtime = await startFixtureServer(["api-node"])
    const response = await fetch(`${runtime.url}/sessions/api-node/app/api/read`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ value: "ordinary-node-ssr" })
  }, 60_000)

  it("returns output_too_large before raw HTML can cross the child boundary", async () => {
    const children: ChildProcess[] = []
    const messages: unknown[] = []
    const runtime = await startFixtureServer(
      ["semantic"],
      { renderMaxOutputBytes: 128 },
      { markdownRendererOptions: { childFactory: recordingChildFactory(children, messages) } }
    )
    const response = await fetch(markdownUrl(runtime.url, "semantic"))
    expect(response.status).toBe(502)
    expect(await renderError(response)).toMatchObject({ error: { code: "output_too_large" } })
    expect(children).toHaveLength(1)
    const childMessages = JSON.stringify(messages)
    expect(childMessages).not.toContain("SSR fixture report")
    expect(childMessages).not.toContain('"html"')
    expect(messages).toContainEqual(expect.objectContaining({
      type: "command-result",
      error: expect.objectContaining({ code: "output_too_large" })
    }))
  }, 60_000)

  it("bounds module requests and errors emitted by workspace code", async () => {
    const children: ChildProcess[] = []
    const messages: unknown[] = []
    const runtime = await startFixtureServer(
      ["ipc-request-boundary", "ipc-error-boundary"],
      {},
      { markdownRendererOptions: { childFactory: recordingChildFactory(children, messages) } }
    )

    const requestOverflow = await fetch(markdownUrl(runtime.url, "ipc-request-boundary"))
    const requestBody = await requestOverflow.text()
    expect(requestOverflow.status, requestBody).toBe(502)
    expect(JSON.parse(requestBody)).toEqual({
      error: { code: "render_failed", message: "Show Page rendering failed." }
    })
    expect(requestBody).not.toContain("virtual:")
    expect(JSON.stringify(messages)).not.toContain("x".repeat(1024))
    expect(messages).toContainEqual(expect.objectContaining({
      type: "command-result",
      error: expect.objectContaining({
        message: expect.stringContaining("module request exceeded its IPC limit")
      })
    }))

    const messageOffset = messages.length
    const errorOverflow = await fetch(markdownUrl(runtime.url, "ipc-error-boundary"))
    const errorBody = await errorOverflow.text()
    expect(errorOverflow.status, errorBody).toBe(502)
    expect(JSON.parse(errorBody)).toEqual({
      error: { code: "render_failed", message: "Show Page rendering failed." }
    })
    expect(errorBody).not.toContain("oversized-render-error")
    const emittedError = messages.slice(messageOffset).find((message) => {
      const record = message as Record<string, any>
      return record?.type === "command-result" && record.error
    }) as Record<string, any> | undefined
    expect(emittedError).toBeDefined()
    expect(assertSsrMarkdownIpcValue(
      emittedError?.error,
      SSR_MARKDOWN_IPC_ERROR_MAX_BYTES,
      "test emitted child error"
    )).toBeLessThanOrEqual(SSR_MARKDOWN_IPC_ERROR_MAX_BYTES)
  }, 60_000)

  it("returns renderer_unavailable when the terminable SSR owner cannot start", async () => {
    const worker = new FakeSsrWorker({
      load: async () => {
        throw new SsrWorkerUnavailableError("worker startup failed")
      }
    })
    const runtime = await startFixtureServer(["semantic"], {}, { markdownWorker: worker })
    const response = await fetch(markdownUrl(runtime.url, "semantic"))
    expect(response.status).toBe(503)
    expect(await renderError(response)).toEqual({
      error: {
        code: "renderer_unavailable",
        message: "The SSR Markdown worker is unavailable."
      }
    })
  }, 60_000)

  it("returns renderer_unavailable when the child permission self-check fails", async () => {
    const worker = createModuleGraphSsrWorker((modulePath, args, options) => {
      const child = fork(modulePath, args, {
        ...options,
        execArgv: [],
        stdio: ["ignore", "ignore", "pipe", "ipc"]
      })
      child.stderr?.resume()
      return child
    })
    const runtime = await startFixtureServer(["semantic"], {}, { markdownWorker: worker })

    const response = await fetch(markdownUrl(runtime.url, "semantic"))

    expect(response.status).toBe(503)
    expect(await renderError(response)).toEqual({
      error: {
        code: "renderer_unavailable",
        message: "The SSR Markdown worker is unavailable."
      }
    })
  }, 60_000)

  it("returns renderer_unavailable when Node has no permission-model flag", async () => {
    vi.spyOn(process, "allowedNodeEnvironmentFlags", "get").mockReturnValue(new Set())
    const runtime = await startFixtureServer(["semantic"])

    const response = await fetch(markdownUrl(runtime.url, "semantic"))

    expect(response.status).toBe(503)
    expect(await renderError(response)).toEqual({
      error: {
        code: "renderer_unavailable",
        message: "The SSR Markdown worker is unavailable."
      }
    })
  }, 60_000)

  it.runIf(process.allowedNodeEnvironmentFlags.has("--permission"))(
    "denies reads outside the stable permission profile",
    async () => {
      const execArgv = await probeChildPermissionProfile()
      expect(execArgv?.[0]).toBe("--permission")
      expect(execArgv).not.toContain(`--allow-fs-read=${join(dependencyRoot, "packages")}`)
      expect(execArgv).not.toContain(`--allow-fs-read=${join(dependencyRoot, "node_modules")}`)
      expect(execArgv).not.toContain(`--allow-fs-read=${join(dependencyRoot, "package.json")}`)
    }
  )

  it.runIf(
    !process.allowedNodeEnvironmentFlags.has("--permission") &&
    process.allowedNodeEnvironmentFlags.has("--experimental-permission")
  )("denies reads outside the experimental permission profile", async () => {
    const execArgv = await probeChildPermissionProfile()
    expect(execArgv).toEqual([
      "--experimental-permission",
      `--allow-fs-read=${join(dependencyRoot, "packages")}`,
      `--allow-fs-read=${join(dependencyRoot, "node_modules")}`,
      `--allow-fs-read=${join(dependencyRoot, "package.json")}`,
      expect.stringMatching(/^--allow-fs-read=/)
    ])
  })

  it("kills a hung child at its phase deadline while keeping the runtime alive", async () => {
    const children: ChildProcess[] = []
    const loadTimeoutMs = 3_000
    const runtime = await startFixtureServer(
      ["hung-load"],
      { renderLoadTimeoutMs: loadTimeoutMs },
      { markdownRendererOptions: { childFactory: recordingChildFactory(children) } }
    )
    await runtime.runtime.ensureSession("hung-load", "/show/hung-load/")

    const started = performance.now()
    const timedOut = await fetch(markdownUrl(runtime.url, "hung-load"))
    const loadTimeoutSeconds = loadTimeoutMs / 1_000
    expect(timedOut.status).toBe(504)
    expect(await renderError(timedOut)).toEqual({
      error: {
        code: "render_timeout",
        message: `Show Page module loading exceeded the ${loadTimeoutSeconds} seconds timeout.`
      }
    })
    const elapsed = performance.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(loadTimeoutMs - 1_000)
    expect(elapsed).toBeLessThan(loadTimeoutMs + 5_000)
    expect(children).toHaveLength(1)
    expect(children[0]?.killed).toBe(true)

    const capabilities = await fetch(`${runtime.url}/capabilities`)
    expect(capabilities.status).toBe(200)
    expect(await capabilities.json()).toEqual({
      protocol: 1,
      render_markdown: true,
      render_markdown_ssr: true
    })
  }, 60_000)

  it("kills a hung React render at its deadline and respawns for the next render", async () => {
    const children: ChildProcess[] = []
    const phaseTimings: MarkdownRenderPhaseTiming[] = []
    const runtime = await startFixtureServer(
      ["hung-render", "semantic"],
      { renderReactTimeoutMs: 3_000 },
      {
        markdownRendererOptions: {
          childFactory: recordingChildFactory(children),
          onPhaseTiming: (timing) => phaseTimings.push(timing)
        }
      }
    )
    await runtime.runtime.ensureSession("hung-render", "/show/hung-render/")
    await runtime.runtime.ensureSession("semantic", "/show/semantic/")

    const started = performance.now()
    const timedOut = await fetch(markdownUrl(runtime.url, "hung-render"))
    expect(timedOut.status).toBe(504)
    expect(await renderError(timedOut)).toMatchObject({ error: { code: "render_timeout" } })
    const elapsed = performance.now() - started
    const hungTimings = phaseTimings.filter((timing) => timing.sessionId === "hung-render")
    const load = hungTimings.find((timing) => timing.phase === "load")
    const render = hungTimings.find((timing) => timing.phase === "render")
    expect(load?.outcome).toBe("ok")
    // The render ends at the configured 3 s deadline, not the 5 s default.
    expect(render?.outcome).toBe("timeout")
    expect(render?.durationMs).toBeLessThan(4_000)
    // Module loading has its own deadline and takes 3-5 s on shared Windows runners, so the bound
    // covers what follows it: the render deadline plus killing the child and answering.
    expect(elapsed - (load?.durationMs ?? 0)).toBeLessThan(5_000)
    expect(children).toHaveLength(1)
    expect(children[0]?.killed).toBe(true)

    const recovered = await fetch(markdownUrl(runtime.url, "semantic"))
    expect(recovered.status).toBe(200)
    expect(await recovered.text()).toContain("# SSR fixture report")
    expect(children).toHaveLength(2)
  }, 60_000)

  it("disposes module-level scheduled work when its command completes", async () => {
    const children: ChildProcess[] = []
    const runtime = await startFixtureServer(
      ["scheduled-work"],
      { renderLoadTimeoutMs: SCHEDULED_WORK_LOAD_TIMEOUT_MS },
      { markdownRendererOptions: { childFactory: recordingChildFactory(children) } }
    )
    await runtime.runtime.ensureSession("scheduled-work", "/show/scheduled-work/")

    const first = await fetch(markdownUrl(runtime.url, "scheduled-work"))
    const firstMarkdown = await first.text()
    expect(first.status, firstMarkdown).toBe(200)
    expect(first.headers.get("x-avibe-render-cache")).toBe("miss")
    expect(firstMarkdown).toContain("# Scheduled work fixture")
    expect(firstMarkdown).toContain("Deferred callbacks: none")
    expect(children).toHaveLength(1)

    await new Promise((resolveWait) => setTimeout(
      resolveWait,
      SCHEDULED_WORK_INTERVAL_DELAY_MS + 350
    ))
    const nextStarted = performance.now()
    const next = await fetch(markdownUrl(runtime.url, "scheduled-work"), {
      headers: { "x-vibe-show-target": "/?request=2" }
    })
    const nextMarkdown = await next.text()
    expect(next.status, nextMarkdown).toBe(200)
    expect(next.headers.get("x-avibe-render-cache")).toBe("miss")
    expect(nextMarkdown).toContain("Deferred callbacks: none")
    expect(performance.now() - nextStarted).toBeLessThan(DEFAULT_MARKDOWN_LOAD_TIMEOUT_MS)
    expect(children).toHaveLength(1)
  }, 90_000)

  it("propagates caller disconnect, kills the child, and respawns on the next render", async () => {
    const children: ChildProcess[] = []
    const runtime = await startFixtureServer(
      ["hung-load", "semantic"],
      { renderLoadTimeoutMs: 30_000 },
      { markdownRendererOptions: { childFactory: recordingChildFactory(children) } }
    )
    await runtime.runtime.ensureSession("hung-load", "/show/hung-load/")
    await runtime.runtime.ensureSession("semantic", "/show/semantic/")

    await new Promise<void>((resolveDisconnect) => {
      const request = httpGet(markdownUrl(runtime.url, "hung-load"), { headers: transport })
      request.on("error", () => undefined)
      request.once("close", resolveDisconnect)
      setTimeout(() => request.destroy(), 200).unref?.()
    })
    await vi.waitFor(() => expect(children[0]?.killed).toBe(true))

    const recovered = await fetch(markdownUrl(runtime.url, "semantic"))
    expect(recovered.status).toBe(200)
    expect(await recovered.text()).toContain("# SSR fixture report")
    expect(children).toHaveLength(2)
  }, 60_000)

  it("invalidates on workspace change and clears session entries on suspend", async () => {
    const runtime = await startFixtureServer(["semantic"])
    const url = markdownUrl(runtime.url, "semantic")
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("miss")
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("hit")

    const pagePath = join(runtime.workspaceRoot, "semantic", "src", "pages", "index.tsx")
    const watcher = runtime.runtime.getSession("semantic")?.vite?.watcher
    expect(watcher).toBeDefined()
    const watcherChange = new Promise<void>((resolveChange) => {
      const targetSuffix = join("src", "pages", "index.tsx")
      const listener = (changedPath: string) => {
        if (!changedPath.endsWith(targetSuffix)) return
        watcher?.off("change", listener)
        resolveChange()
      }
      watcher?.on("change", listener)
    })
    const original = await readFile(pagePath, "utf8")
    await writeFile(pagePath, original.replace(
      "The initial React tree is semantic.",
      "The initial React tree changed on disk."
    ))
    await watcherChange

    const changed = await fetch(url)
    expect(changed.status, await changed.clone().text()).toBe(200)
    expect(changed.headers.get("x-avibe-render-cache")).toBe("miss")
    expect(await changed.text()).toContain("The initial React tree changed on disk.")
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("hit")

    const suspended = await fetch(`${runtime.url}/sessions/semantic/suspend`, { method: "POST" })
    expect(suspended.status).toBe(200)
    const afterSuspend = await fetch(url)
    expect(afterSuspend.status).toBe(200)
    expect(afterSuspend.headers.get("x-avibe-render-cache")).toBe("miss")
  }, 60_000)

  it("invalidates cached Markdown on root data/ writes without re-warming Vite and refuses SSR imports from data/", async () => {
    const runtime = await startFixtureServer(["semantic"])
    const workspace = join(runtime.workspaceRoot, "semantic")
    const dataDir = join(workspace, "data")
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, "status.json"), JSON.stringify({ note: "alpha-record" }))

    const url = markdownUrl(runtime.url, "semantic")
    const first = await fetch(url)
    expect(first.status, await first.clone().text()).toBe(200)
    expect(first.headers.get("x-avibe-render-cache")).toBe("miss")
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("hit")
    const viteBefore = runtime.runtime.getSession("semantic")?.vite
    expect(viteBefore).toBeDefined()

    await writeFile(join(dataDir, "status.json"), JSON.stringify({ note: "beta-record" }))

    const updated = await fetch(url)
    expect(updated.status, await updated.clone().text()).toBe(200)
    expect(updated.headers.get("x-avibe-render-cache")).toBe("miss")
    expect(runtime.runtime.getSession("semantic")?.vite).toBe(viteBefore)

    // Importing workspace-root data/ in SSR Markdown must be refused by the workspace boundary.
    await writeFile(
      join(workspace, "src", "pages", "index.tsx"),
      [
        'import status from "../../data/status.json"',
        "export default function Page() {",
        "  return <main><h1>Status</h1><p>{status.note}</p></main>",
        "}",
        ""
      ].join("\n")
    )
    const denied = await fetch(url)
    expect(denied.status).toBe(502)
    expect(await denied.text()).not.toContain("beta-record")
  }, 60_000)

  it("uses the 30-second TTL as a backstop without extending it on hits", async () => {
    const runtime = await startFixtureServer(["semantic"], { renderCacheTtlMs: 40 })
    const url = markdownUrl(runtime.url, "semantic")
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("miss")
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("hit")
    await new Promise((resolveWait) => setTimeout(resolveWait, 60))
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("miss")
  }, 60_000)

  it("clears the session cache and worker state when the runtime prunes it as idle", async () => {
    const runtime = await startFixtureServer(["semantic"], { idleTtlMs: 50 })
    const url = markdownUrl(runtime.url, "semantic")
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("miss")
    expect((await fetch(url)).headers.get("x-avibe-render-cache")).toBe("hit")

    const session = runtime.runtime.getSession("semantic")
    expect(session).toBeDefined()
    session!.lastAccessedAt = new Date(Date.now() - 1_000)
    expect(await runtime.runtime.pruneIdleSessions()).toMatchObject([{
      sessionId: "semantic",
      state: "idle"
    }])

    const afterPrune = await fetch(url)
    expect(afterPrune.status).toBe(200)
    expect(afterPrune.headers.get("x-avibe-render-cache")).toBe("miss")
  }, 60_000)
})

type FakeWorkerHooks = {
  load?(sessionId: string, vite: ViteDevServer): Promise<void>
  render?(
    sessionId: string,
    location: Parameters<SsrMarkdownWorker["renderMarkdown"]>[1]
  ): Promise<string>
  convert?(
    sessionId: string,
    html: string,
    options: Parameters<SsrMarkdownWorker["renderMarkdown"]>[2]
  ): Promise<ReturnType<typeof convertSsrRenderedHtmlToMarkdown>>
}

class FakeSsrWorker implements SsrMarkdownWorker {
  readonly loadCalls: string[] = []
  readonly renderCalls: Array<{ sessionId: string, pathname: string }> = []
  readonly convertCalls: string[] = []
  readonly invalidations: string[] = []
  terminateCount = 0

  constructor(private readonly hooks: FakeWorkerHooks = {}) {}

  async load(sessionId: string, vite: ViteDevServer): Promise<void> {
    this.loadCalls.push(sessionId)
    await this.hooks.load?.(sessionId, vite)
  }

  renderMarkdown(
    sessionId: string,
    location: Parameters<SsrMarkdownWorker["renderMarkdown"]>[1],
    options: Parameters<SsrMarkdownWorker["renderMarkdown"]>[2],
    onPhase?: Parameters<SsrMarkdownWorker["renderMarkdown"]>[3]
  ): ReturnType<SsrMarkdownWorker["renderMarkdown"]> {
    this.renderCalls.push({ sessionId, pathname: location.pathname })
    let phaseSettled = false
    let resolvePostRenderStarted!: () => void
    let rejectPostRenderStarted!: (error: Error) => void
    const postRenderStarted = new Promise<void>((resolvePromise, rejectPromise) => {
      resolvePostRenderStarted = resolvePromise
      rejectPostRenderStarted = rejectPromise
    })
    const result = (async () => {
      let html: string
      try {
        html = this.hooks.render
          ? await this.hooks.render(sessionId, location)
          : `<h1>${sessionId}:${location.pathname}</h1><p>${location.search || "no query"}</p>`
      } catch (error) {
        phaseSettled = true
        rejectPostRenderStarted(error instanceof Error ? error : new Error(String(error)))
        throw error
      }
      onPhase?.("cleanup")
      phaseSettled = true
      resolvePostRenderStarted()
      onPhase?.("conversion")
      this.convertCalls.push(sessionId)
      const converted = this.hooks.convert
        ? await this.hooks.convert(sessionId, html, options)
        : convertSsrRenderedHtmlToMarkdown(html, options)
      return { markdown: converted.markdown }
    })()
    void result.catch((error) => {
      if (phaseSettled) return
      phaseSettled = true
      rejectPostRenderStarted(error instanceof Error ? error : new Error(String(error)))
    })
    return { conversionStarted: postRenderStarted, result }
  }

  async invalidateSession(sessionId: string): Promise<void> {
    this.invalidations.push(sessionId)
  }

  async terminate(): Promise<void> {
    this.terminateCount += 1
  }

  async close(): Promise<void> {}
}

class StubFingerprinter implements WorkspaceFingerprinter {
  readonly versions = new Map<string, string>()
  readonly invalidations: string[] = []

  async fingerprint(sessionId: string): Promise<string> {
    return this.versions.get(sessionId) ?? "workspace-v1"
  }

  invalidateSession(sessionId: string): void {
    this.invalidations.push(sessionId)
  }

  clear(): void {}
}

async function rendererHarness(options: {
  worker?: FakeSsrWorker
  fingerprinter?: StubFingerprinter
  now?: () => number
  cacheEntriesPerSession?: number
  cacheEntriesGlobal?: number
  cacheTtlMs?: number
  loadTimeoutMs?: number
  reactTimeoutMs?: number
  conversionTimeoutMs?: number
} = {}) {
  const workspace = await mkdtemp(join(tmpdir(), "avibe-show-renderer-unit-"))
  const watcher = new EventEmitter()
  const vite = { watcher } as unknown as ViteDevServer
  const worker = options.worker ?? new FakeSsrWorker()
  const fingerprinter = options.fingerprinter ?? new StubFingerprinter()
  const renderer = createMarkdownRenderer({
    worker,
    workspaceFingerprinter: fingerprinter,
    now: options.now,
    cacheEntriesPerSession: options.cacheEntriesPerSession,
    cacheEntriesGlobal: options.cacheEntriesGlobal,
    cacheTtlMs: options.cacheTtlMs,
    loadTimeoutMs: options.loadTimeoutMs,
    reactTimeoutMs: options.reactTimeoutMs,
    conversionTimeoutMs: options.conversionTimeoutMs,
    cacheMaintenanceIntervalMs: 10
  })
  cleanups.push(async () => {
    await renderer.close()
    await rm(workspace, { recursive: true, force: true })
  })

  const request = (
    sessionId: string,
    target: string,
    signal?: AbortSignal
  ): MarkdownRenderRequest => ({
    sessionId,
    context: "private",
    basePath: `/show/${sessionId}/`,
    target,
    workspace,
    signal,
    async prepare() {
      return {
        vite,
        internalBasePath: `/show/${sessionId}/`,
        origin: "http://127.0.0.1:4010"
      }
    }
  })
  return { renderer, request, worker, fingerprinter, watcher, vite, workspace }
}

describe("SSR Markdown orchestrator", () => {
  it("enforces per-session and global LRU caps", async () => {
    const perSession = await rendererHarness({ cacheEntriesPerSession: 2, cacheEntriesGlobal: 10 })
    expect((await perSession.renderer.render(perSession.request("one", "/a"))).cache).toBe("miss")
    expect((await perSession.renderer.render(perSession.request("one", "/b"))).cache).toBe("miss")
    expect((await perSession.renderer.render(perSession.request("one", "/a"))).cache).toBe("hit")
    expect((await perSession.renderer.render(perSession.request("one", "/c"))).cache).toBe("miss")
    expect((await perSession.renderer.render(perSession.request("one", "/b"))).cache).toBe("miss")

    const global = await rendererHarness({ cacheEntriesPerSession: 10, cacheEntriesGlobal: 2 })
    await global.renderer.render(global.request("one", "/"))
    await global.renderer.render(global.request("two", "/"))
    await global.renderer.render(global.request("three", "/"))
    expect((await global.renderer.render(global.request("one", "/"))).cache).toBe("miss")
  })

  it("uses fingerprint recomputation and watcher events as independent invalidation signals", async () => {
    const harness = await rendererHarness()
    const invalidateModuleValidation = vi.fn()
    registerSsrModuleValidationInvalidator(harness.vite, invalidateModuleValidation)
    expect((await harness.renderer.render(harness.request("page", "/"))).cache).toBe("miss")
    expect((await harness.renderer.render(harness.request("page", "/"))).cache).toBe("hit")

    harness.fingerprinter.versions.set("page", "workspace-v2")
    expect((await harness.renderer.render(harness.request("page", "/"))).cache).toBe("miss")
    expect(harness.worker.invalidations).toContain("page")
    expect(invalidateModuleValidation).toHaveBeenCalledTimes(1)

    const priorInvalidations = harness.worker.invalidations.length
    const priorValidationInvalidations = invalidateModuleValidation.mock.calls.length
    harness.watcher.emit("change", join(dirname(harness.workspace), "dependency", "index.js"))
    expect(invalidateModuleValidation).toHaveBeenCalledTimes(
      priorValidationInvalidations + 1
    )
    expect((await harness.renderer.render(harness.request("page", "/"))).cache).toBe("hit")

    harness.watcher.emit("change", join(harness.workspace, "src", "page.tsx"))
    await vi.waitFor(() => {
      expect(harness.worker.invalidations.length).toBeGreaterThan(priorInvalidations)
    })
    expect(invalidateModuleValidation.mock.calls.length).toBeGreaterThan(
      priorValidationInvalidations
    )
    expect((await harness.renderer.render(harness.request("page", "/"))).cache).toBe("miss")
  })

  it.each(["load", "render", "conversion"] as const)(
    "hard-stops a hung %s phase with its independent deadline",
    async (phase) => {
      const never = new Promise<never>(() => undefined)
      const worker = new FakeSsrWorker({
        ...(phase === "load" ? { load: async () => await never } : {}),
        ...(phase === "render" ? { render: async () => await never } : {}),
        ...(phase === "conversion" ? { convert: async () => await never } : {})
      })
      const harness = await rendererHarness({
        worker,
        loadTimeoutMs: 25,
        reactTimeoutMs: 25,
        conversionTimeoutMs: 25
      })

      await expect(harness.renderer.render(harness.request("page", "/"))).rejects.toMatchObject({
        code: "render_timeout",
        status: 504
      })
      expect(worker.terminateCount).toBe(1)
    }
  )

  it("does not charge queue wait against a render's phase budgets", async () => {
    let releaseSlow!: () => void
    const slow = new Promise<void>((resolveSlow) => {
      releaseSlow = resolveSlow
    })
    const worker = new FakeSsrWorker({
      render: async (_sessionId, location) => {
        if (location.pathname === "/slow") await slow
        return `<h1>${location.pathname}</h1>`
      }
    })
    const harness = await rendererHarness({
      worker,
      loadTimeoutMs: 20,
      reactTimeoutMs: 200,
      conversionTimeoutMs: 20
    })

    const first = harness.renderer.render(harness.request("page", "/slow"))
    await vi.waitFor(() => expect(worker.renderCalls).toHaveLength(1))
    const queued = harness.renderer.render(harness.request("page", "/fast"))
    await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    releaseSlow()

    expect((await first).cache).toBe("miss")
    expect((await queued).cache).toBe("miss")
  })

  it("terminates active worker work when the request signal is cancelled", async () => {
    const never = new Promise<never>(() => undefined)
    const worker = new FakeSsrWorker({ render: async () => await never })
    const harness = await rendererHarness({ worker })
    const controller = new AbortController()
    const pending = harness.renderer.render(harness.request("page", "/", controller.signal))
    await vi.waitFor(() => expect(worker.renderCalls).toHaveLength(1))

    controller.abort(new DOMException("caller left", "AbortError"))

    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(worker.terminateCount).toBe(1)
    expect(worker.convertCalls).toHaveLength(0)
  })

  it("keeps Playwright absent from package and lockfile dependencies", async () => {
    const packageJson = JSON.parse(await readFile(join(sourceDirectory, "..", "package.json"), "utf8"))
    const lockfile = JSON.parse(await readFile(join(dependencyRoot, "package-lock.json"), "utf8"))
    expect(packageJson.dependencies?.["playwright-core"]).toBeUndefined()
    expect(lockfile.packages?.["node_modules/playwright-core"]).toBeUndefined()

    const browserCache = join(await mkdtemp(join(tmpdir(), "avibe-show-no-browser-cache-")), "cache")
    cleanups.push(async () => rm(dirname(browserCache), { recursive: true, force: true }))
    await expect(access(browserCache)).rejects.toMatchObject({ code: "ENOENT" })
  })
})

it("keeps the public error type stable", () => {
  const error = new MarkdownRenderError("render_failed", 502, "failed")
  expect(error).toMatchObject({ code: "render_failed", status: 502 })
})
