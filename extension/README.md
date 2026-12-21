# Tether

在 Cursor 里边写代码，手机上实时看对话、审批、发消息。  
如果 Cursor 里安装了 Claude Code，也可以在手机上查看 Claude 会话，并继续发消息。

## 功能

- **实时流式对话详情**：在手机上同步查看 Agent 对话过程
- **审批卡片**：远程处理 Cursor / Claude 的审批请求
- **会话列表**：查看 Cursor、Claude 当前会话
- **手机配对**：安卓 App 扫码，或把复制的配对链接粘贴到 App 中配对，也可以在浏览器里打开
- **断线自动重连**：网络波动后自动恢复连接
- **远程访问**：同网走局域网；出门时插件会自动准备远程入口

## 安装

最方便的方式：打开 Cursor 扩展视图，搜索 `Tether`，选择发布者为 **linyf** 的插件并安装。

1. 安装后重新加载窗口，插件会自动启动本机服务
2. 点击左下角 **Tether · App就绪**，打开配对页
3. 用手机 App 扫码；或者点 **复制配对链接**，把链接粘贴到手机 App 中进行配对，或者浏览器里打开
4. 安卓 App 可在配对页点击 **下载安卓 App**，也可从 [GitHub Releases](https://github.com/linyf-B/tether/releases/latest) 下载

配对链接可以粘贴到手机 App，也可以在浏览器里打开。电脑需要保持开机，并且 Cursor 处于打开状态。配对链接等同于本机口令，不要发到公开场合。

## 设置

| 配置项 | 说明 |
|--------|------|
| `autoStartDaemon` | Cursor 启动后自动拉起本机 Daemon（默认开启） |
| `autoStartTunnel` | Cursor 启动后自动开启远程入口（默认开启） |
| `autoShowPairPanel` | 服务就绪后自动弹出配对页（默认关闭） |
| `tetherRoot` | 仅开发联调时使用；留空则自动探测 |
| `injectPort` | 本机注入端口，默认 `47824`，仅监听 `127.0.0.1` |

## 系统要求

- **操作系统**：Windows 10 / 11（x64）
- **编辑器**：Cursor
- **Node.js**：无需单独安装（插件内置便携 Node）
- **其他**：安卓手机，或任意手机浏览器；可选通知通道（不需要可忽略）

## 隐私

对话与审批数据由你自己的电脑处理。可选通知通道由你自行配置。仓库与插件不内置个人服务器地址或密钥。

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
