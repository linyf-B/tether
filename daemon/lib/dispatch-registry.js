import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(__dirname, '..', 'data', 'dispatched.json');

export function loadDispatched() {
  try {
    const raw = fs.readFileSync(FILE, 'utf8');
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function recordDispatched(entry) {
  const list = loadDispatched();
  const i = list.findIndex((x) => x.sessionId === entry.sessionId);
  if (i >= 0) list[i] = { ...list[i], ...entry };
  else list.push(entry);
  const trimmed = list.slice(-500);
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(trimmed, null, 2), 'utf8');
  return entry;
}