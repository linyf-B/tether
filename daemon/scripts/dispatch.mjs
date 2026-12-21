import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { recordDispatched } from '../lib/dispatch-registry.js';

function parseArgs(argv) {
  const out = { workspace: null, brief: null, model: 'composer-2.5' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--workspace' && argv[i + 1]) {
      out.workspace = argv[++i];
    } else if (a === '--brief' && argv[i + 1]) {
      out.brief = argv[++i];
    } else if (a === '--model' && argv[i + 1]) {
      out.model = argv[++i];
    } else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/dispatch.mjs --workspace <dir> --brief "<prompt>" [--model composer-2.5]');
      process.exit(0);
    }
  }
  return out;
}

function resolveCursorAgent() {
  if (process.env.CURSOR_AGENT) return process.env.CURSOR_AGENT;
  if (process.platform === 'win32') return 'cursor-agent.cmd';
  return 'cursor-agent';
}

function sessionIdFromEvent(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.session_id) return obj.session_id;
  if (obj.sessionId) return obj.sessionId;
  return null;
}

const { workspace, brief, model } = parseArgs(process.argv.slice(2));
if (!workspace || !brief) {
  console.error('Missing --workspace or --brief');
  process.exit(2);
}

const agent = resolveCursorAgent();
const child = spawn(
  agent,
  [
    '-p',
    '--output-format',
    'stream-json',
    '--trust',
    '--workspace',
    workspace,
    '--model',
    model,
    brief,
  ],
  {
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: process.platform === 'win32',
    env: process.env,
  },
);

let sessionId = null;
let runSuccess = false;

const rl = readline.createInterface({ input: child.stdout });
rl.on('line', (line) => {
  process.stdout.write(`${line}\n`);
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const ev = JSON.parse(trimmed);
    const sid = sessionIdFromEvent(ev);
    if (sid) sessionId = sid;
    if (ev.type === 'result' && ev.subtype === 'success') {
      runSuccess = true;
      if (sid) sessionId = sid;
    }
  } catch {
    /* non-json line */
  }
});

child.on('close', (code) => {
  rl.close();
  if (code === 0 && runSuccess && sessionId) {
    recordDispatched({
      sessionId,
      at: Date.now(),
      workspace,
      model,
      brief: brief.slice(0, 200),
    });
  }
  process.exit(code ?? 1);
});

child.on('error', (err) => {
  console.error(err.message);
  process.exit(1);
});