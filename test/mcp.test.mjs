import { createHmac, randomBytes } from "node:crypto";
import { createServer as httpServer } from "node:http";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import ts from "typescript";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

let base = process.env.BASE_URL?.replace(/\/+$/, "");
let child;
let log = "";
const host = "127.0.0.1";
const request = (path, options) => fetch(base + path, { signal: AbortSignal.timeout(5000), ...options });

let tmp;
async function start() {
  tmp = await mkdtemp(resolve(tmpdir(), "mail-test-"));
  const config = resolve(tmp, "wrangler.jsonc");
  const flags = ["--config", config, "--persist-to", resolve(tmp, "state")];
  const env = { ...process.env, WRANGLER_SEND_METRICS: "false", CHOKIDAR_USEPOLLING: "1" };
  await writeFile(config, JSON.stringify({
    name: "mail-test", main: resolve("src/index.ts"), compatibility_date: "2025-04-01",
    d1_databases: [{ binding: "DB", database_name: "mail-local", database_id: "local-only",
      migrations_dir: resolve("migrations") }],
  }));
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", ...flags, "--force"],
    { env, stdio: ["ignore", "inherit", "inherit"] });
  const socket = createServer().listen(0, host);
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");
  base = `http://${host}:${port}`;
  child = spawn("npx", ["wrangler", "dev", ...flags, "--port", String(port), "--ip", host,
    "--var", "ALLOW_LOCAL_WEBHOOK:true"], {
    detached: true, stdio: ["ignore", "pipe", "pipe"],
    env,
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
  try { await stopGroup(); }
  finally { if (tmp) await rm(tmp, { recursive: true, force: true }); }
}
async function stopGroup() {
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

const listName = "list_mail_test_events";
async function poll(args) {
  const result = await call("tools/call", { name: listName, arguments: args });
  const payload = result.structuredContent;
  assert.deepEqual(result, { content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload, isError: false });
  return payload;
}

async function emit(key) {
  const response = await request("/test/emit-event", { method: "POST",
    headers: key === undefined ? {} : { "Idempotency-Key": key } });
  assert.equal(response.status, 200);
  const result = await response.json();
  const { event } = result;
  assert.ok(Number.isSafeInteger(event.id) && event.id > 0);
  assert.deepEqual(event, { id: event.id, subject: "假邮件：实时事件触发测试",
    marker: "DOT_EVENT_POC_V1", created_at: new Date(event.created_at).toISOString() });
  assert.equal(result.ok, true);
  assert.equal(result.eventId, "evt_" + event.id);
  assert.equal(result.marker, event.marker);
  return result;
}

async function testMissingDB() {
  const source = await readFile("src/index.ts", "utf8");
  const js = ts.transpileModule(source, { compilerOptions: {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
  } }).outputText;
  const { default: worker } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
  const fetchLocal = (path, options) => worker.fetch(new Request("http://localhost" + path, options), {});
  assert.equal((await fetchLocal("/health")).status, 200);
  const message = "D1 database binding DB is required";
  const reply = await fetchLocal("/mcp", { method: "POST",
    body: JSON.stringify(rpc("tools/call", { name: listName })) });
  assert.deepEqual((await reply.json()).error, { code: -32002, message });
  const response = await fetchLocal("/test/emit-event", { method: "POST" });
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { ok: false, error: message });
}

async function testPolling() {
  await check("empty baseline and polling preserve cursors", async () => {
    const empty = { events: [], next_after_id: 0, has_more: false };
    assert.deepEqual(await poll(), empty);
    assert.deepEqual(await poll({ after_id: 0 }), empty);
    assert.deepEqual(await poll({ after_id: 123 }), { ...empty, next_after_id: 123 });
  });
  await check("reject invalid keys before persisting", async () => {
    for (const key of [" ", "a".repeat(129)]) {
      const response = await request("/test/emit-event", { method: "POST", headers: { "Idempotency-Key": key } });
      assert.equal(response.status, 400);
    }
  });
  await check("persist without subscriptions, deduplicate retries and paginate independent clicks", async () => {
    const key = crypto.randomUUID();
    const first = await emit(key);
    assert.equal(first.deduplicated, false);
    assert.equal(first.delivered, 0);
    assert.deepEqual(first.results, []);
    assert.deepEqual(await emit(key), { ...first, deduplicated: true });
    for (const field of ["idempotencyKey", "idempotency_key"]) {
      const reply = await request("/test/emit-event", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ [field]: " " + key + " " }) });
      assert.deepEqual(await reply.json(), { ...first, deduplicated: true });
    }
    assert.deepEqual((await poll({ after_id: 0 })).events, [first.event]);
    const second = (await emit(crypto.randomUUID())).event;
    const third = (await emit()).event;
    assert.ok(first.event.id < second.id && second.id < third.id);
    const baseline = { events: [], next_after_id: third.id, has_more: false };
    assert.deepEqual(await poll(), baseline);
    const page = await poll({ after_id: 0, limit: 2 });
    assert.deepEqual(page, { events: [first.event, second], next_after_id: second.id, has_more: true });
    const last = await poll({ after_id: page.next_after_id, limit: 2 });
    assert.deepEqual(last, { ...baseline, events: [third] });
    assert.deepEqual(await poll({ after_id: last.next_after_id }), baseline);
  });
}

