import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tetherDataDir } from './paths.js';

const MAX_SIZE = 20 * 1024 * 1024;

function uploadsDir() {
  const d = path.join(tetherDataDir(), 'uploads');
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export function saveUpload({ name, buffer }) {
  if (!buffer || buffer.length > MAX_SIZE) {
    return { ok: false, reason: '单文件上限 20MB' };
  }
  const id = crypto.randomUUID();
  const safe = String(name || 'upload').replace(/[^\w.\-()+ ]/g, '_').slice(0, 120);
  const dest = path.join(uploadsDir(), `${id}-${safe}`);
  fs.writeFileSync(dest, buffer);
  return { ok: true, id, name: safe, size: buffer.length, path: dest };
}