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
const versions = ["2025-03-26", "2024-11-05"];
const capabilities = { tools: { listChanged: false } };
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

function dispatch(message: unknown) {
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
        serverInfo: { name: service, version: "0.1.0" },
      });
    case "server/discover":
      return success({ supportedVersions: versions, capabilities });
    case "ping":
      return success({});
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

async function mcp(request: Request) {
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
    const replies = body.map(dispatch).filter(Boolean);
    return replies.length ? json(replies) : accepted();
  }
  const reply = dispatch(body);
  if (!reply) return accepted();
  return json(reply, "error" in reply && reply.error.code === -32600 ? 400 : 200);
}

const home = `<!doctype html>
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
</style>
<main><small>MCP · 只读测试 / READ ONLY</small>
<h1>${service}</h1>
<p>这是一个假数据验证项目。调用工具会返回一封固定的模拟邮件。</p>
<dl><dt>MCP 端点</dt><dd><code>POST /mcp</code></dd>
<dt>唯一只读工具</dt><dd><code>${tool.name}</code></dd>
<dt>测试标记</dt><dd><code>${mail.marker}</code></dd></dl>
<p>不连接真实邮箱，不发起外部网络请求，不读取凭据，不发送邮件。</p>
<p lang="en">Fake data only. One read-only tool returns a fixed sample.
No real mailbox access, outbound network calls, credential reads or email sending.</p>
</main></html>`;

export default {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/mcp") return mcp(request);
    if (request.method === "GET" && path === "/health") {
      return json({ ok: true, service, mode: "fake-data-poc" });
    }
    if (request.method === "GET" && path === "/") {
      return new Response(home, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return new Response("Not Found", { status: 404 });
  },
};
