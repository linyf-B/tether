import fs from 'node:fs';

const text = fs.readFileSync('E:/soft/cursor/resources/app/out/vs/workbench/workbench.desktop.main.js', 'utf8');
const ids = new Set();
for (const match of text.matchAll(/id:"([^"]*(?:[Mm]odel)[^"]*)"/g)) ids.add(match[1]);
for (const match of text.matchAll(/id:'([^']*(?:[Mm]odel)[^']*)'/g)) ids.add(match[1]);
console.log([...ids].filter((id) => /switch|model/i.test(id)).sort().join('\n'));
