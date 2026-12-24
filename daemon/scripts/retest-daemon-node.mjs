import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';

const pid = String(fs.readFileSync(path.join(os.homedir(), '.tether', 'daemon.pid'), 'utf8')).trim();
const cmd = execSync(`powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine"`, { encoding: 'utf8' }).trim();
console.log(JSON.stringify({ pid: Number(pid), node25: /v25\.1\.0/i.test(cmd) }));
