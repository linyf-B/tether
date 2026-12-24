import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getTimeline } from '../lib/timeline.js';

const data = await getTimeline('cursor:7cd45939-8dc5-4b7c-8475-889291da8917', { limit: 20 });
const hits = (data.items || []).filter((item) => String(item.text || '').includes('Reload Window')).map((item) => item.kind);
console.log(JSON.stringify({ state: data.state || null, reloadText: hits.length, kinds: hits }));
