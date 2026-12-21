# Tether 架构（开源视角）

面向「安卓 App ↔ 本机 Daemon」为主路径；企微等为可选旁路。  
**本机 IP、Token、企微密钥只存在用户机器上的运行时配置，不进仓库。**

## 总览

```
┌─────────────┐     HTTPS / LAN      ┌──────────────────────────┐
│ 安卓 Tether │ ◄──────────────────► │ 本机 Daemon :8787        │
│ App         │   扫码 / 深链配对      │  sessions / timeline     │
└─────────────┘                      │  send / approvals / WS   │
                                     └────────────┬─────────────┘
                                                  │
                     ┌────────────────────────────┼────────────────────────────┐
                     ▼                            ▼                            ▼
            Cursor / Claude 会话            审批 Hooks                   可选旁路
            （本机 transcript）         Claude PermissionRequest      群 Webhook 简报
                                       Cursor beforeShell/MCP       企微自建应用回调
                                                                    智能机器人 WSS
```

## 仓库组件（`tools/`）

| 路径 | 角色 |
|------|------|
| `tools/tether/` | **核心**：Daemon、Web UI、插件、安卓工程、hooks、隧道/简报脚本 |
| `tools/tether/cursor-extension/` | Cursor 插件（安装向导、启停 Daemon/隧道/digest） |
| `tools/tether/android/` | 安卓 App（WebView 加载配对 URL） |
| `tools/cursor-wxbridge/` | **可选**：企微智能机器人 ↔ Cursor Agent |
| `tools/local-agent-phone-mvp/` | 历史原型，非现行路径 |

## 运行时数据（仅本机，勿提交）

| 位置 | 内容 |
|------|------|
| `~/.tether/wecom.json` | Webhook / 自建应用凭据、`cmdBaseUrl` |
| `~/.tether/hook-env.json` | `TETHER_TOKEN`、端口、审批模式 |
| `~/.tether/tunnel.json` | 当前公网基址（进程存活时才可信） |
| `~/.tether/tunnel-named.json` | 命名隧道 token + 固定域名 |
| `~/.tether/daemon.pid` 等 | 进程 PID |
| `tools/cursor-wxbridge/credentials.json` | 机器人 botId/secret（已 gitignore） |

配对 URL 形态：`{base}/?token={TETHER_TOKEN}` 或 `tether://pair?u=…&t=…`。  
`base` 优先级：**存活的公网隧道 → 局域网 IP → 127.0.0.1**（由本机探测，不写死仓库）。

## 通道分工

| 通道 | 用途 | 依赖公网？ |
|------|------|------------|
| **安卓 App** | 完整控制台：看会话、发消息、审批 | 同网否；跨网要隧道/组网 |
| **Cursor 插件** | 安装向导、启停本机服务 | 否 |
| **群 Webhook** | 只出：会话简报/通知 | 企微云，无本机入站 |
| **自建应用** | 应用消息 + 可选回调 | 回调需要入站 HTTPS |
| **智能机器人** | 企微里文字对话 | 出站 WSS，无本机入站 |
| **审批 Hooks** | Shell/MCP 等进手机审批队列 | 否（本机 loopback） |

## 跨网（App）当前方案

1. **局域网**（默认推荐同网）  
2. **Cloudflare**：Quick（试用，易限流/换域名） / **命名隧道**（固定域名，较稳）  
3. 可选演进：Tailscale、自建中继（未作为默认）

换电脑：Daemon 与隧道客户端都要在新电脑再起；命名隧道 token 可迁移，但 connector 跑在哪台，流量就到哪台。

## 安全边界

- Daemon 用 `token` 鉴权 API / WebSocket；配对链接等同口令，勿发到公开场所。  
- 开源仓库**禁止**出现：真实内网 IP、公网 IP、webhook key、corpSecret、bot secret、tunnel token、本机路径截图里的敏感串。  
- 详见 `OPENSOURCE.md` 的「发布前检查」。
