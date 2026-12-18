# personal-mail-site-poc

用一个返回固定假邮件的 Cloudflare Worker，分别验证个人 ChatGPT Plus 账号能否通过 ChatGPT Sites 托管 MCP 插件，以及普通 ChatGPT、Android 个人 Dot、Dot 定时任务能否实际调用它。账号是否有相应入口和权限需要实测。

Worker 不连接真实邮箱，不读取邮箱凭据，也不发送邮件。唯一工具 `get_mail_test` 只读、无参数，不发起出站请求，每次在 `content[0].text`（JSON 字符串）和 `structuredContent`（对象）中返回相同数据。

```json
{"subject":"假邮件：每日报告测试","marker":"DOT_MAIL_POC_V1"}
```

## MCP Events 模拟新邮件（v0.2.0）

按 SEP-3415 测试事件订阅与投递。通过 `POST /mcp` 调用 `events/list` 查看 `mail.received_test`，调用 `events/subscribe` 提交事件名、回调地址和签名密钥。Worker 向回调地址发送验证请求，对方须以 HTTP 2xx 原样返回挑战值（纯文本或 JSON 的 `challenge` 字段）。验证成功后返回 `subscriptionId` 和 `expiresAt`。订阅默认有效 24 小时，最长 7 天。调用 `events/unsubscribe` 并传入 `subscriptionId` 可取消订阅。

主页按钮调用 `POST /test/emit-event`，清理过期记录并向每个有效订阅发送相同事件。事件的 `data` 固定如下。

```json
{"subject":"假邮件：实时事件触发测试","marker":"DOT_EVENT_POC_V1"}
```

验证和投递均按 Standard Webhooks 对 `webhook-id.webhook-timestamp.原始请求体` 做 HMAC-SHA256 签名，不跟随重定向。回调地址和签名密钥仅用于订阅与投递，不出现在接口响应中。绑定 D1（`"d1": "DB"`）后，Worker 自动建表并保存订阅，包括明文签名密钥。未绑定时使用实例内存，重启或切换实例可能丢失订阅，仅适合本地测试。

### 在 Android Dot 验证唤醒

1. 用自己的 Plus 账号连接下方私密 Site 的插件，向 Dot 发送「请订阅这个插件的 mail.received_test 事件。收到事件后主动通知我，原样报告 data 中的 subject 和 marker。」检查订阅结果。
2. 打开私密 Site 主页，刷新确认有效订阅数增加。点击 **发送模拟新邮件事件 (DOT_EVENT_POC_V1)**，查看页面内的 JSON。若提示 `No active subscriptions`，检查订阅是否成功、是否过期及 D1 绑定。
3. 无需再发消息，观察 Dot 是否自动唤醒并报告「假邮件：实时事件触发测试」及 `DOT_EVENT_POC_V1`。记录触发时间和结果。`delivered` 只统计 HTTP 2xx 回调，不能证明 Dot 已唤醒。测试后请 Dot 取消订阅。

**本地测试验证 Worker 和 Webhook HMAC 协议。Dot 能否实际订阅并唤醒，仍需在本人的 Plus 账号上实测。**

## 本地运行

使用 Node.js 22+、npm 和 POSIX 环境（如 Linux、macOS 或 WSL）。仅开发阶段需要依赖。

```sh
npm install
npm run typecheck
npm test
npm run dev
```

默认情况下，`npm test` 自动选择空闲端口，启动本地 Wrangler，等待健康检查成功，启动本地 HTTP 接收端验证挑战、签名、投递和退订，测试后终止进程组。测试脚本仅在本地 Wrangler 中启用 `ALLOW_LOCAL_WEBHOOK=true`，允许回调至 `http://127.0.0.1` 或 `http://localhost`。`npm run dev` 用于手动查看页面。另开终端，按 Wrangler 输出调整地址。

```sh
export BASE_URL=http://127.0.0.1:8787
npm test
curl -i "$BASE_URL/health"

curl -i "$BASE_URL/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2026-07-28","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'

curl -i "$BASE_URL/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -i "$BASE_URL/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

curl -i "$BASE_URL/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_mail_test","arguments":{}}}'
```

设置 `BASE_URL` 时测试脚本直接请求该服务，不启动或停止 Wrangler，也跳过会创建订阅或触发投递的本地回调测试。请使用站点根地址。受限站点可能需要平台登录，匿名请求失败不能证明工具不可用。

