# Tether API v2 契约

> 对应 `design/reqs/tether/前端设计-v2.md` §7。所有接口都需要 `Authorization: Bearer <TOKEN>`（`/api/wecom/callback` 除外）。
> 统一返回 JSON；错误 `{ error: string }` + 合适状态码。降级态一律返回 `200` + `{ ok:false, reason }`，前端据此置灰并显示原因，**不要** 500。
>
> **实现状态：全部落地。** 回归脚本 `node scripts/api-v2-check.mjs`（需 daemon 跑在 8799 / token=testtoken），当前 28/28。
> 前端交互回归 `node scripts/ui-check.mjs`，当前 23/23。
> 流式 Cursor run `node scripts/test-cursor-stream.mjs`，7/7；审批闭环 `node scripts/test-approval-loop.mjs`，7/7。

## 0.0 实时能力（生产级）

### Cursor 会话真流式
Cursor 的 `cursor-agent --print` 文本模式必须整轮结束才返回。改用：

```
cursor-agent --resume <chatId> --print --output-format stream-json --stream-partial-output --trust --force --workspace <ws> [--model <m>] [--mode plan|ask] <text>
```

事件流（实测）：`system:init` → `thinking:delta` / `thinking:completed` → `tool_call:started` / `tool_call:completed` → `assistant`（增量片段，末条为完整文本）→ `result:success|error`。

实现：`lib/cursor-run.js`
- `POST /api/sessions/:id/send` 对 **Cursor CLI** 会话立刻返回 `{ ok:true, streaming:true, runId }`（实测 28ms，不再阻塞）。
- 对 **Cursor IDE**（`origin: ide`，且非只读/acp 镜像）走 `lib/cursor-inject.js` → 扩展 `127.0.0.1:47824/inject`（SendKeys），返回 `{ ok:true, injected:true, submitted }`；默认 `submitted:false`（需本机回车），`prefs.autoSubmitInjected` 为 true 时扩展会发 Enter。

### Cursor composer 注入（扩展本地 HTTP，非 Daemon 端口）

| 端点 | 监听 | 说明 |
|------|------|------|
| `GET /health` | `127.0.0.1:47824` | `{ ok, app:'cursor', version, cursorForeground }` |
| `POST /inject` | 同上 | body `{ text, submit? }`；`Authorization: Bearer` 与 `~/.tether/hook-env.json` 的 `TETHER_TOKEN` 一致 |

环境变量：`TETHER_INJECT_PORT`（默认 47824）。诊断：`node scripts/test-inject.mjs`。
- 增量经 WS `timeline_append` 推给 `watch` 了该会话的连接；结束推 `timeline_done`。
- `GET /api/sessions/:id/stream` 在该会话有 run 时返回内存里的实时条目（`nextCursor: run:<id>:<n>`）。
- `POST /api/sessions/:id/stop` 对 Cursor 有 run 时 kill 子进程；无 run 时返回 `ok:false` + 原因（IDE 侧发起的无法中断）。

### 延迟（真实 RTT）
- `GET /api/ping` → `{ ok:true, t, serverT }`；WS 支持 `{ type:'ping', t }` → `{ type:'pong', t, serverT }`。
- 前端每 5s WS ping，用 `Date.now() - t` 算 RTT，显示在详情 `ctxbar .sync`、机器页 `#machineRtt`、设置页 `#pingText`。
- `machine.latencyMs` 改为 `null`（服务端自测永远是 0，没有意义）。

### 审批闭环
- `hooks/permission-bridge.js`（Claude PermissionRequest）输出新版 `{ hookSpecificOutput:{ hookEventName, decision:{ behavior, message } } }`。
- `hooks/cursor-permission-bridge.js`（Cursor beforeShell/MCP）输出 `{ permission, userMessage }`。
- 风险判定：`createApproval` 在未显式给 `risk` 时用 `riskFromCommand(command)` 推导（此前默认 `'mid'` 会吞掉 high）。
- 安装/自愈：`node hooks/install-hook.js` 会先清掉指向不存在文件的旧 hook 条目，再写入当前真实路径。

