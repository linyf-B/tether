import fs from 'node:fs';

const file = process.argv[2] || 'E:/soft/cursor/resources/app/out/vs/workbench/workbench.desktop.main.js';
const needle = process.argv[3] || '';
const text = fs.readFileSync(file, 'utf8');
if (!needle) {
  console.log('usage: node extract-cursor-commands.mjs <file> <needle>');
  process.exit(1);
}
let from = 0;
let n = 0;
while (n < 5) {
  const at = text.indexOf(needle, from);
  if (at < 0) break;
  const start = Math.max(0, at - 900);
  const end = Math.min(text.length, at + needle.length + 1600);
  console.log('---');
  console.log(text.slice(start, end).replace(/\s+/g, ' '));
  from = at + needle.length;
  n += 1;
}
if (!n) console.log('not-found');
