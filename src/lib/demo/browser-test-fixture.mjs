import { spawn } from "node:child_process";
import { readFile, mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Chromium real, dos pestañas del mismo origen y módulos TS servidos desde loopback.
// CDP usa pipes privados en vez de abrir un puerto de depuración.
export async function browserFixture(binary) {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    if (path === "/fixture") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<!doctype html><title>TimeTuck IndexedDB</title>");
      return;
    }
    if (!/^\/lib\/(?:[a-z-]+\/)*[a-z-]+\.ts$/.test(path)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const source = await readFile(new URL("../../" + path.slice(1), import.meta.url), "utf8");
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
      res.end(stripTypeScriptTypes(source));
    } catch { res.writeHead(404).end(); }
  });
  const profile = await mkdtemp(join(tmpdir(), "timetuck-browser-test-"));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/fixture`;
  const browser = spawn(binary, ["--headless", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-component-update", "--disable-sync", "--incognito",
    "--remote-debugging-pipe", `--user-data-dir=${profile}`, "about:blank"],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true });

  const pending = new Map();
  const events = new Map();
  let nextId = 0;
  let buffer = "";
  const send = (method, params, sessionId) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    browser.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0", error => {
      if (error) reject(error);
    });
  });
  browser.stdio[4].setEncoding("utf8").on("data", data => {
    buffer += data;
    const messages = buffer.split("\0");
    buffer = messages.pop();
    for (const raw of messages) {
      const { id, result, error, method, sessionId } = JSON.parse(raw);
      if (id) {
        const request = pending.get(id);
        pending.delete(id);
        if (error) request?.reject(new Error(error.message));
        else request?.resolve(result);
      } else {
        const key = sessionId + "/" + method;
        events.get(key)?.();
        events.delete(key);
      }
    }
  });
  browser.on("error", error => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });

  async function tab() {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    const navigate = async () => {
      const loaded = new Promise(resolve => events.set(sessionId + "/Page.loadEventFired", resolve));
      await send("Page.navigate", { url: base }, sessionId);
      await loaded;
    };
    await navigate();
    return {
      reload: navigate,
      run: async expression => {
        const { result, exceptionDetails } = await send("Runtime.evaluate", {
          expression, awaitPromise: true, returnByValue: true,
        }, sessionId);
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
    };
  }
  return {
    tab,
    close() {
      browser.kill();
      server.closeAllConnections();
      server.close();
    },
  };
}