### 语音
- `GET /api/speech` → `{ engine: 'remote'|'local'|'none', quality }`
- `POST /api/speech` body 支持 JSON `{ dataBase64 }` 或原始 `audio/wav`；返回 `{ ok, text, engine }` 或 `{ ok:false, reason }`。
- 引擎优先级：Android 原生 `window.TetherSpeech`（SpeechRecognizer，质量高）→ 远端 `TETHER_ASR_URL`（OpenAI Whisper 兼容，质量高）→ 本机 Windows SAPI（`System.Speech`，质量低，前端会提示）。
- 浏览器端录音转 16k 单声道 WAV（`encodeWav16k`）后上传；不支持 `MediaRecorder` 的环境明确提示而不是假装。

## 0. 通用约定

- 会话 id：Claude 为裸 uuid；Cursor 为 `cursor:<projectKey>:<uuid>`。
- 「工作区」= 该会话的 `cwd`（Claude 从 jsonl 的 `cwd` 字段取；Cursor 用 `resolveCursorWorkspace(projectKey)`）。
- 所有 git 操作都 `execFile('git', [...], { cwd })`，超时 15s，Windows 上 `shell:false`。
- 写盘状态放 `tetherDataDir()`（`~/.tether/`）。

## 0.1 流式时间线（实时会话核心）

> 现状缺陷：`timeline.js` 用 `getTimeline()` 一次性读尾部 5MB，**丢弃 `thinking` 块**；前端 12s 轮询整包重渲染。结果：看不到思考过程，且非实时。
>
> 实测 transcript 结构（`~/.claude/projects/<proj>/<uuid>.jsonl`）：**每个 content block 独立一行**，字段 `{ type:'assistant', uuid, parentUuid, timestamp, message:{ id, model, content:[one block] } }`。block 类型 `thinking` / `text` / `tool_use`。`uuid` 全局唯一，`message.id` 把同一次回复的多个 block 归组。Cursor transcript 同理，`role: 'assistant'`，block 为 `text` / `tool_use`（无 thinking）。
>
> 因此可做**真流式**：tail 文件增量 → 按 block 推送 → 前端增量追加，而不是整包重刷。

### GET `/api/sessions/:id/stream?after=<cursor>&limit=`
拉增量。查询参数 **`after`** 即上一轮返回的 `nextCursor`（不透明字符串），首次可传空或不传。

**前端用法**：WebSocket 重连后（例如 `ws.onopen` 且此前已连接过），用本地保存的游标调用 `/stream?after=<cursor>&limit=200` 补拉断线期间漏掉的增量，再配合 WS `timeline_append` 继续增量更新；收到 `reset:true` 时应回退为整页 `openSession` 重建时间线。

```jsonc
{
  "sessionId": "...",
  "tool": "claude",
  "live": true,
  "state": "running",          // running|wait|idle|done|failed
  "items": [ /* 与 timeline.items 同构，新增 thinking / plan 两种 kind */ ],
  "nextCursor": "1723456789012:1234",   // "<fileMtimeMs>:<byteOffset>"，不透明字符串
  "reset": false,              // true 表示文件被截断/轮转，前端应清空重建
  "truncated": false
}
```

`items` 新增结构：

```jsonc
// 思考块（可流式：最后一条 status 可能仍是 'streaming'）
{ "kind": "thinking", "id": "uuid", "text": "...", "status": "streaming|done",
  "ts": "...", "timeLabel": "09:41:03", "durationMs": 4200, "messageId": "msg_xxx" }

// 计划卡
{ "kind": "plan", "id": "uuid", "todos": [{ "text": "...", "status": "pending|in_progress|completed" }],
  "ts": "...", "timeLabel": "..." }
```

其余 kind 不变：`user` / `agent` / `tool`。

