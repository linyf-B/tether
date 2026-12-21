# Tether

在 Cursor 里边写代码，用安卓手机实时看对话、审批、发消息。  
如果 Cursor 里安装了 Claude Code，也可以在手机上查看和继续这些会话。

## 功能

- 实时流式对话：手机同步查看 Agent 过程
- 审批卡片：远程处理 Cursor / Claude 的审批请求
- 会话列表：查看 Cursor、Claude 当前会话
- 手机配对：安卓 App 扫码，或用手机浏览器打开配对链接
- 断线自动重连
- 公网访问：默认走 Cloudflare Quick Tunnel；也可自备命名隧道

## 系统要求

- Windows 10 / 11（x64）
- Cursor
- 安卓手机，或任意手机浏览器

运行时配置只保存在本机用户目录，例如 `%USERPROFILE%\.tether\`。  
仓库不包含密码、Token、企业微信密钥或服务器地址。

## 使用步骤

1. 安装 Cursor 插件（开发时可把 `extension` 联到本机扩展目录，并设置 `tetherRoot` 指向 `daemon`）。
2. 打开 Cursor。插件会启动本机 Daemon，并按设置开启隧道。
3. 点击左下角状态栏 **Tether · App就绪**，打开配对二维码。
4. 安装安卓 App，或用手机浏览器打开配对链接，扫码即可使用。

本地开发：

```bash
cd daemon
npm install
npm start
```

打包插件：

```bash
node daemon/scripts/package-vsix.mjs
```

安卓调试包：

```bash
cd android
# 先设置 JAVA_HOME、ANDROID_HOME，并准备 local.properties
gradlew.bat assembleDebug
```

## 可选通道

企业微信 Webhook、自建应用、智能机器人都是可选项。凭据只写在本机：

- `%USERPROFILE%\.tether\wecom.json`
- `wxbridge/credentials.json`（可参考 `credentials.json.example`）

公共 SSH 登记默认关闭。如需自建入口，设置环境变量 `TETHER_ENROLL_URL` 和 `TETHER_ENROLL_KEY`。

## 文档

- [架构](docs/ARCHITECTURE.md)
- [通道说明](docs/CHANNELS.md)
- [Cloudflare 隧道](docs/CLOUDFLARED.md)
- [企业微信](docs/WECOM.md)
- [开源安装说明](docs/OPENSOURCE.md)

## 许可证

[MIT](LICENSE)
