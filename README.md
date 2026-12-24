# Tether

在 Cursor 里边写代码，用安卓手机实时看对话、审批、发消息。  
如果 Cursor 里安装了 Claude Code，也可以在手机上查看 Claude 会话，并继续发消息。

Agent 一跑就是十几分钟。人离开电脑后，任务容易停在审批上，或者跑完了没人接着发下一条。Tether 把这件事接到手机上：电脑继续跑 Cursor，手机上看进度、点审批、补下一句。

适合经常开着 Agent 写代码、又不想被拴在工位上的人。安卓手机可以装 App，扫码或粘贴配对链接完成配对；也可以把配对链接粘贴到手机浏览器里远程操作。

## 目录

- [它解决什么问题](#它解决什么问题)
- [功能](#功能)
- [架构设计](#架构设计)
- [支持的通道](#支持的通道)
- [安装](#安装)
- [日常怎么用](#日常怎么用)
- [远程访问](#远程访问)
- [审批](#审批)
- [可选通道](#可选通道)
- [常用命令](#常用命令)
- [从源码运行](#从源码运行)
- [文档](#文档)
- [许可证](#许可证)

## 它解决什么问题

- Agent 正在读文件、改代码时，不必一直守在电脑前。
- 审批弹出来时，手机上直接允许或拒绝，任务可以继续。
- 一轮跑完后，可以直接在手机上发下一条指令。
- 出门、开会、离开工位时，也能看到 Cursor / Claude 当前在做什么。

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

## 架构设计

Tether 的主路径是：**手机 App 或浏览器 ↔ 本机 Daemon ↔ Cursor / Claude 会话**。  
电脑上的 Cursor 插件负责启动本机服务、安装审批钩子，并给出配对页。会话、审批和消息都由这台电脑处理。

```
┌─────────────────┐     HTTPS / 局域网      ┌──────────────────────────┐
│ 安卓 App         │ ◄────────────────────► │ 本机 Daemon :8787        │
│ 或手机浏览器     │   扫码 / 粘贴配对链接    │ 会话 / 对话 / 发消息      │
└─────────────────┘                         │ 审批 / WebSocket         │
                                            └────────────┬─────────────┘
                                                         │
                          ┌──────────────────────────────┼──────────────────────────────┐
                          ▼                              ▼                              ▼
                 Cursor / Claude 会话              审批 Hooks                     可选旁路
                 （本机 transcript）          Claude PermissionRequest         群 Webhook 简报
                                            Cursor beforeShell / MCP         企微自建应用回调
                                                                             智能机器人
```

| 路径 | 作用 |
|------|------|
| `extension/` | Cursor 插件。启动本机服务、打开配对页、安装审批钩子 |
| `daemon/` | 本机服务。提供会话、对话、审批、发消息和手机页面 |
| `android/` | 安卓 App。扫码或粘贴配对链接后打开控制台 |
| `wxbridge/` | 可选。企业微信智能机器人和 Cursor Agent 的桥接 |
| `docs/` | 架构、通道、远程访问、企业微信和开源说明 |

本机 IP、Token、企业微信密钥只保存在用户机器上，例如 `%USERPROFILE%\.tether\`，不进入仓库。  
配对链接形态为 `{地址}/?token=...`。地址优先级是：当前可用的远程入口，然后局域网 IP，最后本机。

更完整的组件、运行时数据和安全边界见 [架构说明](docs/ARCHITECTURE.md)。

## 支持的通道

本机 Daemon 是核心。各通道分工不同：

| 通道 | 做什么 | 怎么用 |
|------|--------|--------|
| Cursor 插件 | 安装、启动本机服务、打开配对页 | 扩展视图搜索 `Tether` |
| 安卓 App | 看会话、发消息、审批 | 扫码，或把配对链接粘贴到 App |
| 手机浏览器 | 同一套控制台 | 把配对链接粘贴到浏览器打开 |
| 群 Webhook | 只发会话简报，群里不能回复 | 可选，本机配置 Webhook |
| 企微自建应用 | 应用内收发，可选 | 需要 HTTPS 回调 |
| 智能机器人 | 在企业微信里和 Cursor Agent 对话 | 可选，见 `wxbridge/` |

手机完整操作走 App 或浏览器。Webhook 只适合群通知。详细分工见 [通道说明](docs/CHANNELS.md)。

## 安装

最方便的方式是在 Cursor 插件里直接搜索安装。插件已经内置本机服务、便携 Node 和安卓安装包。

### 1. 安装 Cursor 插件

1. 打开 Cursor，进入左侧 **扩展** 视图。
2. 搜索 `Tether`。
3. 选择发布者为 **linyf** 的插件，点击 **安装**。简介是「在 Cursor 里边写代码，手机实时看对话、审批、发消息」。
4. 按提示重新加载窗口。

装好后，左侧会出现 **Tether**。打开 Cursor 后，插件会自动启动本机服务。

也可以从 [GitHub Releases](https://github.com/linyf-B/tether/releases/latest) 下载 `tether-0.7.4.vsix`，在扩展视图右上角 `…` 里选择 **Install from VSIX...** 安装。

<p align="center">
  <img src="docs/images/cursor-pair.png" alt="在 Cursor 扩展里搜索 Tether，并打开配对页" width="720" />
</p>

<p align="center">左侧扩展里搜索 Tether；装好后可打开配对页，复制链接或下载安卓 App。</p>

### 2. 安装安卓 App

1. 在 [最新 Release](https://github.com/linyf-B/tether/releases/latest) 下载 `tether-debug.apk`，或在 Cursor 配对页点击 **下载安卓 App**。
2. 把 APK 传到手机。若系统提示，允许安装未知来源应用。
3. 安装并打开 Tether。

### 3. 配对

1. 确认电脑已开机，并且 Cursor 处于打开状态。
2. 点击 Cursor 左下角状态栏 **Tether · App就绪**，打开配对页。
3. 用手机 App 扫码；或者点 **复制配对链接**，把链接粘贴到手机 App 中进行配对，或者浏览器里打开。

配对成功后，就可以在手机上看会话、处理审批、继续发消息。  
配对链接等同于本机口令，不要发到公开场合。

截图中的路径、主机名、配对二维码和 Token 已替换为示例内容。

维护者打包、发布前检查和插件命令见 [开源安装说明](docs/OPENSOURCE.md)。

## 日常怎么用

1. 电脑保持开机，Cursor 保持打开。
2. 手机打开已配对的 App，或在浏览器里打开配对链接。
3. 在会话列表里查看 Cursor / Claude 当前任务。
4. 进入会话后，查看实时对话；需要时在底部继续发消息。
5. 出现审批时，在审批页允许或拒绝。

电脑端也可以用命令面板执行 `Tether: 安装向导`、`Tether: 显示安卓配对二维码`、`Tether: 下载安卓 App`。

## 远程访问

同 WiFi 时，手机直接走局域网。人在外面时，插件会自动准备远程入口，打开配对链接即可操作。一般不用额外账号。

如果希望远程地址长期不变，可以在命令面板运行 `Tether: 配置命名隧道`，填入自己的 `https://你的域名` 和对应令牌。

远程访问的日常步骤、固定域名和各通道关系见 [公网访问](docs/PUBLIC.md)。

## 审批

手机审批依赖本机钩子。插件安装向导可以安装；也可以在命令面板运行 `Tether: 安装审批 Hooks`。

- Claude Code：拦截 `PermissionRequest`
- Cursor：拦截 `beforeShell` / `beforeMCP`

默认模式下，中高风险命令和 MCP 调用会进入手机审批队列。手机允许后，命令才会继续。  
安装后 Cursor 需要重新加载窗口；Claude 需要新开一个会话。

详细配置见 [审批说明](daemon/hooks/APPROVALS.md)。

## 可选通道

企业微信相关能力都是可选项，不配也不影响手机操作 Cursor。凭据只写在本机：

- `%USERPROFILE%\.tether\wecom.json`
- `wxbridge/credentials.json`（可参考 `credentials.json.example`）

- **群 Webhook**：只把会话简报发到群里，群里不能回复。
- **企微自建应用**：在应用里收发消息，回调地址需要公网 HTTPS。
- **智能机器人**：在企业微信里直接和 Cursor Agent 对话，见 [wxbridge 说明](wxbridge/README.md)。

这三条通道不要混用。配置步骤见 [企业微信](docs/WECOM.md)。

公共 SSH 登记默认关闭。如需自建入口，设置环境变量 `TETHER_ENROLL_URL` 和 `TETHER_ENROLL_KEY`。

## 常用命令

在 Cursor 命令面板中：

| 命令 | 作用 |
|------|------|
| `Tether: 安装向导` | 启动服务、安装钩子、配置通知并打开配对 |
| `Tether: 启动 Daemon` / `Tether: 停止 Daemon` | 启停本机服务 |
| `Tether: 显示安卓配对二维码` | 打开配对页 |
| `Tether: 下载安卓 App` | 获取安卓安装包 |
| `Tether: 安装审批 Hooks` | 安装 Claude / Cursor 审批钩子 |
| `Tether: 开启外网隧道` / `Tether: 停止外网隧道` | 启停远程入口 |
| `Tether: 配置命名隧道` | 配置固定域名 |
| `Tether: 配置 Webhook` | 配置群通知 |
| `Tether: 配置企微自建应用` | 配置企业微信自建应用 |
| `Tether: 配置智能机器人` | 配置企业微信智能机器人 |

插件设置里可以控制是否随 Cursor 启动本机服务和远程入口。说明见 [插件 README](extension/README.md)。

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

接口约定见 [API 说明](daemon/API-V2.md)。

## 系统要求

- Windows 10 / 11（x64）
- Cursor
- 安卓手机，或任意手机浏览器

运行时配置只保存在本机用户目录。仓库不包含密码、Token、企业微信密钥或服务器地址。

## 文档

| 文档 | 内容 |
|------|------|
| [架构说明](docs/ARCHITECTURE.md) | 组件关系、运行时数据、安全边界 |
| [通道说明](docs/CHANNELS.md) | 插件、App、浏览器、Webhook、企微各自做什么 |
| [公网访问](docs/PUBLIC.md) | 局域网、远程入口、固定域名、配对链接 |
| [企业微信](docs/WECOM.md) | Webhook、自建应用、和手机控制台的分工 |
| [开源安装说明](docs/OPENSOURCE.md) | 安装路径、插件命令、发布前检查 |
| [审批说明](daemon/hooks/APPROVALS.md) | Claude / Cursor 审批钩子 |
| [插件说明](extension/README.md) | 插件安装、设置和系统要求 |
| [API 说明](daemon/API-V2.md) | 本机服务接口 |
| [手机控制台修复记录](docs/FIX-phone-console.md) | 问题清单、改动原因和复测结果 |
| [智能机器人](wxbridge/README.md) | 企业微信里和 Cursor Agent 对话 |

## 许可证

[MIT](LICENSE)