**增量规则**
- 以 `nextCursor` 的字节偏移为准，只读偏移之后的新字节；单次最多返回 200 个 item。
- 若文件大小 < 偏移（被截断/轮转），返回 `reset:true` + 从 0 重读的完整 items。
- 末尾未写完的半行**不要**消费，偏移停在最后一个完整换行处。
- 同一 `uuid` 已推送过则不重复推（daemon 侧按 sessionId 维护 `Set<uuid>`，进程内存即可，上限 5000 条 LRU）。
- 若最近一条 `thinking` 的 `uuid` 在下一轮出现了**同 uuid 但文本变长**（部分实现会追加写），以最新为准，前端用 `id` 做 upsert。
- **Cursor run 会话**（内存中的 `cursor-agent` 流式 run）：该接口可能返回**当前 run 的全量 run items**（不仅是文件 tail 增量）；前端须按稳定 `id`（及既有 upsert 规则）去重合并，勿因重复条目而整包重刷 DOM。

### WS 事件 `timeline_append`
daemon 侧用 `fs.watch` + 300ms 防抖监听当前活跃会话的 jsonl；watch hub 另有 **3s** 轮询兜底（`fs.watch` 漏事件时最多约 3s 补齐）。有增量就广播：

```jsonc
{ "type": "timeline_append", "sessionId": "...", "items": [ ... ], "state": "running", "nextCursor": "..." }
```

同时广播 `{ "type": "session_state", "sessionId": "...", "state": "running" }`。

前端收到后：追加/upsert → 若用户已在底部则自动滚动。**不做整包重拉**。

### GET `/api/sessions/:id/timeline`（保留，改为兼容）
现有签名不变，但补上 `thinking` / `plan` 两类 item（与 stream 同构），供首屏一次性渲染。

## 1. 会话操作

### GET `/api/sessions/:id/diff`
改动文件列表 + 逐文件 hunk。

```jsonc
{
  "sessionId": "...",
  "cwd": "D:\\work\\my-project",
  "git": true,                       // 工作区是否是可识别 git 仓库
  "reason": null,                    // git:false 时的原因
  "files": [
    {
      "path": "daemon/server.js",    // 相对 cwd
      "status": "modified",          // modified|added|deleted|renamed|untracked
      "add": 42, "del": 7,
      "binary": false,
      "kept": false,                 // 是否已 git add
      "hunks": [
        {
          "header": "@@ -10,6 +10,9 @@",
          "rows": [
            { "kind": "ctx", "l": "10", "r": "10", "text": "..." },
            { "kind": "del", "l": "11", "r": "",   "text": "..." },
            { "kind": "add", "l": "",   "r": "11", "text": "..." }
          ]
        }
      ]
    }
  ],
  "totals": { "files": 3, "add": 131, "del": 15 }
}
```
- 用 `git status --porcelain=v1 -z` 取文件列表（含 untracked）。
- 用 `git diff --numstat`（含 `git diff --numstat --cached`）统计增删。
- 用 `git diff -U3 -- <path>`（untracked 用 `git diff --no-index /dev/null <path>` 或直接整文件当 add）解析 hunk。
- 单文件 hunk 上限 400 行，超出截断并置 `truncated:true`。

### POST `/api/sessions/:id/files/keep`
`{ "path": "daemon/server.js" }` → `{ ok:true, path, kept:true }`。执行 `git add -- <path>`。

### POST `/api/sessions/:id/files/undo`
`{ "path": "..." }` → `{ ok:true, path, undone:true }`。
- tracked：`git checkout -- <path>`
- untracked：删除该文件（先确认它确实在 `git status` 的 untracked 里，防目录穿越）

### POST `/api/sessions/:id/stop`
停止当前轮次 → `{ ok:true, stopped:boolean, reason?:string }`
- Claude 在线会话：向命名管道写 `{ type:'interrupt' }`（复用 `pipe-send` 的连接逻辑，抽一个 `sendInterrupt(sessionId)`）。
- Cursor：无 CLI 中断能力 → `{ ok:false, reason:'Cursor 会话不支持中断，请在 IDE 侧停止' }`。

