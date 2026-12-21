# Tether

在 Cursor 里边写代码，手机上实时看对话、审批、发消息。

## 功能

- **实时流式对话详情**：在手机上同步查看 Agent 对话过程
- **审批卡片**：远程处理 Cursor / Claude 的审批请求
- **会话列表**：查看 Cursor、Claude 当前会话
- **手机配对**：支持手机 Web 与安卓 App 扫码配对
- **断线自动重连**：网络波动后自动恢复连接
- **公网隧道**：默认同网用局域网，跨网走 Cloudflare Quick Tunnel；也可配置命名隧道

## 使用步骤

1. 在 Cursor 安装本插件后，会自动启动本机 Daemon 并开启公网隧道（默认开启，无需手动配置）
2. 点击左下角状态栏 **Tether · App就绪**，打开配对二维码
3. 在侧栏或配对页点击 **下载安卓 App**，将 APK 安装到手机
4. 手机扫码即可使用；也可用浏览器打开配对链接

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