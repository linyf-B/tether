# Tether

在 Cursor 里边写代码，用安卓手机实时看对话、审批、发消息。  
如果 Cursor 里安装了 Claude Code，也可以在手机上查看 Claude 会话，并继续发消息。

Agent 一跑就是十几分钟。人离开电脑后，任务容易停在审批上，或者跑完了没人接着发下一条。Tether 把这件事接到手机上：电脑继续跑 Cursor，手机上看进度、点审批、补下一句。

## 它解决什么问题

- Agent 正在读文件、改代码时，不必一直守在电脑前。
- 审批弹出来时，手机上直接允许或拒绝，任务可以继续。
- 一轮跑完后，可以直接在手机上发下一条指令。
- 出门、开会、离开工位时，也能看到 Cursor / Claude 当前在做什么。

适合经常开着 Agent 写代码、又不想被拴在工位上的人。安卓手机可以装 App，扫码或粘贴配对链接完成配对；也可以把配对链接粘贴到手机浏览器里远程操作。

## 功能

- **实时流式对话**：手机同步查看 Agent 的思考、读文件、改动和运行状态
- **审批卡片**：远程处理 Cursor / Claude 的审批请求
- **会话列表**：查看 Cursor、Claude 当前会话，按仓库筛选
- **继续发消息**：Agent 跑完或运行中，都可以从手机补下一句
- **手机配对**：安卓 App 扫码，或把复制的配对链接粘贴到 App 中配对，也可以在浏览器里打开
- **断线自动重连**：网络波动后自动恢复连接
- **远程访问**：同网走局域网；出门时插件会自动准备远程入口，手机打开配对链接即可操作

如果 Cursor 里安装了 Claude Code，Claude 的会话也可以在同一个手机界面里查看、审批和继续聊。

<p align="center">
  <img src="docs/images/phone-sessions.png" alt="手机上的会话列表" width="240" />
  <img src="docs/images/phone-detail.png" alt="手机上的实时对话" width="240" />
</p>

<p align="center">左边是会话列表，右边是实时对话和继续发消息。</p>

## 安装

最方便的方式是在 Cursor 插件里直接搜索安装。

### 1. 安装 Cursor 插件

1. 打开 Cursor，进入左侧 **扩展** 视图。
2. 搜索 `Tether`。
3. 选择发布者为 **linyf** 的插件，点击 **安装**。简介是「在 Cursor 里边写代码，手机实时看对话、审批、发消息」。
4. 按提示重新加载窗口。

装好后，左侧会出现 **Tether**。打开 Cursor 后，插件会自动启动本机服务。

也可以从 [GitHub Releases](https://github.com/linyf-B/tether/releases/latest) 下载 `tether-0.7.2.vsix`，在扩展视图右上角 `…` 里选择 **Install from VSIX...** 安装。

<p align="center">
  <img src="docs/images/cursor-pair.png" alt="在 Cursor 扩展里搜索 Tether，并打开配对页" width="720" />
</p>

<p align="center">左侧扩展里搜索 Tether；装好后可打开配对页，复制链接或下载安卓 App。</p>

### 2. 安装安卓 App

1. 在 [最新 Release](https://github.com/linyf-B/tether/releases/latest) 下载 `tether-debug.apk`，或在 Cursor 配对页点击 **下载安卓 App**。
2. 把 APK 传到手机。若系统提示，允许安装未知来源应用。
3. 安装并打开 Tether。

### 3. 配对后远程操作

1. 确认电脑已开机，并且 Cursor 处于打开状态。
2. 点击 Cursor 左下角状态栏 **Tether · App就绪**，打开配对页。
3. 用手机 App 扫码；或者点 **复制配对链接**，把链接粘贴到手机 App 中进行配对，或者浏览器里打开。

配对成功后，就可以在手机上看会话、处理审批、继续发消息。  
配对链接等同于本机口令，不要发到公开场合。

同 WiFi 时可直接走局域网。人在外面时，打开配对链接即可远程操作。

截图中的路径、主机名、配对二维码和 Token 已替换为示例内容。

## 从源码运行

只想使用的话，按上面的插件搜索安装即可。从源码开发时：

```bash
cd daemon
npm install
npm start
```

先编译安卓包，再打包插件：

```bash
cd android
# 先设置 JAVA_HOME、ANDROID_HOME，并准备 local.properties
gradlew.bat assembleDebug

cd ..
node daemon/scripts/package-vsix.mjs
```

## 系统要求

- Windows 10 / 11（x64）
- Cursor
- 安卓手机，或任意手机浏览器

运行时配置只保存在本机用户目录，例如 `%USERPROFILE%\.tether\`。  
仓库不包含密码、Token、企业微信密钥或服务器地址。

## 可选通道

企业微信 Webhook、自建应用、智能机器人都是可选项。凭据只写在本机：

- `%USERPROFILE%\.tether\wecom.json`
- `wxbridge/credentials.json`（可参考 `credentials.json.example`）

公共 SSH 登记默认关闭。如需自建入口，设置环境变量 `TETHER_ENROLL_URL` 和 `TETHER_ENROLL_KEY`。

## 文档

- [架构](docs/ARCHITECTURE.md)
- [通道说明](docs/CHANNELS.md)
- [公网访问](docs/PUBLIC.md)
- [企业微信](docs/WECOM.md)
- [开源安装说明](docs/OPENSOURCE.md)

## 许可证

[MIT](LICENSE)
