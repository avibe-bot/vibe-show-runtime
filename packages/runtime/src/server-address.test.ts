import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import WebSocket from "ws"

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url))
const header = "x-avibe-show-transport"

it("checks the Show Page runtime address filter on each start", async () => {
  const root = await mkdtemp(join(tmpdir(), "show-address-"))
  try {
    await mkdir(join(root, "demo", "api"), { recursive: true })
    await writeFile(join(root, "demo", "index.html"), "<title>Demo</title>")
    await writeFile(join(root, "demo", "api", "check.ts"), `
      export function GET(request: Request) {
        return Response.json({ privateHeader: request.headers.has("${header}"), search: new URL(request.url).search })
      }`)
    const start = (port: string) => spawn(process.execPath, [cli, "--port", port, "--workspace-root", root])
    const old = start("0")
    old.stdin.end()
    expect((await once(old, "exit"))[0]).not.toBe(0)
    let previous = randomBytes(32).toString("hex")
    for (let round = 0; round < 2; round++) {
      const child = start("auto-v1")
      const key = randomBytes(32).toString("hex")
      const headers = { [header]: key }
      let output = ""
      const closed = once(child, "close")
      child.stderr.on("data", (chunk) => { output += chunk })
      try {
        const url = await new Promise<string>((resolve, reject) => {
          child.once("exit", () => reject(new Error("Runtime exited before ready")))
          child.stdout.on("data", (chunk) => {
            output += chunk
            const match = output.match(/listening at (http:\/\/127\.0\.0\.1:\d+)\s/)
            if (match) resolve(match[1])
          })
          child.stdin.end(key)
        })
        for (const path of ["/health", "/capabilities", "/sessions/demo/app/", "/sessions/demo/app/api/check"]) {
          expect((await fetch(url + path)).status).toBe(404)
          expect((await fetch(url + path, { headers: { [header]: previous } })).status).toBe(404)
        }
        expect((await fetch(url + "/health", { headers })).status).toBe(200)
        if (round === 0) {
          const response = await fetch(url + "/sessions/demo/app/api/check?tab=2", {
            headers: { ...headers, "x-vibe-show-base": "/show/demo/" }
          })
          expect(await response.json()).toEqual({ privateHeader: false, search: "?tab=2" })
          const socketUrl = url.replace("http:", "ws:") + "/show/demo/__vite_hmr"
          const denied = new WebSocket(socketUrl, "vite-hmr")
          await once(denied, "error")
          const allowed = new WebSocket(socketUrl, "vite-hmr", { headers })
          try {
            await once(allowed, "open")
          } finally {
            allowed.close()
          }
        }
        previous = key
      } finally {
        if (child.exitCode === null) child.kill()
        await closed
        expect(output.includes(key)).toBe(false)
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 60_000)
