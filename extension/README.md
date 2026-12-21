# Tether

在 Cursor 里边写代码，手机上实时看对话、审批、发消息。

## 功能

- **实时流式对话详情**：在手机上同步查看 Agent 对话过程
- **审批卡片**：远程处理 Cursor / Claude 的审批请求
- **会话列表**：查看 Cursor、Claude 当前会话
- **手机配对**：支持手机 Web 与安卓 App 扫码配对
- **断线自动重连**：网络波动后自动恢复连接
- **公网隧道**：默认同网用局域网，跨网走 Cloudflare Quick Tunnel；也可配置命名隧道

## 安装

从 [GitHub Releases](https://github.com/linyf-B/tether/releases/latest) 下载 `tether-*.vsix` 和 `tether-debug.apk`。

1. Cursor 扩展视图 → `…` → **Install from VSIX...** → 选择 vsix → 重新加载
2. 手机安装 APK；也可在配对页点击 **下载安卓 App**
3. 点击左下角 **Tether · App就绪**，用手机扫码。没有 App 时，用浏览器打开配对链接

电脑需要保持开机，并且 Cursor 处于打开状态。配对链接等同于本机口令，不要发到公开场合。

## 设置

| 配置项 | 说明 |
|--------|------|
| `autoStartDaemon` | Cursor 启动后自动拉起本机 Daemon（默认开启） |
| `autoStartTunnel` | Cursor 启动后自动开启公网隧道（默认开启） |
| `autoShowPairPanel` | Daemon/隧道就绪后自动弹出配对页（默认关闭） |
| `tetherRoot` | 仅开发联调时使用；留空则自动探测 |
| `injectPort` | 本机注入端口，默认 `47824`，仅监听 `127.0.0.1` |

## 系统要求

- **操作系统**：Windows 10 / 11（x64）
- **编辑器**：Cursor
- **Node.js**：无需单独安装（插件内置便携 Node）
- **其他**：无需 Cloudflare 账号；可选通知通道（不需要可忽略）

## 隐私

对话与审批数据由你自己的电脑处理。跨网访问默认经 Cloudflare Quick Tunnel；命名隧道和可选通知通道由你自行配置。仓库与插件不内置个人服务器地址或密钥。

## 开发 / 打包

在仓库根目录打包 VSIX：

```bash
node daemon/scripts/package-vsix.mjs
```

或在 `extension` 目录使用 vsce：

```bash
cd extension
npm run package
```