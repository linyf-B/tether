import os from 'node:os';

async function getSharp() {
  try {
    const mod = await import('sharp');
    return mod.default;
  } catch {
    return null;
  }
}

function isCursorWindow(win) {
  const title = String(win?.title || '');
  const owner = String(win?.owner?.name || '');
  if (/cursor/i.test(owner)) return true;
  if (/\s-\sCursor$/i.test(title)) return true;
  if (/Cursor$/i.test(title) && title.length > 6) return true;
  return title.toLowerCase() === 'cursor';
}

/**
 * 截取 Windows 上 Cursor 主窗口（屏幕裁剪，非 Tether 自绘图）。
 */
export async function captureCursorWindowPng() {
  if (process.platform !== 'win32') {
    return { ok: false, error: 'Cursor 窗口截图当前仅支持 Windows' };
  }

  let activeWin;
  let screenshotDesktop;
  try {
    activeWin = (await import('active-win')).default;
    screenshotDesktop = (await import('screenshot-desktop')).default;
  } catch (e) {
    return { ok: false, error: `缺少截屏依赖，请在 tools/tether 执行 npm install：${e.message}` };
  }

  const win = await activeWin({ screenRecordingPermission: false, accessibilityPermission: false });
  if (!win || !isCursorWindow(win)) {
    return {
      ok: false,
      error: '前台窗口不是 Cursor。请先点一下 Cursor 里要对准的 Agent 聊天，再发「截图」。',
    };
  }

  const { x, y, width, height } = win.bounds || {};
  if (!(width > 80 && height > 80)) {
    return { ok: false, error: 'Cursor 窗口尺寸异常' };
  }

  const displays = win.screen || {};
  let full;
  try {
    full = await screenshotDesktop({
      format: 'png',
      screen: displays.id,
    });
  } catch {
    full = await screenshotDesktop({ format: 'png' });
  }

  const sharp = await getSharp();
  if (!sharp) {
    return { ok: false, error: '缺少 sharp，请在 tools/tether 执行 npm install' };
  }

  try {
    const meta = await sharp(full).metadata();
    const imgW = meta.width || 0;
    const imgH = meta.height || 0;
    const left = Math.max(0, Math.min(Math.round(x), imgW - 1));
    const top = Math.max(0, Math.min(Math.round(y), imgH - 1));
    const w = Math.min(Math.round(width), imgW - left);
    const h = Math.min(Math.round(height), imgH - top);
    if (w < 80 || h < 80) {
      return { ok: false, error: '裁剪区域过小，请确认 Cursor 未最小化' };
    }

    let buffer = await sharp(full)
      .extract({ left, top, width: w, height: h })
      .png({ compressionLevel: 9 })
      .toBuffer();

    if (buffer.length > 1.9 * 1024 * 1024) {
      buffer = await sharp(buffer).resize({ width: 1400, withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    }
    if (buffer.length > 2 * 1024 * 1024) {
      return { ok: false, error: '截图超过企微 2MB，请缩小 Cursor 窗口后重试' };
    }
    return { ok: true, buffer, title: win.title };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}