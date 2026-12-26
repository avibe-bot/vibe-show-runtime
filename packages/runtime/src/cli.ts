#!/usr/bin/env node

import { resolve } from "node:path"
import { startShowRuntimeServer } from "./server.js"
import { buildVendor } from "./vendor.js"

// The parent PID at process load, captured BEFORE any async startup work. A parent's PID only
// changes when it dies (reparenting), so comparing against this later detects orphaning even
// when the parent dies during startup (before the watcher is installed).
const INITIAL_PARENT_PID = process.ppid

// How often to check whether our parent has died. Poll-based because Node exposes no portable
// parent-death signal (Linux `PR_SET_PDEATHSIG` needs a native addon); the delay only bounds
// how long an orphan lingers, so a couple of seconds is fine.
const PARENT_DEATH_POLL_MS = Number(process.env.VIBE_SHOW_RUNTIME_PARENT_DEATH_POLL_MS ?? "2000")

const command = subcommand()

if (command === "build-vendor") {
  await runBuildVendor()
} else {
  await runServer()
}

async function runBuildVendor() {
  const dependencyRoot = resolve(getArg("--dependency-root") ?? ".")
  const outDir = resolve(getArg("--out-dir") ?? "dist-vendor")
  const uiPackageName = getArg("--ui-package-name")
  const result = await buildVendor({ dependencyRoot, outDir, uiPackageName })
  console.log(`Vendor bundle written to ${result.outDir}`)
  console.log(`Manifest: ${result.manifestPath}`)
  console.log(`Bundle hash: ${result.manifest.hash}`)
  console.log(`Specifiers: ${result.manifest.specifiers.length}, output files: ${result.outputFiles.length}`)
}

async function runServer() {
  const workspaceRoot = resolve(getArg("--workspace-root") ?? ".show")
  const cacheRoot = getArg("--cache-root")
  // A numeric port is not a launch contract for this server. Older CLIs also
  // fail before binding when given this nonnumeric port selector.
  let transportKey = ""
  if (getArg("--port") === "auto-v1" && !process.stdin.isTTY) {
    for await (const chunk of process.stdin) {
      transportKey += chunk.toString("utf8")
      if (transportKey.length > 64) break
    }
  }
  if (!/^[a-f0-9]{64}$/.test(transportKey)) {
    console.error("Start Show Runtime through Avibe with a matching runtime version.")
    process.exit(1)
  }
  const port = 0
  const host = getArg("--host") ?? "127.0.0.1"
  const fallbackDelaySeconds = numberArg("--fallback-delay-seconds")
  const renderLoadTimeoutMs = positiveNumberArg("--render-load-timeout-ms")
  const renderReactTimeoutMs = positiveNumberArg("--render-react-timeout-ms")
  const renderConversionTimeoutMs = positiveNumberArg("--render-conversion-timeout-ms")
  const renderCacheTtlMs = numberArg("--render-cache-ttl-ms")
  const renderMaxOutputBytes = positiveNumberArg("--render-max-output-bytes")

  const runtime = await startShowRuntimeServer({
    workspaceRoot,
    cacheRoot: cacheRoot ? resolve(cacheRoot) : undefined,
    host,
    port,
    fallbackDelaySeconds,
    renderLoadTimeoutMs,
    renderReactTimeoutMs,
    renderConversionTimeoutMs,
    renderCacheTtlMs,
    renderMaxOutputBytes
  }, { transportKey })

  console.log(`Vibe Show Runtime listening at ${runtime.url}`)
  console.log(`Workspace root: ${workspaceRoot}`)
  if (cacheRoot) {
    console.log(`Cache root: ${resolve(cacheRoot)}`)
  }

  process.on("SIGINT", () => {
    void runtime.close().then(() => process.exit(0))
  })

  process.on("SIGTERM", () => {
    void runtime.close().then(() => process.exit(0))
  })

  watchParentDeath(() => {
    console.error("Vibe Show Runtime: parent process exited; shutting down orphaned server")
    void runtime.close().then(() => process.exit(0))
  })
}

/**
 * Exit when the process that spawned this server dies. avibe runs the runtime as a child; if
 * avibe is killed without reaping us (hard kill / crash — `atexit` does not run on SIGKILL),
 * we would otherwise linger as an orphan, keep answering on our port with stale in-memory
 * code/templates, and mutate workspaces under an outdated build (see avibe-bot/avibe#813).
 *
 * On UNIX a dead parent reparents its children to init (or, under a child subreaper, to that
 * subreaper) — either way `process.ppid` moves off the value captured at startup. We treat any
 * such change as the orphan signal (`process.ppid` is read live), which also covers a parent
 * that died during startup (ppid already changed before this runs). No-op when started directly
 * under init (no parent to outlive) or on Windows (no reparenting); opt out with
 * VIBE_SHOW_RUNTIME_DISABLE_PARENT_DEATH_EXIT. Defense-in-depth: avibe still reaps the subtree
 * on its own shutdown paths.
 */
function watchParentDeath(onOrphaned: () => void) {
  if (process.env.VIBE_SHOW_RUNTIME_DISABLE_PARENT_DEATH_EXIT) return
  if (INITIAL_PARENT_PID <= 1) return
  // The parent may already have died during startup, before we got here.
  if (process.ppid !== INITIAL_PARENT_PID) {
    onOrphaned()
    return
  }
  const timer = setInterval(() => {
    if (process.ppid !== INITIAL_PARENT_PID) {
      clearInterval(timer)
      onOrphaned()
    }
  }, Math.max(100, PARENT_DEATH_POLL_MS))
  // Don't keep the process alive solely for this poll — the HTTP server is the anchor.
  timer.unref?.()
}

function subcommand() {
  const first = process.argv[2]
  if (first && !first.startsWith("-")) {
    return first
  }
  return undefined
}

function getArg(name: string) {
  const index = process.argv.indexOf(name)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

function numberArg(name: string) {
  const raw = getArg(name)
  if (raw === undefined) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative number`)
  }
  return parsed
}

function positiveNumberArg(name: string) {
  const value = numberArg(name)
  if (value === 0) {
    throw new Error(`${name} must be greater than zero`)
  }
  return value
}
