# Cloudflare 隧道 → 安卓 Tether App

把本机 `8787` 暴露成 HTTPS，手机装安卓 Tether 后扫码配对，即可在公网**接收会话进展、发送消息、处理审批**。

同 WiFi 时不必开隧道，用局域网二维码即可。

## 日常

```bash
cd tools/tether
npm start                 # 本机控制台（若未起）
npm run tunnel:cf         # 公网隧道；会打印安卓配对链接
```

手机：打开 Tether App → 扫码 / 粘贴配对 URL（形如 `https://….trycloudflare.com/?token=…&pair=TTH-…`）。

写入 `~/.tether/tunnel.json`；控制台「连接」页会优先用该公网地址生成二维码。

## 命名隧道（域名固定，推荐出门长期用）

```bash
set CLOUDFLARED_TUNNEL_TOKEN=eyJ...
set CLOUDFLARED_PUBLIC_URL=https://tether.你的域名.com
npm run tunnel:cf
```

Zero Trust 公共主机名指到 `http://127.0.0.1:8787`。

## 与其它通道

| 通道 | 与 cloudflared 的关系 |
|------|----------------------|
| 安卓 App | **主用途**：配对 URL 走隧道 |
| 企微自建应用 | 可选：同一公网填 `…/api/wecom/callback` |
| 群 Webhook | 无关，继续 `digest:*` |
| Cursor 插件 | 无关，本机监视推送 |

Quick Tunnel 域名会变，断线重连后需**重新扫码配对**；长期用命名隧道。
