# Claude + Cursor → Tether 审批

```bash
cd tools/tether
# 与当前 server token/port 一致
# Token 与 Daemon 一致（见 ~/.tether/hook-env.json），勿把真实 token 写进文档
set TETHER_TOKEN=YOUR_TOKEN
set TETHER_PORT=8787
npm run install-hook
```

| 来源 | 配置 | 脚本 |
|------|------|------|
| Claude Code | `~/.claude/settings.json` PermissionRequest | `permission-bridge.js` |
| Cursor | `~/.cursor/hooks.json` beforeShell / beforeMCP | `cursor-permission-bridge.js` |

Cursor 模式（`~/.tether/hook-env.json` 或 env `TETHER_CURSOR_APPROVE_MODE`）：

- `risk`（默认）：mid/high 风险 shell + 全部 MCP 进手机审批
- `all`：所有 shell/MCP 都进
- `off`：不拦截

手机在 Tether「审批」页允许/拒绝后，钩子返回 allow/deny，命令才继续。  
Cursor 需 **Reload Window**；Claude 开新会话。Tether `npm start` 须在跑。
