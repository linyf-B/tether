/**
 * 只观察安全会话的模型切换，并在结束时切回原模型。不打印 token。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyIdeModel } from '../lib/cursor-inject.js';
import { listIdeModels } from '../lib/ide-models.js';

const state = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'tether-safe-window.json'), 'utf8'));
const id = state.cursorSessionId;
const workspace = 'D:\\_A\\MeDOCS\\Project\\tether-safe-retest';

async function current() {
  const catalog = await listIdeModels({ tool: 'cursor', sessionId: id });
  return catalog?.current?.id || '';
}

const before = await current();
const target = before === 'grok-4.6' ? 'grok-4.7' : 'grok-4.6';
const t0 = Date.now();
const applied = await applyIdeModel({ sessionId: id, workspace, model: target });
const samples = [];
for (let i = 0; i < 16; i += 1) {
  await new Promise((resolve) => setTimeout(resolve, 500));
  samples.push({ ms: Date.now() - t0, current: await current() });
  if (samples.at(-1).current === target) break;
}
const mid = samples.at(-1)?.current || '';
let restored = null;
if (before) {
  restored = await applyIdeModel({ sessionId: id, workspace, model: before });
  for (let i = 0; i < 16; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    if ((await current()) === before) break;
  }
}
console.log(JSON.stringify({
  before,
  target,
  injectOk: Boolean(applied?.ok),
  injectReason: applied?.reason || null,
  command: applied?.command || null,
  mid,
  switched: mid === target,
  samples,
  after: await current(),
  restoreOk: !before || (await current()) === before,
  restoreReason: restored?.reason || null,
}));