async function testWebhooks() {
  const name = "mail.received_test";
  const key = randomBytes(32);
  const secret = "whsec_" + key.toString("base64");
  const received = [];
  let failDelivery = false;
  const receiver = httpServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const body = JSON.parse(raw);
    received.push({ headers: req.headers, raw, body, method: req.method });
    if (failDelivery) res.statusCode = 500;
    if (req.url === "/wrong") return res.end('{"challenge":"wrong"}');
    if (req.url === "/plain") return res.end(" " + body.challenge + "\n");
    res.end(JSON.stringify({ challenge: body.challenge }));
  }).listen(0, host);
  await once(receiver, "listening");
  const url = `http://${host}:${receiver.address().port}`;
  let subscriptionId;
  function signed(index, signingKey = key) {
    const { headers, method, raw, body } = received[index];
    const id = headers["webhook-id"];
    const timestamp = headers["webhook-timestamp"];
    assert.equal(method, "POST");
    assert.equal(headers["content-type"], "application/json");
    assert.equal(headers["x-mcp-subscription-id"], subscriptionId);
    assert.ok(id);
    assert.match(timestamp, /^\d+$/);
    assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) < 30);
    const mac = createHmac("sha256", signingKey).update(`${id}.${timestamp}.${raw}`).digest("base64");
    assert.equal(headers["webhook-signature"], "v1," + mac);
    return body;
  }
  try {
    await check("reject invalid subscription parameters before verification", async () => {
      for (const overrides of [{ name: "other" }, { secret: "" }, { ttlMs: 0 }, { ttlMs: "1" },
        { url: "http://example.com" }, { url: "https://[::1]" }, { url: "https://10.0.0.1" }]) {
        const reply = await (await post(rpc("events/subscribe", { name, url, secret, ...overrides }))).json();
        assert.equal(reply.error.code, -32602);
      }
      assert.equal(received.length, 0);
    });
    await check("events/subscribe verifies signed challenge", async () => {
      const start = Date.now();
      const sub = await call("events/subscribe", { name, delivery: { url, secret } });
      subscriptionId = sub.subscriptionId;
      assert.match(subscriptionId, /^sub_[a-f0-9-]{36}$/);
      assert.deepEqual(Object.keys(sub).sort(), ["expiresAt", "subscriptionId"]);
      const created = Date.parse(sub.expiresAt) - 86400000;
      assert.ok(created >= start && created <= Date.now());
      const body = signed(0);
      assert.equal(body.type, "verification");
      assert.match(body.challenge, /^[a-f0-9-]{36}$/);
      assert.equal((await (await request("/health")).json()).activeSubscriptions, 1);
    });
    await check("events/subscribe rejects wrong challenge", async () => {
      const result = await (await post(rpc("events/subscribe", { event: name, callback: url + "/wrong", secret }))).json();
      assert.deepEqual(result.error, { code: -32001, message: "Callback verification failed" });
      assert.equal(received.length, 2);
    });
    await check("emit signed fake event", async () => {
      const token = crypto.randomUUID();
      const result = await emit(token);
      const { eventId, event } = result;
      assert.deepEqual(result, { ok: true, deduplicated: false, event, eventId, marker: "DOT_EVENT_POC_V1", delivered: 1,
        results: [{ subscriptionId, status: 200, ok: true }] });
      assert.deepEqual(await emit(token), { ...result, deduplicated: true, delivered: 0, results: [] });
      assert.equal(received.length, 3);
      assert.equal(received[2].headers["webhook-id"], eventId);
      const body = signed(2);
      assert.deepEqual(body, { eventId, name, timestamp: new Date(body.timestamp).toISOString(),
        data: { marker: "DOT_EVENT_POC_V1", subject: "假邮件：实时事件触发测试" }, cursor: null });
    });
    await check("HTTP 500 leaves the event available for polling", async () => {
      const { next_after_id } = await poll();
      failDelivery = true;
      const failed = await emit();
      failDelivery = false;
      assert.equal(failed.delivered, 0);
      assert.deepEqual(failed.results, [{ subscriptionId, status: 500, ok: false }]);
      assert.deepEqual((await poll({ after_id: next_after_id })).events, [failed.event]);
      assert.equal(received.length, 4);
    });
    await check("events/unsubscribe is idempotent and stops delivery", async () => {
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await call("events/unsubscribe", { subscriptionId }), { unsubscribed: true, subscriptionId });
      }
      assert.deepEqual((await emit()).results, []);
      assert.equal(received.length, 4);
    });
    await check("plain challenge, UTF-8 signing and expiry", async () => {
      const rawKey = randomBytes(16).toString("hex") + "测试";
      const sub = await call("events/subscribe", { event: name, delivery: { callback: url + "/plain" },
        secret: rawKey, ttlMs: 50 });
      subscriptionId = sub.subscriptionId;
      signed(4, rawKey);
      await delay(80);
      assert.deepEqual((await emit()).results, []);
      assert.equal(received.length, 5);
    });
  } finally {
    receiver.close();
    receiver.closeAllConnections();
  }
}

