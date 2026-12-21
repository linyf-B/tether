import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const files = [
  'server.js',
  ...fs.readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`),
  'public/tether-app.js',
  ...fs.readdirSync(path.join(root, 'scripts')).filter((f) => f.endsWith('.mjs')).map((f) => `scripts/${f}`),
];
let bad = 0;
for (const f of files) {
  try {
    execFileSync(process.execPath, ['--check', path.join(root, f)], { stdio: 'pipe' });
  } catch (e) {
    bad++;
    console.log('SYNTAX FAIL:', f);
    console.log(String(e.stderr || e.message).slice(0, 400));
  }
}
console.log(bad === 0 ? `全部语法通过（${files.length} 个文件）` : `${bad} 个文件有语法错误`);
process.exit(bad ? 1 : 0);
