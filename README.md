# personal-mail-site-poc

用一个返回固定假邮件的 Cloudflare Worker，分别验证个人 ChatGPT Plus 账号能否通过 ChatGPT Sites 托管 MCP 插件，以及普通 ChatGPT、Android 个人 Dot、Dot 定时任务能否实际调用它。账号是否有相应入口和权限需要实测。

Worker 不连接真实邮箱，不发起出站网络请求，不读取、收集或保存凭据及密钥，也不发送邮件。唯一工具 `get_mail_test` 只读、无参数，每次在 `content[0].text`（JSON 字符串）和 `structuredContent`（对象）中返回相同数据。

```json
{"subject":"假邮件：每日报告测试","marker":"DOT_MAIL_POC_V1"}
```

## 本地运行

使用 Node.js 22+、npm 和 POSIX 环境（如 Linux、macOS 或 WSL）。仅开发阶段需要依赖。

```sh
npm install
npm run typecheck
npm test
npm run dev
```

默认情况下，`npm test` 自动选择空闲端口，启动本地 Wrangler，等待健康检查成功，测试后终止进程组。`npm run dev` 用于手动查看页面。另开终端，按 Wrangler 输出调整地址。

```sh
export BASE_URL=http://127.0.0.1:8787
npm test
curl -i "$BASE_URL/health"

curl -i "$BASE_URL/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'

curl -i "$BASE_URL/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -i "$BASE_URL/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'

curl -i "$BASE_URL/mcp" -H 'Content-Type: application/json' -H 'Accept: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_mail_test","arguments":{}}}'
```

设置 `BASE_URL` 时测试脚本直接请求该服务，不启动或停止 Wrangler。请使用站点根地址。受限站点可能需要平台登录，匿名请求失败不能证明工具不可用。

`GET /` 显示说明，`GET /health` 返回服务状态。`POST /mcp` 使用无状态 Streamable HTTP，支持 2025-03-26 和 2024-11-05 的初始化协商，普通调用返回 JSON，通知返回空的 202。支持 OPTIONS 预检，GET 返回 405，不提供长连接或旧版 SSE 传输。

## 绑定已有 ChatGPT Site 并私密发布

参见 [OpenAI 官方插件托管指南](https://help.openai.com/en/articles/20001547-hosting-a-plugin-with-chatgpt-sites)。先确认自己的账号可以使用 Sites 并创建插件。

1. 在 ChatGPT 中打开自己拥有的目标 Site，或先新建 Site。让 ChatGPT 或 Codex 将本项目作为该 Site 的服务端 Worker 接入，保留已有的绑定信息。若原站已有业务代码，先合并路由并检查现有功能。
2. 示例文件 `.openai/hosting.json.example` 中的 `project_id` 必须留空。仅在没有现成绑定文件时运行下方命令。打开或创建 Site 后，只能将该 Site 的真实 ID 填入本地 `.openai/hosting.json`，也可以由 ChatGPT 或 Codex 在关联已有 Site 时自动填入。拿不到真实 ID 就保持空白，不要编造或发布。
   ```sh
   cp -n .openai/hosting.json.example .openai/hosting.json
   ```
3. 确认实际绑定的 `capabilities` 包含 `"mcp"`，不配置静态站点的 `static` 字段。运行 `npm run build`，检查 `dist/server/index.js` 和 `dist/.openai/hosting.json`。真实绑定文件被 Git 忽略，若通过源码同步，在发布环境中也要确认已关联正确的 Site 并重新构建。
4. 由所有者在 ChatGPT Sites 中发布或重新发布。受众选择 **仅自己可见（Just me / Only me）**，核对后再发布。若无法确认私密范围，暂停发布。不要开启公开链接或工作区共享。
5. 查看发布生成的 Plugin 卡片，核对只有 `get_mail_test`，选择 **Install**，按提示完成 **Connect**。若已连接，直接新建对话。找不到卡片时可查看 **Plugins → Personal → Created by you**。本项目无需授权邮箱。

## 分开验证三个入口

**本地测试仅验证服务端和 MCP 协议本身，不代表普通 ChatGPT、Android Dot 或定时任务已完成验证。** 每次使用新上下文，提示词中不要提供预期标记。主页也展示了标记，单凭回复文本无法证明调用成功。

1. **普通 ChatGPT 网页或桌面端**。新建对话，选择或提及已安装的插件，输入「请实际调用 get_mail_test，不要浏览网页。原样返回工具给出的 subject 和 marker，无法调用就说明原因。」展开工具调用记录，确认工具名、主题和 `DOT_MAIL_POC_V1`。
2. **Android 个人 Dot**。使用同一账号打开个人 Dot，在独立对话中选择或提及插件，发送同一提示。检查本次调用记录和输出，单独记录是否读到 `DOT_MAIL_POC_V1`。若没有插件入口，记录客户端版本及现象。
3. **Android Dot 定时任务（Scheduled task）**。在 Dot 创建几分钟后执行的一次性任务，指定插件和上述提示，核对时区及执行时间。等待自动触发，查看该次任务的运行时间、工具调用记录及结果，确认自动执行时读到了 `DOT_MAIL_POC_V1`。手动调用和任务创建成功均不能替代自动执行证据。若只能创建周期任务，测试后关闭。

分别记录入口、执行时间、工具调用证据和结果。缺少调用记录时标为「未证实」，权限不足或功能不可用时记录具体提示。

## 安全检查

- [ ] 确认 Worker 只返回固定假数据，无邮件库、邮箱连接、出站请求或发信逻辑。
- [ ] 确认没有配置密钥、令牌、密码或真实邮件，代码不读取身份请求头，不记录请求体，不持久化数据。
- [ ] 确认没有提交环境文件、真实站点绑定或构建目录。
- [ ] 确认站点和插件均仅自己可用。Worker 本身没有鉴权，允许跨域读取假数据，访问限制依赖 Sites。不要将此配置用于真实邮件。
