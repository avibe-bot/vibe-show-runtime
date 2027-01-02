import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import WebSocket from "ws"

import { startShowRuntimeServer } from "./server.js"
import { steadySocketPlugin, steadySocketScript } from "./steady-socket.js"

type Listener = (event: unknown) => void

class FakeSocket {
  static all: FakeSocket[] = []
  static opens = true
  readyState = 0
  sent: string[] = []
  private kept = new Map<string, Listener[]>()
  constructor(readonly url: string, readonly protocol: string) {
    FakeSocket.all.push(this)
    const opens = FakeSocket.opens
    setTimeout(() => (opens ? this.open() : this.end()), 0)
  }
  addEventListener(kind: string, listener: Listener) { this.kept.set(kind, [...(this.kept.get(kind) ?? []), listener]) }
  private tell(kind: string, event: unknown) { for (const listener of this.kept.get(kind) ?? []) listener(event) }
  open() { this.readyState = 1; this.tell("open", {}) }
  end() { this.readyState = 3; this.tell("close", {}) }
  message(data: string) { this.tell("message", { data }) }
  send(data: string) { this.sent.push(data) }
  close() { this.end() }
}

describe("the page's half: a socket that survives a lost line", () => {
  const reload = vi.fn()
  const asked = vi.fn()
  let events: EventTarget
  let visible = "visible"
  let page: { __avibeShowSource?: { url: string; stamp: string } }
  const answer = (stamp: string, token = "new") => asked.mockImplementation(async () => new Response(`const source = "avibe-show-source:${stamp}:${token}"`))

  const open = async () => {
    const documentEvents = new EventTarget()
    const document = {
      get visibilityState() { return visible },
      addEventListener: documentEvents.addEventListener.bind(documentEvents),
      removeEventListener: documentEvents.removeEventListener.bind(documentEvents),
      wake: () => documentEvents.dispatchEvent(new Event("visibilitychange"))
    }
    const make = new Function(
      "window", "document", "location", "WebSocket", "fetch", "addEventListener", "removeEventListener",
      `${steadySocketScript()}\nreturn showSocket`
    )(page, document, { reload }, FakeSocket, asked, events.addEventListener.bind(events), events.removeEventListener.bind(events))
    const socket = make("wss://home.example/show/a/__vite_hmr?token=old", "vite-hmr")
    const heard: string[] = []
    const closed = vi.fn()
    socket.addEventListener("message", (event: { data: string }) => heard.push(event.data))
    socket.addEventListener("close", closed)
    await vi.advanceTimersByTimeAsync(0)
    return { socket, heard, closed, document }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    FakeSocket.all = []
    FakeSocket.opens = true
    visible = "visible"
    events = new EventTarget()
    page = { __avibeShowSource: { url: "https://home.example/show/a/@id/x", stamp: "aa" } }
    reload.mockReset()
    asked.mockReset()
    answer("aa")
  })
  afterEach(() => vi.useRealTimers())

  it("goes on where it was when the source is the same, and says nothing to Vite", async () => {
    const { socket, heard, closed } = await open()
    FakeSocket.all[0].end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeSocket.all.map(({ url }) => new URL(url).searchParams.get("token"))).toEqual(["old", "new"])
    FakeSocket.all[1].message("an update")
    socket.send("ping")
    expect(heard).toEqual(["an update"])
    expect(FakeSocket.all[1].sent).toEqual(["ping"])
    expect(socket.readyState).toBe(1)
    expect(closed).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    // And a second time.
    FakeSocket.all[1].end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(FakeSocket.all).toHaveLength(3)
    expect(reload).not.toHaveBeenCalled()
  })

  it("loads the page anew when the source has changed meanwhile", async () => {
    await open()
    answer("bb")
    FakeSocket.all[0].end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("does not when the change had reached the page before the line was lost", async () => {
    await open()
    page.__avibeShowSource!.stamp = "bb"
    answer("bb")
    FakeSocket.all[0].end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reload).not.toHaveBeenCalled()
  })

  it("loads anew for a change between the question and the open socket", async () => {
    await open()
    asked.mockImplementationOnce(async () => new Response('"avibe-show-source:aa:new"'))
    answer("bb")
    FakeSocket.all[0].end()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("waits as long as nobody answers, and loads anew when the page itself is refused", async () => {
    await open()
    asked.mockImplementation(async () => { throw new TypeError("offline") })
    FakeSocket.all[0].end()
    await vi.advanceTimersByTimeAsync(60_000)
    asked.mockImplementation(async () => new Response("", { status: 503 }))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(reload).not.toHaveBeenCalled()
    asked.mockImplementation(async () => new Response("", { status: 403 }))
    await vi.advanceTimersByTimeAsync(20_000)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("asks nothing while the page is in the background, and at once when it is looked at again", async () => {
    const { document } = await open()
    visible = "hidden"
    FakeSocket.all[0].end()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(asked).not.toHaveBeenCalled()
    visible = "visible"
    document.wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(asked).toHaveBeenCalled()
  })

  it("tries again when the source is the same and the socket does not open", async () => {
    await open()
    FakeSocket.opens = false
    FakeSocket.all[0].end()
    await vi.advanceTimersByTimeAsync(10_000)
    FakeSocket.opens = true
    await vi.advanceTimersByTimeAsync(20_000)
    expect(FakeSocket.all.at(-1)!.readyState).toBe(1)
    expect(reload).not.toHaveBeenCalled()
  })

  it("leaves it to Vite when the first socket never opens, and on a page without a stamp", async () => {
    FakeSocket.opens = false
    const never = await open()
    expect(never.closed).toHaveBeenCalledTimes(1)
    FakeSocket.opens = true
    page = {}
    const bare = await open()
    FakeSocket.all.at(-1)!.end()
    expect(bare.closed).toHaveBeenCalledTimes(1)
    expect(asked).not.toHaveBeenCalled()
  })
})

it("fits the installed Vite: both sockets of its client, and not its ping", async () => {
  const client = join(dirname(createRequire(import.meta.url).resolve("vite/package.json")), "dist/client/client.mjs")
  const code = await readFile(client, "utf8")
  const plugin = steadySocketPlugin() as unknown as { transform(code: string, id: string): { code: string } | null }
  const made = plugin.transform(code, client)!.code
  expect(made.match(/=> showSocket\(`\$\{socketProtocol\}/g)).toHaveLength(2)
  expect(made).toContain('new WebSocket(socketUrl, "vite-ping")')
  expect(plugin.transform(code, "/workspace/src/main.tsx")).toBeNull()
})

describe("the server's half: the stamp of the source", () => {
  let temp: string
  let server: Awaited<ReturnType<typeof startShowRuntimeServer>> | undefined
  beforeEach(async () => { temp = await mkdtemp(join(tmpdir(), "steady-")) })
  afterEach(async () => {
    await server?.close()
    server = undefined
    await rm(temp, { recursive: true, force: true })
  })

  it("is the same after a restart, another after an edit, and told to the open page", { timeout: 90_000 }, async () => {
    const root = join(temp, "workspaces", "test")
    await mkdir(join(root, "src"), { recursive: true })
    await writeFile(join(root, "index.html"), '<div id="root"></div><script type="module" src="/src/main.tsx"></script>')
    const main = join(root, "src/main.tsx")
    await writeFile(main, 'document.title = "one"')
    const start = async () => {
      server = await startShowRuntimeServer({ workspaceRoot: join(temp, "workspaces"), dependencyRoot: join(import.meta.dirname, "../../.."), cacheRoot: join(temp, "cache") })
    }
    const get = async (path: string) => (await fetch(`${server!.url}/sessions/test/app/${path}`, { headers: server!.transportHeaders() })).text()
    const ask = async () => /avibe-show-source:([0-9a-f]+):([\w-]+)/.exec(await get("@id/__x00__virtual:avibe-show-hmr-transition-client"))!

    await start()
    await get("")
    const [, first, token] = await ask()
    const client = await get("@vite/client")
    expect(client).toContain(`const wsToken = "${token}"`)
    expect(client).toContain("function showSocket(")
    expect((await ask())[1]).toBe(first)

    await server!.close()
    await start()
    const [, again, other] = await ask()
    expect(again).toBe(first)
    expect(other).not.toBe(token)

    await get("src/main.tsx")
    const vite = server!.runtime.getSession("test")!.vite!
    const told: unknown[] = []
    const ws = new WebSocket(`${server!.url.replace("http:", "ws:")}${vite.config.base}__vite_hmr?token=${other}`, "vite-hmr", { headers: server!.transportHeaders() })
    ws.addEventListener("message", (event) => told.push(JSON.parse(String(event.data))))
    await expect.poll(() => told).toContainEqual({ type: "connected" })
    await writeFile(main, 'document.title = "two"')
    const changed = (await ask())[1]
    expect(changed).not.toBe(first)
    await expect.poll(() => told, { timeout: 8_000 }).toContainEqual({ type: "custom", event: "avibe:show-source", data: { stamp: changed } })
    ws.close()
  })
})
