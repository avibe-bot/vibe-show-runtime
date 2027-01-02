import type { Plugin, ViteDevServer } from "vite"

/** What a page was made of, per Vite server (see `observeWorkspace`). The same files give the same stamp, also after the
 *  session was evicted or the runtime was started again. Kept by the server's configuration: plugins are handed a proxy
 *  of the server, never the object itself. */
export const sourceStamps = new WeakMap<ViteDevServer["config"], string>()

/** Sent over the HMR socket when the files have changed and the open pages were told of it. */
export const SOURCE_EVENT = "avibe:show-source"

/** The line of the client module that carries the stamp, and the token a new socket needs. It is asked for again when a
 *  lost line is back. */
export function sourceLine(server: ViteDevServer | undefined): string {
  const stamp = server && sourceStamps.get(server.config)
  return stamp ? `avibe-show-source:${stamp}:${server.config.webSocketToken}` : ""
}

const CLIENT = /\/vite\/dist\/client\/client\.mjs$/
const OPENED = "new WebSocket(`${socketProtocol}"

/**
 * Vite's client takes a lost socket for a restarted server: once the server answers again it loads the page anew,
 * whatever has changed. A Show Page loses its socket whenever the line from outside is changed or a phone sleeps, and
 * then its reader loses his place and what he typed. The client gets a socket here that survives a lost line: it asks
 * whether the source has changed since the page was loaded, and only then loads the page anew.
 */
export function steadySocketPlugin(): Plugin {
  return {
    name: "avibe-show-steady-socket",
    apply: "serve",
    enforce: "pre",
    transform(code, id) {
      if (!CLIENT.test(id.split("?")[0].replaceAll("\\", "/"))) return null
      if (!code.includes(OPENED)) {
        console.error(JSON.stringify({ level: "warn", source: "show-runtime", event: "steady-socket-unavailable" }))
        return null
      }
      return { code: `${code.replaceAll(OPENED, "showSocket(`${socketProtocol}")}\n${steadySocketScript()}`, map: null }
    }
  }
}

/** Runs in the page, appended to Vite's client; `window.__avibeShowSource` is set by the HMR transition client. */
export function steadySocketScript(): string {
  return `
function showSocket(url, protocol) {
  const listeners = { open: new Set(), message: new Set(), close: new Set() };
  const say = (kind, event) => { for (const listener of [...listeners[kind]]) listener(event); };
  let socket;
  let opened = false;
  let leaving = false;
  addEventListener("beforeunload", () => { leaving = true; });
  // A navigation that was called off.
  addEventListener("focus", () => { leaving = false; });

  const attach = (next) => {
    socket = next;
    next.addEventListener("message", (event) => say("message", event));
    next.addEventListener("close", (event) => {
      if (socket !== next) return;
      // Never opened: Vite says so. No stamp on this page: Vite loads it anew, as it always did.
      if (!opened || !window.__avibeShowSource) say("close", event);
      else void comeBack();
    });
  };

  const sleep = (ms) => new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      removeEventListener("online", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    addEventListener("online", done);
  });

  const untilShown = () => document.visibilityState === "visible" ? undefined : new Promise((resolve) => {
    const look = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", look);
      resolve();
    };
    document.addEventListener("visibilitychange", look);
  });

  // The stamp of the source as it is now; "gone" when the page itself is refused, null when nobody answers.
  const ask = async () => {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 10000);
    try {
      const answer = await fetch(window.__avibeShowSource.url, { cache: "no-store", signal: stop.signal });
      const found = answer.ok && /avibe-show-source:([0-9a-f]+):([A-Za-z0-9_-]+)/.exec(await answer.text());
      if (found) return { stamp: found[1], token: found[2] };
      return answer.ok || [401, 403, 404, 410].includes(answer.status) ? "gone" : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const reopen = (token) => new Promise((resolve) => {
    const address = new URL(url);
    address.searchParams.set("token", token);
    const next = new WebSocket(address.href, protocol);
    const timer = setTimeout(() => { next.close(); resolve(false); }, 10000);
    next.addEventListener("open", () => { clearTimeout(timer); attach(next); resolve(true); }, { once: true });
    next.addEventListener("close", () => { clearTimeout(timer); resolve(false); }, { once: true });
  });

  const comeBack = async () => {
    for (let wait = 1000; ; wait = Math.min(wait * 2, 15000)) {
      await untilShown();
      if (leaving) {
        await sleep(wait);
        continue;
      }
      const now = await ask();
      if (now === "gone" || (now && now.stamp !== window.__avibeShowSource.stamp)) {
        location.reload();
        return;
      }
      if (now && await reopen(now.token)) {
        // A change between the question and the open socket was told to nobody. One that came after it is told over
        // the socket, a moment later than it can be asked for.
        const then = await ask();
        if (then && then !== "gone" && then.stamp !== window.__avibeShowSource.stamp) {
          await sleep(3000);
          if (then.stamp !== window.__avibeShowSource.stamp) location.reload();
        }
        return;
      }
      await sleep(wait);
    }
  };

  const first = new WebSocket(url, protocol);
  first.addEventListener("open", (event) => { opened = true; say("open", event); }, { once: true });
  attach(first);
  return {
    url,
    CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3,
    get readyState() { return socket.readyState; },
    addEventListener(kind, listener) { listeners[kind]?.add(listener); },
    removeEventListener(kind, listener) { listeners[kind]?.delete(listener); },
    send(data) { if (socket.readyState === 1) socket.send(data); },
    close() { const last = socket; socket = { readyState: 3 }; last.close?.(); }
  };
}
`
}