`GET /` 显示说明，`GET /health` 返回服务状态、存储方式（`storage`）和有效订阅数（`activeSubscriptions`）。`POST /mcp` 使用无状态 Streamable HTTP，支持 2026-07-28（默认）、2025-03-26 和 2024-11-05 的初始化协商，普通调用返回 JSON，通知返回空的 202。支持 OPTIONS 预检，GET 返回 405，不提供长连接或旧版 SSE 传输。

## 绑定已有 ChatGPT Site 并私密发布

参见 [OpenAI 官方插件托管指南](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites)。先确认自己的账号可以使用 Sites 并创建插件。

1. 在 ChatGPT 中打开自己拥有的目标 Site，或先新建 Site。让 ChatGPT 或 Codex 将本项目作为该 Site 的服务端 Worker 接入，保留已有的绑定信息。若原站已有业务代码，先合并路由并检查现有功能。
2. 示例文件 `.openai/hosting.json.example` 中的 `project_id` 必须留空。仅在没有现成绑定文件时运行下方命令。打开或创建 Site 后，只能将该 Site 的真实 ID 填入本地 `.openai/hosting.json`，也可以由 ChatGPT 或 Codex 在关联已有 Site 时自动填入。拿不到真实 ID 就保持空白，不要编造或发布。
   ```sh
   cp -n .openai/hosting.json.example .openai/hosting.json
   ```
3. 确认实际绑定包含 `"d1": "DB"`，且 `capabilities` 包含 `"mcp"`，不配置静态站点的 `static` 字段。运行 `npm run build`，检查 `dist/server/index.js` 和 `dist/.openai/hosting.json`。真实绑定文件被 Git 忽略，若通过源码同步，在发布环境中也要确认已关联正确的 Site 并重新构建。
4. 由所有者在 ChatGPT Sites 中发布或重新发布。受众选择 **仅自己可见（Just me / Only me）**，核对后再发布。若无法确认私密范围，暂停发布。不要开启公开链接或工作区共享。
5. 查看发布生成的 Plugin 卡片，核对唯一工具为 `get_mail_test`，选择 **Install**，按提示完成 **Connect**。若已连接，直接新建对话。找不到卡片时可查看 **Plugins → Personal → Created by you**。本项目无需授权邮箱。

## 分开验证三个入口

**本地测试仅验证服务端和 MCP 协议本身，不代表普通 ChatGPT、Android Dot 或定时任务已完成验证。** 每次使用新上下文，提示词中不要提供预期标记。主页也展示了标记，单凭回复文本无法证明调用成功。

1. **普通 ChatGPT 网页或桌面端**。新建对话，选择或提及已安装的插件，输入「请实际调用 get_mail_test，不要浏览网页。原样返回工具给出的 subject 和 marker，无法调用就说明原因。」展开工具调用记录，确认工具名、主题和 `DOT_MAIL_POC_V1`。
2. **Android 个人 Dot**。使用同一账号打开个人 Dot，在独立对话中选择或提及插件，发送同一提示。检查本次调用记录和输出，单独记录是否读到 `DOT_MAIL_POC_V1`。若没有插件入口，记录客户端版本及现象。
3. **Android Dot 定时任务（Scheduled task）**。在 Dot 创建几分钟后执行的一次性任务，指定插件和上述提示，核对时区及执行时间。等待自动触发，查看该次任务的运行时间、工具调用记录及结果，确认自动执行时读到了 `DOT_MAIL_POC_V1`。手动调用和任务创建成功均不能替代自动执行证据。若只能创建周期任务，测试后关闭。

分别记录入口、执行时间、工具调用证据和结果。缺少调用记录时标为「未证实」，权限不足或功能不可用时记录具体提示。

## 安全检查

- [ ] 确认 Worker 只返回固定假数据，无邮件库、邮箱连接或发信逻辑。出站请求限于验证和投递 Webhook。
- [ ] 使用独立的测试签名密钥，限制 D1 访问权限，不提交密钥、令牌、密码或真实邮件。线上不得启用 `ALLOW_LOCAL_WEBHOOK`。回调仅使用可信的公网 HTTPS 地址，URL 检查不验证域名最终解析的 IP。
- [ ] 确认没有提交环境文件、真实站点绑定或构建目录。
- [ ] 确认站点和插件均仅自己可用。Worker 本身没有鉴权，允许跨域访问 MCP 接口，访问限制依赖 Sites。不要将此配置用于真实邮件。
