import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

let base = process.env.BASE_URL?.replace(/\/+$/, "");
let child;
let log = "";
const host = "127.0.0.1";
const request = (path, options) => fetch(base + path, { signal: AbortSignal.timeout(5000), ...options });

async function start() {
  const socket = createServer().listen(0, host);
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");
  base = `http://${host}:${port}`;
  child = spawn("npx", ["wrangler", "dev", "--port", String(port), "--ip", host], {
    detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CHOKIDAR_USEPOLLING: process.env.CHOKIDAR_USEPOLLING ?? "1" },
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", chunk => { log = (log + chunk).slice(-4000); });
  }
  await once(child, "spawn");
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && child.exitCode === null && !child.signalCode) {
    try {
      const response = await request("/health");
      if (response.ok && (await response.json()).ok) return;
    } catch { /* Wrangler is starting. */ }
    await delay(200);
  }
  throw new Error("Wrangler did not become ready.\n" + log);
}

// npx, Wrangler and workerd share the detached process group on POSIX.
function signalGroup(signal) {
  if (!child?.pid) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return false;
  }
}
async function stop() {
  if (!signalGroup("SIGTERM")) return;
  for (let i = 0; i < 20 && signalGroup(0); i++) await delay(100);
  signalGroup("SIGKILL");
}
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, async () => { await stop(); process.exit(1); });
}

let count = 0;
async function check(name, run) {
  try {
    await run();
    console.log(`ok ${++count} - ${name}`);
  } catch (error) {
    console.error(`not ok ${count + 1} - ${name}`);
    throw error;
  }
}
const post = (body, accept = "application/json, text/event-stream") => request("/mcp", {
  method: "POST", headers: { "Content-Type": "application/json", Accept: accept },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", method, params, id });
async function call(method, params, accept) {
  const response = await post(rpc(method, params), accept);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^application\/json; charset=utf-8$/i);
  const body = await response.json();
  assert.equal(body.jsonrpc, "2.0");
  assert.equal(body.id, 1);
  assert.equal(body.error, undefined);
  return body.result;
}

try {
  if (!base) await start();
  await check("GET /", async () => {
    const response = await request("/");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/html/);
    const html = await response.text();
    assert.match(html, /personal-mail-site-poc/);
    assert.match(html, /fake data/i);
  });
  await check("GET /health", async () => {
    const response = await request("/health");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, service: "personal-mail-site-poc", mode: "fake-data-poc" });
  });
  await check("initialize and version negotiation", async () => {
    for (const protocolVersion of ["2025-03-26", "2024-11-05", "unsupported"]) {
      const result = await call("initialize", {
        protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" },
      });
      assert.equal(result.protocolVersion, protocolVersion === "unsupported" ? "2025-03-26" : protocolVersion);
      assert.deepEqual(result.serverInfo, { name: "personal-mail-site-poc", version: "0.1.0" });
      assert.deepEqual(result.capabilities.tools, { listChanged: false });
    }
  });
  await check("notifications/initialized", async () => {
    const response = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "");
  });
  await check("tools/list", async () => {
    const { tools } = await call("tools/list", {}, "application/json");
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "get_mail_test");
    assert.equal(tools[0].annotations.readOnlyHint, true);
  });
  await check("tools/call returns fake mail in both formats", async () => {
    const result = await call("tools/call", { name: "get_mail_test", arguments: {} });
    const expected = { subject: "假邮件：每日报告测试", marker: "DOT_MAIL_POC_V1" };
    assert.equal(result.isError, false);
    assert.equal(result.content[0].type, "text");
    assert.match(result.content[0].text, /DOT_MAIL_POC_V1/);
    assert.deepEqual(JSON.parse(result.content[0].text), expected);
    assert.deepEqual(result.structuredContent, expected);
  });
  await check("ping", async () => assert.deepEqual(await call("ping"), {}));
  for (const [name, body, code] of [
    ["unknown tool", rpc("tools/call", { name: "missing" }), -32602],
    ["extra argument", rpc("tools/call", { name: "get_mail_test", arguments: { extra: true } }), -32602],
    ["unknown method", rpc("missing"), -32601],
    ["invalid JSON", "{", -32700],
    ["invalid request", {}, -32600],
  ]) {
    await check(name, async () => {
      const result = await (await post(body)).json();
      assert.equal(result.jsonrpc, "2.0");
      assert.equal(result.id, body.id ?? null);
      assert.equal(result.error.code, code);
    });
  }
  await check("GET and OPTIONS /mcp", async () => {
    const get = await request("/mcp");
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST, OPTIONS");
    const options = await request("/mcp", { method: "OPTIONS" });
    assert.equal(options.status, 204);
    assert.match(options.headers.get("access-control-allow-methods"), /POST/);
  });
  console.log(`1..${count}`);
} finally {
  await stop();
}
