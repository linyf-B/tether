# Tether 开源安装（推荐路径）

架构见 `ARCHITECTURE.md` / `CHANNELS.md`。

目标：用户主要装 **一个 Cursor 插件**，其余用插件命令完成。

## 发布前检查（防暴露本机信息）

仓库与 Release **不得**包含：

- 真实内网/公网 IP、本机主机名、个人绝对路径截图  
- `~/.tether/*`、`wecom.json`、`credentials.json`、tunnel token  
- `dump*.html`、`.acc/`、带会话内容的调试页  
- 真实 webhook key、corpSecret、botId/secret  

运行时配置只写在用户本机；文档里只用占位符（`https://tether.example.com`、`YOUR_TOKEN`）。  
局域网 IP 由 Daemon **运行时探测**，不要写死进 README。

`wxbridge` 只交源码 + `credentials.json.example`，真实 `credentials.json` 保持 gitignore。  
公共 SSH 登记默认关闭，需自行设置 `TETHER_ENROLL_URL` 与 `TETHER_ENROLL_KEY`。

## 目标体验（零配置配对）

**在 Cursor 扩展里搜索 Tether 安装 → 开 Cursor → 扫码，或把复制的配对链接粘贴到手机 App 中配对，也可以在浏览器里打开。**

- 插件 **内置** Daemon、npm 依赖、Windows 便携 Node、APK  
- 每人/每台自动生成本机唯一 `token` 和远程入口  
- 不需要 `tetherRoot`；企微/Webhook 仍可选  
- 复制配对链接后，可以粘贴到手机 App 中配对，也可以用浏览器远程操作  

## 三步

### 1. 打 vsix（维护者）

```bash
cd tools/tether
npm install
# 可选：先编 APK → android/build-apk.cmd
npm run package:vsix
# 生成 cursor-extension/tether-wechat-*.vsix
```

### 2. 安装 Cursor 插件（最终用户）

最方便：Cursor 扩展视图搜索 `Tether`，安装发布者为 **linyf** 的插件并重新加载。  
也可以：扩展视图 → `…` → Install from VSIX → 选该文件 → Reload。  
开窗后自动起 Daemon 和远程入口；点左下角 **Tether · App就绪** 打开配对页。侧栏可「下载安卓 App」，也可点 **复制配对链接**，把链接粘贴到手机 App 中进行配对，或者浏览器里打开。

**开发联接（贡献者）**

```powershell
$src = Resolve-Path ".\cursor-extension"
$dst = "$env:USERPROFILE\.cursor\extensions\tongtech.tether-wechat-0.5.0"
cmd /c mklink /J "$dst" "$src"
```

侧栏出现 **Tether**，或命令面板：

| 命令 | 作用 |
|------|------|
| `Tether: 安装向导` | Daemon → Hooks → Webhook →（可选）隧道 / 智能机器人 → 配对 |
| `Tether: 启动/停止 Daemon` | 本机 8787 |
| `Tether: 配置命名隧道` | 固定域名 + Tunnel Token（可选，长期稳定） |
| `Tether: 开启/停止外网隧道` | 开启或停止远程入口（有固定域名时优先使用） |
| `Tether: 推送全日/增量简报` | Webhook 会话简报 |
| `Tether: 开始/停止定时简报` | digest watch |
| `Tether: 安装审批 Hooks` | Claude + Cursor 审批 |
| `Tether: 配置 Webhook` | 群通知/简报 |
| `Tether: 配置智能机器人` | 粘贴 BotId/Secret 并可选启动 |
| `Tether: 显示安卓配对二维码` | 本机专属 QR + URL + 深链 |

### 固定域名（可选，稳定外网）

1. 准备自己的 HTTPS 域名，并把它指到本机服务
2. 插件：`Tether: 配置命名隧道` → 填 `https://你的域名` + 对应令牌
3. 之后自动开启远程入口时会用固定域名，地址更稳定

### 3. 手机配对

安装 Release APK → 打开 → 扫 Cursor 配对页的**本机**二维码。  
也可以点 **复制配对链接**，把链接粘贴到手机 App 中进行配对，或者浏览器里打开。

## 可选通道（向导里可配，也可后配）

| 通道 | 操作 |
|------|------|
| 群 Webhook | 向导粘贴 URL，或 `Tether: 配置 Webhook` |
| 企微自建应用 | 编辑 `~/.tether/wecom.json`（corpId/secret/…），回调用隧道 HTTPS |
| 智能机器人 | 见 `tools/cursor-wxbridge`（后续可并入向导） |

## 命令行等价

```bash
node scripts/daemon-ctl.mjs start
npm run install-hook
node scripts/daemon-ctl.mjs pair-url
```

## 通道分工

见 `CHANNELS.md`。
