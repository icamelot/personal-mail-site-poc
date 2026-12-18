const service = "personal-mail-site-poc";
const mail = { subject: "假邮件：每日报告测试", marker: "DOT_MAIL_POC_V1" };
const title = "Get Fake Mail Test";
const tool = {
  name: "get_mail_test",
  title,
  description: "Read-only PoC tool that returns a fixed fake email JSON payload containing marker DOT_MAIL_POC_V1. Does not access any real mailbox, network, or credentials.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: {
    title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
  },
};
const versions = ["2026-07-28", "2025-03-26", "2024-11-05"];
const capabilities = { tools: { listChanged: false }, events: {} };
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, MCP-Protocol-Version, MCP-Session-Id",
};

function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
  });
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function error(code: number, message: string, id: string | number | null = null) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

interface Env {
  DB?: D1Database;
  ALLOW_LOCAL_WEBHOOK?: string;
}

const eventData = { subject: "假邮件：实时事件触发测试", marker: "DOT_EVENT_POC_V1" };
const mailEvent = {
  name: "mail.received_test",
  title: "Fake Mail Received Test",
  description: "Read-only PoC event fired manually from the private site to test whether ChatGPT / Android Dot wakes up on MCP Events webhook delivery. Does not access any real mailbox.",
  inputSchema: tool.inputSchema,
  payloadSchema: {
    type: "object",
    properties: { subject: { type: "string" }, marker: { type: "string" } },
    required: ["subject", "marker"],
    additionalProperties: false,
  },
};

interface Subscription {
  subscriptionId: string;
  callbackUrl: string;
  secret: string;
  expiresAt: string;
}

const memory = new Map<string, Subscription>();
const ready = new WeakSet<D1Database>();

async function database({ DB }: Env) {
  if (DB && !ready.has(DB)) {
    await DB.prepare(`CREATE TABLE IF NOT EXISTS mcp_event_subscriptions (
      subscription_id TEXT PRIMARY KEY, event_name TEXT NOT NULL, callback_url TEXT NOT NULL,
      secret TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL
    )`).run();
    ready.add(DB);
  }
  return DB;
}

