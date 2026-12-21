import sharp from 'sharp';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(__dirname, '..', 'cursor-extension', 'media', 'icon.png');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#1a2332"/>
      <stop offset="100%" stop-color="#0d1219"/>
    </linearGradient>
  </defs>
  <rect width="128" height="128" rx="28" fill="url(#g)"/>
  <rect x="22" y="36" width="84" height="56" rx="10" fill="none" stroke="#E3DED3" stroke-width="5"/>
  <path d="M38 58h36M38 72h52" stroke="#E3DED3" stroke-width="5" stroke-linecap="round"/>
  <circle cx="96" cy="34" r="14" fill="#7BC67E"/>
  <circle cx="96" cy="34" r="6" fill="#0d1219"/>
</svg>`;

await sharp(Buffer.from(svg)).png().toFile(out);
console.log('wrote', out, fs.statSync(out).size);
