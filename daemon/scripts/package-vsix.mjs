/**
 * 打可独立安装的 Cursor 插件：内置 Daemon 运行时 + 生产依赖 +（Windows）便携 Node + APK
 *
 *   node scripts/package-vsix.mjs
 *
 * 产出：extension/tether-*.vsix
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import https from 'node:https';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const REPO = path.join(ROOT, '..');
const EXT = path.join(REPO, 'extension');
const BUNDLED = path.join(EXT, 'bundled-tether');
const NODE_VER = process.env.TETHER_PORTABLE_NODE_VER || '20.19.6';

const COPY_DIRS = ['lib', 'scripts', 'hooks', 'public'];
const COPY_FILES = ['server.js', 'package.json', 'package-lock.json'];

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || ROOT,
      stdio: 'inherit',
      windowsHide: true,
      shell: opts.shell || false,
      env: { ...process.env, ...(opts.env || {}) },
    });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} → ${code}`));
    });
  });
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const get = (u, n = 0) => {
      https.get(u, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
          if (n > 8) return reject(new Error('too many redirects'));
          return get(res.headers.location, n + 1);
        }
        if (res.statusCode !== 200) {
          reject(new Error(`download ${res.statusCode} ${u}`));
          res.resume();
          return;
        }
        const out = createWriteStream(dest);
        pipeline(res, out).then(resolve).catch(reject);
      }).on('error', reject);
    };
    get(url);
  });
}

async function rimraf(p) {
  await fsp.rm(p, { recursive: true, force: true });
}

async function copyDir(src, dest) {
  await fsp.mkdir(dest, { recursive: true });
  await fsp.cp(src, dest, { recursive: true, force: true });
}

async function stageRuntime() {
  console.log('→ stage bundled-tether');
  await rimraf(BUNDLED);
  await fsp.mkdir(BUNDLED, { recursive: true });

  for (const f of COPY_FILES) {
    const src = path.join(ROOT, f);
    if (fs.existsSync(src)) {
      await fsp.copyFile(src, path.join(BUNDLED, f));
    }
  }
  for (const d of COPY_DIRS) {
    const src = path.join(ROOT, d);
    if (fs.existsSync(src)) {
      await copyDir(src, path.join(BUNDLED, d));
    }
  }

  // 去掉开发垃圾
  for (const junk of ['public/_acc', 'public/_acc2', 'public/_acc3', 'public/_acc4', 'public/_acc5',
    'public/_d.html', 'public/_d2.html', 'public/_d3.html', 'public/_m.html', 'public/_v.html', 'public/_w.html']) {
    await rimraf(path.join(BUNDLED, junk));
  }

  // cloudflared（有则打进包，避免首次开隧道再下）
  const cfSrc = path.join(ROOT, 'bin', 'cloudflared.exe');
  if (fs.existsSync(cfSrc)) {
    const cfDestDir = path.join(BUNDLED, 'bin');
    await fsp.mkdir(cfDestDir, { recursive: true });
    await fsp.copyFile(cfSrc, path.join(cfDestDir, 'cloudflared.exe'));
    console.log('  cloudflared ←', cfSrc);
  } else {
    console.warn('  无 bin/cloudflared.exe（首次开隧道将自动下载）');
  }

  // APK
  const apkSrcCandidates = [
    path.join(REPO, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'tether-debug.apk'),
    path.join(REPO, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'),
  ];
  const apkSrc = apkSrcCandidates.find((p) => fs.existsSync(p));
  const apkDestDir = path.join(BUNDLED, 'public', 'download');
  await fsp.mkdir(apkDestDir, { recursive: true });
  if (apkSrc) {
    await fsp.copyFile(apkSrc, path.join(apkDestDir, 'tether.apk'));
    console.log('  APK ←', apkSrc);
  } else {
    console.warn('  未找到 APK，配对页下载将 404（可先跑 android/build-apk.cmd）');
    await fsp.writeFile(
      path.join(apkDestDir, 'README.txt'),
      'tether.apk missing at package time. Rebuild APK then re-run package-vsix.\n',
      'utf8',
    );
  }

  // 直接复制已编译好的 node_modules（避免打包机再编 active-win/sharp 原生模块）
  const rootNm = path.join(ROOT, 'node_modules');
  if (!fs.existsSync(rootNm)) {
    throw new Error('请先在 daemon 目录执行 npm install，再 package:vsix');
  }
  console.log('→ copy node_modules from daemon');
  await copyDir(rootNm, path.join(BUNDLED, 'node_modules'));

  // 便携 Node（Windows x64）
  if (process.platform === 'win32') {
    await ensurePortableNode();
  } else {
    console.log('  跳过便携 Node（非 Windows 打包机；目标机需系统 Node）');
  }

  await fsp.writeFile(
    path.join(BUNDLED, 'BUNDLE.json'),
    JSON.stringify({
      builtAt: new Date().toISOString(),
      nodeVer: process.platform === 'win32' ? NODE_VER : null,
      hasApk: fs.existsSync(path.join(apkDestDir, 'tether.apk')),
      rootHint: 'bundled-tether inside vsix',
    }, null, 2),
    'utf8',
  );
}

async function ensurePortableNode() {
  const nodeDir = path.join(BUNDLED, 'node');
  const nodeExe = path.join(nodeDir, 'node.exe');
  if (fs.existsSync(nodeExe)) {
    console.log('  portable node exists');
    return;
  }
  const zipName = `node-v${NODE_VER}-win-x64.zip`;
  const url = `https://nodejs.org/dist/v${NODE_VER}/${zipName}`;
  const tmpZip = path.join(ROOT, '.cache', zipName);
  await fsp.mkdir(path.dirname(tmpZip), { recursive: true });
  if (!fs.existsSync(tmpZip)) {
    console.log('→ download portable Node', NODE_VER);
    await download(url, tmpZip);
  } else {
    console.log('  use cached', tmpZip);
  }

  const extractDir = path.join(ROOT, '.cache', `node-v${NODE_VER}-win-x64`);
  await rimraf(extractDir);
  // PowerShell Expand-Archive
  await run('powershell.exe', [
    '-NoProfile', '-Command',
    `Expand-Archive -LiteralPath '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${path.dirname(extractDir).replace(/'/g, "''")}' -Force`,
  ], { shell: false });

  const extracted = path.join(path.dirname(extractDir), `node-v${NODE_VER}-win-x64`);
  if (!fs.existsSync(path.join(extracted, 'node.exe'))) {
    throw new Error(`portable node extract failed: ${extracted}`);
  }
  await fsp.mkdir(nodeDir, { recursive: true });
  // 只拷贝运行必需
  for (const name of ['node.exe', 'LICENSE', 'README.md']) {
    const s = path.join(extracted, name);
    if (fs.existsSync(s)) await fsp.copyFile(s, path.join(nodeDir, name));
  }
  // 部分原生模块可能需要同目录 dll；node 发行包根目录还有少量文件
  for (const name of await fsp.readdir(extracted)) {
    if (/\.dll$/i.test(name) || /^icudtl/i.test(name)) {
      await fsp.copyFile(path.join(extracted, name), path.join(nodeDir, name));
    }
  }
  console.log('  portable node →', nodeExe);
}

async function packageExtension() {
  console.log('→ vsce package');
  const require = createRequire(path.join(EXT, 'package.json'));
  let vsceBin;
  try {
    vsceBin = require.resolve('@vscode/vsce/vsce');
  } catch {
    vsceBin = null;
  }
  if (vsceBin) {
    await run(process.execPath, [vsceBin, 'package', '--no-dependencies', '--allow-missing-repository'], { cwd: EXT });
  } else {
    await run(
      process.platform === 'win32' ? 'npx.cmd' : 'npx',
      ['--yes', '@vscode/vsce', 'package', '--no-dependencies', '--allow-missing-repository'],
      { cwd: EXT, shell: process.platform === 'win32' },
    );
  }
  const vsix = (await fsp.readdir(EXT)).filter((f) => f.endsWith('.vsix'));
  console.log('✓ done:', vsix.map((f) => path.join(EXT, f)).join(', '));
}

async function main() {
  await stageRuntime();
  await packageExtension();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
