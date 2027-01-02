import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { lstat, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, sep } from "node:path"
import type { Plugin, ServerOptions, ViteDevServer } from "vite"

// An entry in Vite's public index is not an HMR event. With watch:null, Vite
// still takes the index at startup but only updates it on watcher add/unlink.
// Isolate those notifications from real events, including concurrent saves.
const indexing = new AsyncLocalStorage<boolean>()
export const publicIndexPlugin: Plugin = {
  name: "avibe-public-index",
  enforce: "pre",
  hotUpdate: { order: "pre", handler() { if (indexing.getStore()) return [] } }
}

export const hotUpdateEnvironments: ServerOptions["hotUpdateEnvironments"] = async (server, update) => {
  // Vite also broadcasts HTML changes with *no* matching modules.
  if (!indexing.getStore()) await Promise.all(Object.values(server.environments).map(update))
}

function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex")

export function observePublicAssets(vite: ViteDevServer, workspace: string) {
  const root = join(workspace, "public")
  const served = new Map<string, string | undefined>()
  // A public asset explicitly loaded as code (including API or ?raw) is a
  // compiler input, unlike a browser's plain script, image or fetch.
  const inputs = new Map<string, string | undefined>()
  const indexed = new Map<string, boolean>()
  let closed = false

  async function identity(path: string) {
    try {
      const target = await realpath(path)
      if (!inside(root, target)) return
      const s = await lstat(target, { bigint: true })
      if (s.isFile()) return digest(`${target}:${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`)
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
    }
  }

  async function register(path: string, exists: boolean) {
    if (closed || !vite.config.publicDir || (indexed.get(path) ?? false) === exists) return
    indexed.set(path, exists)
    const file = join(vite.config.publicDir, relative(root, path))
    indexing.run(true, () => vite.watcher.emit(exists ? "add" : "unlink", file))
    // Vite applies its index update after its watchChange hooks settle.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  async function request(pathname: string) {
    const path = join(root, pathname)
    if (!inside(root, path)) return
    const stamp = await identity(path)
    if (!served.has(path)) served.set(path, stamp)
    await register(path, stamp !== undefined)
    return stamp
  }

  async function input(pathname: string, resolveOnly = false) {
    const path = join(root, pathname)
    if (indexing.getStore() || !inside(root, path) || inputs.has(path)) return
    const stamp = await identity(path)
    if (resolveOnly && stamp === undefined) return
    inputs.set(path, stamp)
    if (stamp) await register(path, true)
  }

  async function check(background: boolean) {
    for (const [path, stamp] of inputs) if (await identity(path) !== stamp) return false
    if (background) {
      const ids: string[] = []
      for (const [path, stamp] of served) {
        if (closed) return false
        const current = await identity(path)
        if (current === stamp) continue
        served.set(path, current) // remember misses across delete/recreate
        await register(path, current !== undefined)
        ids.push(digest(`/${relative(root, path).split(sep).join("/")}`))
      }
      if (!closed && ids.length) vite.ws.send("avibe:public-change", { ids })
    }
    return true
  }

  return { root, request, input, check, close() { closed = true } }
}