### PATCH `/api/sessions/:id`
`{ title?, archived?, muted? }` → 返回合并后的会话元数据。
存 `~/.tether/session-meta.json`：`{ [sessionId]: { title, archived, muted, updatedAt } }`。
`GET /api/sessions` 与 `/api/bootstrap` 要把这些覆盖合并进去（`title` 覆盖、`archived` 过滤掉、`muted` 透出）。

### PATCH `/api/sessions/:id/config`
`{ mode?: 'agent'|'plan'|'ask', model?: string }` → `{ ok:true, config }`，存 `session-meta.json` 的 `config` 字段。仅记录，供下次发送时作为参数提示。

### POST `/api/sessions`
新建本机会话。`{ workspace: string, mode?: 'agent'|'plan'|'ask', model?: string, text?: string }`
- 校验 workspace 存在。
- 有 `text` 时：`cursor-agent --print --trust --workspace <ws> [--model <model>] <text>`，后台 spawn，立刻返回。
- 无 `text` 时：只登记一个「待发」会话占位，返回 `{ ok:true, pending:true, workspace, config }`。
- 返回 `{ ok:true, sessionId?, workspace, dispatched:boolean }`。

### GET `/api/sessions/:id/usage`
`{ contextUsed: number, contextTotal: number, contextPct: number, turns: number, inputTokens: number, outputTokens: number, estimated: true, model }`
- 从 jsonl 估算：`inputTokens ≈ 累计 content 字符数 / 3.2`，`contextUsed` 取最后一次 assistant 的累计。明确 `estimated:true`。

### GET `/api/sessions/:id/subagents`
`{ subagents: [{ id, label, status: 'running'|'done'|'failed', startedAt, rel, steps, lastLine }] }`
- Claude：jsonl 中 `isSidechain === true` 的条目按 `parentToolUseId`/`sidechainId` 分组。
- Cursor：`agent-transcripts/<dir>/` 下文件名含 `subagent` 的 jsonl，每个一份。
- 没有则 `subagents: []`。

### POST `/api/sessions/:id/subagents/:sid/stop`
`{ ok:false, reason:'子 Agent 无法单独中断，请在主会话停止' }`（保留契约，前端置灰）。

### GET `/api/sessions/:id/file?path=&line=`
`{ ok:true, path, line, total, lines: [{ n, text }], truncated }`
- `path` 必须解析后落在 cwd 内（防穿越）。
- 只读文本，>512KB 拒绝；`line` 前后各取 200 行。

### GET `/api/sessions/:id/queue`
`{ queue: [{ id, text, createdAt, rel }] }`

### POST `/api/sessions/:id/queue`
`{ text }` → `{ ok:true, item }`，追加到 `~/.tether/queue.json`。

### DELETE `/api/sessions/:id/queue/:qid`
`{ ok:true }`

### POST `/api/sessions/:id/queue/:qid/promote`
把该项移到队首 → `{ ok:true, queue }`

**队列自动发送**：`setInterval` 30s 检查——若该会话当前不在运行（Claude 无 live / Cursor 最近 3 分钟无新行）且队列非空，取队首调用现有发送函数；成功则出队并 `broadcast({type:'queue_changed', sessionId})`。

## 2. 搜索 / 仓库 / 审计 / 上传

### GET `/api/search?q=&limit=`
`{ q, hits: [{ sessionId, title, tool, field: 'title'|'user'|'agent'|'tool', snippet, ts }] }`
- 遍历近 14 天会话的 jsonl（复用 `listAllSessions` 的扫描），逐行 JSON 解析后匹配文本字段；大小写不敏感；`limit` 默认 30。

