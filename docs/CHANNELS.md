# Tether 多通道分工

架构总览：`ARCHITECTURE.md`。开源安装：`OPENSOURCE.md`。  
推荐：Cursor 插件 → **安装向导**（启 Daemon / 装 Hooks / 配 Webhook / 出配对链接）。

本机 Daemon（8787）是核心；各通道各干各的，不要混用。

| 通道 | 做什么 | 怎么开 |
|------|--------|--------|
| **Cursor 插件** | 安装向导、启停 Daemon、监视推送 | `Tether: 安装向导` |
| **群 Webhook** | **只通知**：当日会话简报 / 增量 | 向导粘贴 URL；或 `digest:*` |
| **企微自建应用** | 应用消息收发（可选） | 向导填 corp；回调需 HTTPS |
| **安卓 Tether App** | 手机里看会话、发消息、审批 | 向导「配对链接」扫码；外网 cloudflared |
| **智能机器人**（可选） | 企微里文字对话 / 切会话 | `tools/cursor-wxbridge` |

## 一句话

- **插件**：Windows / Cursor 侧入口  
- **Webhook**：群里「看报告」，不回消息  
- **自建应用**：企微应用号里收发（要 HTTPS 回调）  
- **安卓 App**：完整控制台；同 WiFi 用局域网，出门用 **cloudflared** 公网 HTTPS  

cloudflared **主用途**是安卓 App 公网收发，不是机器人替代品。若自建应用也开着，可共用同一条隧道填回调。

## 审批（Claude + Cursor）

```bash
npm run install-hook   # 装 Claude PermissionRequest + Cursor beforeShell/MCP
```

说明见 `hooks/APPROVALS.md`。手机在「审批」页点允许/拒绝。
