import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tetherDataDir } from './paths.js';

function storePath() {
  return path.join(tetherDataDir(), 'queue.json');
}

function readAll() {
  try {
    return JSON.parse(fs.readFileSync(storePath(), 'utf8'));
  } catch {
    return {};
  }
}

function writeAll(data) {
  fs.mkdirSync(tetherDataDir(), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(data, null, 2), 'utf8');
}

function relTime(ms) {
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  return `${Math.floor(min / 60)} 小时`;
}

export function listQueuedSessionIds() {
  const all = readAll();
  return Object.keys(all).filter((id) => Array.isArray(all[id]) && all[id].length);
}

export function listQueue(sessionId) {
  const all = readAll();
  const q = all[sessionId] || [];
  return q.map((item) => ({
    ...item,
    rel: relTime(item.createdAt),
  }));
}

export function enqueue(sessionId, text) {
  const all = readAll();
  const q = all[sessionId] || [];
  const item = { id: crypto.randomUUID(), text: String(text), createdAt: Date.now() };
  q.push(item);
  all[sessionId] = q;
  writeAll(all);
  return { ...item, rel: relTime(item.createdAt) };
}

/** 排空失败时把原条目放回队头，避免消息从队列消失。 */
export function requeueFront(sessionId, item) {
  if (!sessionId || !item?.text) return null;
  const all = readAll();
  const q = all[sessionId] || [];
  const restored = {
    id: item.id || crypto.randomUUID(),
    text: String(item.text),
    createdAt: item.createdAt || Date.now(),
  };
  q.unshift(restored);
  all[sessionId] = q;
  writeAll(all);
  return { ...restored, rel: relTime(restored.createdAt) };
}

export function dequeue(sessionId, qid) {
  const all = readAll();
  const q = all[sessionId] || [];
  all[sessionId] = q.filter((x) => x.id !== qid);
  writeAll(all);
}

export function promote(sessionId, qid) {
  const all = readAll();
  const q = all[sessionId] || [];
  const idx = q.findIndex((x) => x.id === qid);
  if (idx < 0) return listQueue(sessionId);
  const [item] = q.splice(idx, 1);
  q.unshift(item);
  all[sessionId] = q;
  writeAll(all);
  return listQueue(sessionId);
}

export function popNext(sessionId) {
  const all = readAll();
  const q = all[sessionId] || [];
  if (!q.length) return null;
  const [item] = q.splice(0, 1);
  all[sessionId] = q;
  writeAll(all);
  return item;
}