try {
  if (!base) {
    await check("missing DB fails explicitly", testMissingDB);
    await start();
  }
  await check("GET /", async () => {
    const response = await request("/");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /text\/html/);
    const html = await response.text();
    assert.match(html, /personal-mail-site-poc/);
    assert.match(html, /fake data/i);
    assert.match(html, /发送模拟新邮件事件 \(DOT_EVENT_POC_V1\)/);
    assert.ok(html.includes("/test/emit-event"));
  });
  await check("GET /health", async () => {
    const response = await request("/health");
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.deepEqual(health, { ok: true, service: "personal-mail-site-poc", mode: "fake-data-poc",
      storage: child ? "d1" : health.storage,
      activeSubscriptions: child ? 0 : health.activeSubscriptions });
    assert.ok(["memory", "d1"].includes(health.storage));
    assert.ok(Number.isInteger(health.activeSubscriptions));
  });
  await check("initialize and version negotiation", async () => {
    for (const protocolVersion of ["2026-07-28", "2025-03-26", "2024-11-05", "unsupported"]) {
      const result = await call("initialize", {
        protocolVersion, capabilities: {}, clientInfo: { name: "test", version: "1" },
      });
      assert.equal(result.protocolVersion, protocolVersion === "unsupported" ? "2026-07-28" : protocolVersion);
      assert.deepEqual(result.serverInfo, { name: "personal-mail-site-poc", version: "0.3.0" });
      assert.deepEqual(result.capabilities, { tools: { listChanged: false }, events: {} });
    }
  });
  await check("server/discover", async () => {
    assert.deepEqual(await call("server/discover"), {
      supportedVersions: ["2026-07-28", "2025-03-26", "2024-11-05"],
      capabilities: { tools: { listChanged: false }, events: {} },
    });
  });
  await check("events/list", async () => {
    const { events } = await call("events/list");
    assert.equal(events.length, 1);
    assert.equal(events[0].name, "mail.received_test");
    assert.deepEqual(events[0].inputSchema, { type: "object", properties: {}, additionalProperties: false });
    assert.deepEqual(events[0].payloadSchema, { type: "object",
      properties: { subject: { type: "string" }, marker: { type: "string" } },
      required: ["subject", "marker"], additionalProperties: false });
  });
  await check("notifications/initialized", async () => {
    const response = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), "");
  });
  await check("tools/list", async () => {
    const { tools } = await call("tools/list", {}, "application/json");
    assert.deepEqual(tools.map(t => t.name), ["get_mail_test", listName]);
    assert.deepEqual(tools[0].inputSchema, { type: "object", properties: {}, additionalProperties: false });
    assert.deepEqual(tools[1].inputSchema, { type: "object", properties: {
      after_id: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    }, additionalProperties: false });
    assert.equal(tools[1].annotations.readOnlyHint, true);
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
  await check("invalid polling arguments", async () => {
    for (const args of [{ after_id: -1 }, { after_id: 1.5 }, { after_id: 2 ** 53 }, { after_id: null },
      { limit: 0 }, { limit: 101 }, { limit: "2" }, { limit: 1.5 }, { extra: true }]) {
      const reply = await (await post(rpc("tools/call", { name: listName, arguments: args }))).json();
      assert.deepEqual(reply.error, { code: -32602, message: "Invalid params" });
    }
  });
  if (child) {
    await testPolling();
    await testWebhooks();
  }
  console.log(`1..${count}`);
} finally {
  await stop();
}
