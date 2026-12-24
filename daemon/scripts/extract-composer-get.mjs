import fs from 'node:fs';
const text = fs.readFileSync('E:/soft/cursor/resources/app/out/vs/workbench/workbench.desktop.main.js', 'utf8');
const re = /composer\.get[A-Za-z]+/g;
const found = new Set();
let match;
while ((match = re.exec(text))) found.add(match[0]);
console.log([...found].sort().join('\n'));
