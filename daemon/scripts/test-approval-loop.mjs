/**
 * 审批闭环端到端：
 *   hook(stdin JSON) → daemon 建审批 → 手机端 resolve → hook 收到 allow
 * 用真实 hook 脚本，起真实 daemon，模拟手机端调 resolve。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DAEMON_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8812;
const TOKEN = 'apprtest';
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(os.tmpdir(), 'tether-approval-loop');
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0; let fail = 0;
const ok = (n, c, e) => { c ? (pass++, console.log('PASS ::', n, e !== undefined ? JSON.stringify(e).slice(0, 240) : '')) : (fail++, console.log('FAIL ::', n, e !== undefined ? JSON.stringify(e).slice(0, 320) : '')); };

const daemon = spawn(process.execPath, ['server.js'], {
  cwd: DAEMON_ROOT,
  env: { ...process.env, TETHER_PORT: String(PORT), TETHER_TOKEN: TOKEN, TETHER_DATA: DATA },
  stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
});
let dlog = '';
daemon.stdout.on('data', (d) => { dlog += d.toString(); });
daemon.stderr.on('data', (d) => { dlog += d.toString(); });
await sleep(4000);

/** 跑 Claude 权限 hook，返回它 stdout 的 JSON 决议 */
/** 归一化 hook 输出：新版是 hookSpecificOutput.decision.behavior，旧版是 permission */
function parseDecision(raw) {
  try {
    const o = JSON.parse(String(raw || '').trim().split('\n').filter(Boolean).pop() || '{}');
    return o.hookSpecificOutput?.decision?.behavior || o.permission || null;
  } catch {
    return null;
  }
}

function runHook(payload, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['hooks/permission-bridge.js'], {
      cwd: DAEMON_ROOT,
      env: { ...process.env, TETHER_PORT: String(PORT), TETHER_TOKEN: TOKEN, ...env },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stdin.end(JSON.stringify(payload));
    const timer = setTimeout(() => { try { child.kill(); } catch { /* */ } resolve({ timeout: true, out }); }, 25000);
    child.on('close', () => { clearTimeout(timer); resolve({ out }); });
  });
}

// 1) 手机端允许
const p1 = runHook({ session_id: 'loop-test-allow', tool_name: 'Bash', command: 'rm -rf build', message: '清理构建产物' });
await sleep(1800);

let pending = await (await fetch(`${BASE}/api/approvals`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
const item = (pending.pending || []).find((x) => x.sessionId === 'loop-test-allow');
ok('hook 已创建审批', Boolean(item), { n: pending.pending?.length, title: item?.title, risk: item?.risk });
ok('风险被判定为 high', item?.risk === 'high', { risk: item?.risk });

if (item) {
  const r = await (await fetch(`${BASE}/api/approvals/${item.id}/resolve`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'allow' }),
  })).json();
  ok('手机端 resolve 成功', r.status === 'allow', { status: r.status });
}

const res1 = await p1;
const decision1 = parseDecision(res1.out);
ok('hook 收到 allow', decision1 === 'allow', { decision: decision1, raw: res1.out.trim().slice(0, 200) });

// 2) 手机端拒绝
const p2 = runHook({ session_id: 'loop-test-deny', tool_name: 'Bash', command: 'git push --force', message: '强制推送' });
await sleep(1800);
pending = await (await fetch(`${BASE}/api/approvals`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
const item2 = (pending.pending || []).find((x) => x.sessionId === 'loop-test-deny');
ok('第二条审批已创建', Boolean(item2), { id: item2?.id });
if (item2) {
  await fetch(`${BASE}/api/approvals/${item2.id}/resolve`, {
    method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ decision: 'deny' }),
  });
}
const res2 = await p2;
const decision2 = parseDecision(res2.out);
ok('hook 收到 deny', decision2 === 'deny', { decision: decision2, raw: res2.out.trim().slice(0, 200) });

// 3) 审计有记录
const audit = await (await fetch(`${BASE}/api/audit?limit=20`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
const hasCreated = (audit.entries || []).some((e) => e.type === 'approval_created');
const hasResolved = (audit.entries || []).some((e) => e.type === 'approval_resolved');
ok('审计记录了创建与决议', hasCreated && hasResolved, { total: audit.entries?.length });

console.log(`\n${pass}/${pass + fail} passed`);
daemon.kill();
if (fail) console.log('\ndaemon log:\n' + dlog.slice(-1200));
process.exit(fail ? 1 : 0);