### GET `/api/repos`
`{ repos: [{ id, name, path, branch, ahead, behind, dirty, files, add, del, sessions }] }`
- 从所有会话的 `cwd` 去重，筛出含 `.git` 的目录。
- `id` = 路径的稳定 hash（sha1 前 12 位）。
- `sessions` = 该仓库下的会话数。

### GET `/api/repos/:id/branches`
`{ current, branches: [{ name, current, ahead, behind, rel }] }`
- `git branch --format='%(refname:short)|%(HEAD)'` + 对每个分支 `git rev-list --left-right --count <b>...HEAD`（失败则省略 ahead/behind）。

### POST `/api/repos/:id/checkout`
`{ branch }` → **创建审批**并返回 `{ ok:true, approvalId, pending:true }`；批准后由 daemon 执行 `git checkout <branch>`。
- 实现方式：`createApproval({ tool:'git', title:'切换分支 '+branch, command:'git checkout '+branch, risk:'mid' })`，并把执行函数登记到 `pendingActions`（Map<approvalId, () => Promise>）。在 `/api/approvals/:id/resolve` 的 allow/always 分支里执行。

### POST `/api/sessions/:id/commit`
`{ message, files? }` → 同上走审批，执行 `git add -A` + `git commit -m <message>`。

### POST `/api/sessions/:id/pr`
`{ title, body? }` → 走审批，执行 `gh pr create --title ... --body ...`。检测不到 `gh` 时直接 `{ ok:false, reason:'本机未安装 gh CLI' }`。

### GET `/api/audit?limit=`
`{ entries: [{ at, type, id, decision, command, risk }] }`，读 `audit.jsonl` 尾部。

### POST `/api/uploads`
multipart 或 `{ name, dataBase64 }` → `{ ok:true, id, name, size, path }`，落到 `~/.tether/uploads/`。单文件上限 20MB。

### GET `/api/ping`
`{ ok:true, t, serverT }` —— 客户端用它算真实 RTT（服务端自测延迟永远是 0，无意义）。

### GET `/api/debug/watchers`
需要鉴权。返回当前会话 watch hub 的订阅与游标快照，便于排查「WS 连着但没增量」类问题。

```jsonc
{
  "watchers": [
    {
      "sessionId": "...",
      "subscribers": 2,        // 正在 watch 该 sessionId 的 WS 连接数
      "hasWatcher": true,      // 是否已挂上 fs.watch / 轮询
      "lastCursor": "1723456789012:1234"   // 该会话最后已消费的 stream 游标，可能为 null
    }
  ]
}
```

### GET / POST `/api/speech`
- GET → `{ engine:'remote'|'local'|'none', quality:'high'|'low'|'none' }`
- POST（JSON `{ dataBase64 }` 或原始 `audio/wav`）→ `{ ok:true, text, engine }` / `{ ok:false, reason }`

引擎优先级：Android 原生 `TetherSpeech` → `TETHER_ASR_URL`（Whisper 兼容）→ 本机 Windows SAPI。本机 SAPI 中文质量低，前端据此提示。

## 3. WebSocket 事件

`broadcast` 新增：
- `session_state` `{ sessionId, state }` — 列表状态变化
- `queue_changed` `{ sessionId }`
- `diff_changed` `{ sessionId }`（keep/undo 后）
- `usage_changed` `{ sessionId }`
- `subagent_changed` `{ sessionId }`

保留现有 `sessions_changed` / `approvals_changed` / `tick` / `hello` / `wecom_command`。

## 4. 落地约束

- 不要改 `daemon/public/` 里已有的 `index.html` / `tether-app.js`（前端迁移单独一步做）。
- 新代码放 `daemon/lib/` 下按域拆：`diff.js` `queue.js` `subagents.js` `usage.js` `search.js` `repos.js` `uploads.js` `session-meta.js` `pending-actions.js`。
- 所有新模块用 ESM `export`，风格对齐现有 `lib/*.js`（无分号偏好保持一致即可，2 空格缩进）。
- 每个路由 handler 都要 `try/catch` 并走 `err.status || 500`。