async function save(env: Env, sub: Subscription) {
  const db = await database(env);
  if (!db) {
    memory.set(sub.subscriptionId, sub);
    return;
  }
  await db.prepare(`INSERT OR REPLACE INTO mcp_event_subscriptions
    (subscription_id, event_name, callback_url, secret, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).bind(sub.subscriptionId, mailEvent.name, sub.callbackUrl,
      sub.secret, sub.expiresAt, new Date().toISOString()).run();
}

async function remove(env: Env, id: string) {
  const db = await database(env);
  if (!db) return memory.delete(id);
  await db.prepare("DELETE FROM mcp_event_subscriptions WHERE subscription_id = ?").bind(id).run();
}

async function activeCount(env: Env) {
  const db = await database(env);
  const now = new Date().toISOString();
  if (!db) return [...memory.values()].filter(sub => sub.expiresAt > now).length;
  return await db.prepare(`SELECT COUNT(*) AS total FROM mcp_event_subscriptions
    WHERE event_name = ? AND expires_at > ?`).bind(mailEvent.name, now).first<number>("total") ?? 0;
}

async function activeSubscriptions(env: Env) {
  const db = await database(env);
  const now = new Date().toISOString();
  if (!db) {
    for (const [id, sub] of memory) if (sub.expiresAt <= now) memory.delete(id);
    return [...memory.values()];
  }
  await db.prepare("DELETE FROM mcp_event_subscriptions WHERE expires_at <= ?").bind(now).run();
  const rows = await db.prepare(`SELECT subscription_id AS subscriptionId, callback_url AS callbackUrl,
    secret, expires_at AS expiresAt FROM mcp_event_subscriptions
    WHERE event_name = ? AND expires_at > ?`).bind(mailEvent.name, now).all<Subscription>();
  return rows.results;
}

function allowedCallback(value: unknown, env: Env): value is string {
  if (typeof value !== "string") return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password) return false;
  // URL normalizes non-decimal IPv4 and compressed IPv6 before these checks.
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (env.ALLOW_LOCAL_WEBHOOK === "true" && (host === "127.0.0.1" || host === "localhost")) {
    return url.protocol === "http:" || url.protocol === "https:";
  }
  if (url.protocol !== "https:") return false;
  // Only global unicast IPv6. Exclude transition addresses carrying embedded IPv4.
  if (host.startsWith("[")) return /^\[[23][\da-f]{3}:/.test(host) && !/^\[(2002:|2001:(0:|:))/.test(host);
  if (!host.includes(".") || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host)) return false;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return true;
  const [a, b] = host.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)));
}

async function webhook(env: Env, sub: Subscription, id: string, body: string) {
  // Recheck persisted callbacks in case local testing has since been disabled.
  if (!allowedCallback(sub.callbackUrl, env)) throw new Error("Invalid callback");
  const encoder = new TextEncoder();
  const bytes = sub.secret.startsWith("whsec_")
    ? Uint8Array.from(atob(sub.secret.slice(6)), c => c.charCodeAt(0))
    : encoder.encode(sub.secret);
  const key = await crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(`${id}.${timestamp}.${body}`));
  return fetch(sub.callbackUrl, {
    method: "POST", body, redirect: "manual", signal: AbortSignal.timeout(10000),
    headers: {
      "Content-Type": "application/json",
      "X-MCP-Subscription-Id": sub.subscriptionId,
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": "v1," + btoa(String.fromCharCode(...new Uint8Array(signature))),
    },
  });
}

async function verify(env: Env, sub: Subscription) {
  const challenge = crypto.randomUUID();
  try {
    const body = JSON.stringify({ type: "verification", challenge });
    const response = await webhook(env, sub, crypto.randomUUID(), body);
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const text = (await response.text()).trim();
    if (text === challenge) return true;
    return JSON.parse(text)?.challenge === challenge;
  } catch {
    return false;
  }
}

async function emit(env: Env) {
  const subscriptions = await activeSubscriptions(env);
  if (!subscriptions.length) {
    return json({ ok: true, delivered: 0, message: "No active subscriptions", results: [] });
  }
  const eventId = `evt_${crypto.randomUUID()}`;
  const body = JSON.stringify({
    eventId, name: mailEvent.name, timestamp: new Date().toISOString(), data: eventData, cursor: null,
  });
  const results = await Promise.all(subscriptions.map(async sub => {
    const { subscriptionId } = sub;
    try {
      const response = await webhook(env, sub, eventId, body);
      await response.body?.cancel();
      return { subscriptionId, status: response.status, ok: response.ok };
    } catch {
      return { subscriptionId, status: 0, ok: false };
    }
  }));
  return json({ ok: true, eventId, marker: eventData.marker, delivered: results.filter(r => r.ok).length, results });
}

async function dispatch(message: unknown, env: Env) {
  if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return error(-32600, "Invalid Request");
  }
  const { method, id, params = {} } = message;
  if (id !== undefined && typeof id !== "string" && typeof id !== "number") {
    return error(-32600, "Invalid Request");
  }
  if (id === undefined || method.startsWith("notifications/")) return;
  if (!object(params)) return error(-32602, "Invalid params", id);
  const success = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize":
      return success({
        protocolVersion: versions.find(v => v === params.protocolVersion) ?? versions[0],
        capabilities,
        serverInfo: { name: service, version: "0.2.0" },
      });
    case "server/discover":
      return success({ supportedVersions: versions, capabilities });
    case "ping":
      return success({});
    case "events/list":
      return success({ events: [mailEvent] });
    case "events/subscribe": {
      const delivery = object(params.delivery) ? params.delivery : {};
      const callbackUrl = delivery.url ?? delivery.callback ?? params.callback ?? params.url;
      const secret = delivery.secret ?? params.secret;
      const ttl = params.ttlMs === undefined ? 86400000 : params.ttlMs;
      if ((params.name ?? params.event) !== mailEvent.name || !allowedCallback(callbackUrl, env) ||
          typeof secret !== "string" || !secret.trim() ||
          typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0) {
        return error(-32602, "Invalid params", id);
      }
      const subscriptionId = `sub_${crypto.randomUUID()}`;
      const expiresAt = new Date(Date.now() + Math.min(ttl, 604800000)).toISOString();
      const sub = { subscriptionId, expiresAt, callbackUrl, secret };
      if (!await verify(env, sub)) return error(-32001, "Callback verification failed", id);
      await save(env, sub);
      return success({ subscriptionId, expiresAt });
    }
    case "events/unsubscribe": {
      const { subscriptionId } = params;
      if (typeof subscriptionId !== "string") return error(-32602, "Invalid params", id);
      await remove(env, subscriptionId);
      return success({ unsubscribed: true, subscriptionId });
    }
    case "tools/list":
      return success({ tools: [tool] });
    case "tools/call": {
      if (params.name !== tool.name) return error(-32602, "Unknown tool", id);
      const args = params.arguments;
      if (args !== undefined && (!object(args) || Object.keys(args).length)) {
        return error(-32602, "Invalid params", id);
      }
      return success({
        content: [{ type: "text", text: JSON.stringify(mail) }],
        structuredContent: mail,
        isError: false,
      });
    }
    default:
      return error(-32601, "Method not found", id);
  }
}

async function mcp(request: Request, env: Env) {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { ...cors, Allow: "POST, OPTIONS" } });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(error(-32700, "Parse error"), 400);
  }
  const accepted = () => new Response(null, { status: 202, headers: cors });
  if (Array.isArray(body)) {
    if (!body.length) return json(error(-32600, "Invalid Request"), 400);
    const replies = (await Promise.all(body.map(item => dispatch(item, env)))).filter(Boolean);
    return replies.length ? json(replies) : accepted();
  }
  const reply = await dispatch(body, env);
  if (!reply) return accepted();
  return json(reply, "error" in reply && reply.error.code === -32600 ? 400 : 200);
}

const home = (count: number) => `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${service}</title>
<style>
body{margin:0;background:#f3f7f6;color:#163835;font:16px/1.65 system-ui,sans-serif}
main{max-width:42rem;margin:10vh auto;padding:0 6vw}
small,code{color:#00695b;font-weight:600}
h1{font-size:clamp(1.4rem,5vw,2.6rem);line-height:1.2;overflow-wrap:anywhere}
dl{display:grid;grid-template-columns:auto 1fr;gap:1em;padding:1.4em;background:white;border-radius:1em}
dd{margin:0;text-align:right;overflow-wrap:anywhere}p[lang]{color:#45635e}
button{background:#00695b;color:white;border:0;border-radius:.6em;padding:.8em;font:inherit;cursor:pointer}
button:disabled{opacity:.6}pre{white-space:pre-wrap;overflow-wrap:anywhere}
</style>
<main><small>MCP · 只读测试 / READ ONLY</small>
<h1>${service}</h1>
<p>这是一个假数据验证项目。调用工具会返回一封固定的模拟邮件。</p>
<dl><dt>MCP 端点</dt><dd><code>POST /mcp</code></dd>
<dt>唯一只读工具</dt><dd><code>${tool.name}</code></dd>
<dt>测试标记</dt><dd><code>${mail.marker}</code></dd></dl>
<p>只读工具不连接真实邮箱，不发起外部网络请求，不读取凭据，不发送邮件。</p>
<p lang="en">Fake data only. One read-only tool returns a fixed sample.
The tool makes no outbound network calls, reads no credentials and never accesses a mailbox or sends email.</p>
<h2>MCP Events</h2>
<p><code>${mailEvent.name}</code> · 当前有效订阅数 <strong>${count}</strong></p>
<p>订阅时会保存回调地址和签名密钥。验证时发送挑战，点击下方按钮会向有效订阅发送模拟邮件事件。</p>
<button type="button">发送模拟新邮件事件 (${eventData.marker})</button>
<pre aria-live="polite"></pre>
<script>
const button = document.querySelector("button");
const output = document.querySelector("pre");
button.onclick = async () => {
  button.disabled = true;
  output.textContent = "发送中…";
  try {
    const response = await fetch("/test/emit-event", { method: "POST" });
    const result = await response.json();
    output.textContent = JSON.stringify(result, null, 2);
    if (result.ok) document.querySelector("strong").textContent = result.results.length;
  } catch {
    output.textContent = "发送失败，请稍后重试。";
  } finally {
    button.disabled = false;
  }
};
</script>
</main></html>`;

export default {
  async fetch(request: Request, env: Env = {}): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/mcp") return mcp(request, env);
    if (request.method === "POST" && path === "/test/emit-event") return emit(env);
    if (request.method === "GET" && path === "/health") {
      return json({ ok: true, service, mode: "fake-data-poc", storage: env.DB ? "d1" : "memory", activeSubscriptions: await activeCount(env) });
    }
    if (request.method === "GET" && path === "/") {
      return new Response(home(await activeCount(env)), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return new Response("Not Found", { status: 404 });
  },
};
