# 企微相关通道（Webhook / 自建应用）

总览见 `CHANNELS.md`。此处只写企微两条腿。

## 1. 群 Webhook — 只出简报

配置 `~/.tether/wecom.json` 的 `webhookUrl`。

```bash
npm run digest:today    # 打印今日会话简报
npm run digest:push     # 推全日到群
npm run digest:watch    # 定时增量（无变化不刷群）
```

不负责对话；群里无法回复进 Tether。

## 2. 自建应用 — 应用内收发（可选）

`wecom.json`：

```json
{
  "channel": "app",
  "corpId": "…",
  "corpSecret": "…",
  "agentId": 1000002,
  "touser": "UserId",
  "token": "回调Token",
  "encodingAESKey": "回调EncodingAESKey"
}
```

回调：`https://公网域名/api/wecom/callback`（可与安卓共用 `npm run tunnel:cf` 的域名；长期用命名隧道）。

## 3. Cursor 插件

见 `cursor-extension/README.md`：监视、测试推送。默认走企微配置，与 webhook / 自建应用共用 `wecom.json`。

## 不要混

- 简报 → 只用 webhook（`digest:*`）
- 手机完整控制台 → 安卓 App（+ cloudflared）
- 企微文字机器人对话 → `cursor-wxbridge`（独立）
