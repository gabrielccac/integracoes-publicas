import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

export async function launchSeleniumBaseBrowser({ python = process.env.TSE_PYTHON || 'python', spawnImpl = spawn, connectImpl = endpoint => chromium.connectOverCDP(endpoint, { timeout: 20000 }) } = {}) {
  const env = { ...process.env };
  delete env.OPENROUTER_API_KEY;
  delete env.TSE_API_AUTHORIZATION;
  const child = spawnImpl(python, ['-u', fileURLToPath(new URL('./launch_browser.py', import.meta.url))], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let exited = false;
  const exit = new Promise(resolve => {
    child.once('exit', () => { exited = true; resolve(); });
    child.once('error', () => { exited = true; resolve(); });
  });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.stderr.on('error', () => {});
  const cause = () => stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean).pop();
  let stop;
  const closeProcess = () => stop ||= (async () => {
    if (exited) return;
    child.stdin.end('\n');
    const timer = setTimeout(() => {
      if (exited) return;
      if (process.platform === 'win32' && child.pid) {
        const killer = spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => { child.kill(); });
      } else child.kill();
    }, 10000);
    try { await exit; } finally { clearTimeout(timer); }
  })();
  let timer;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error()), 120000);
      let output = '';
      child.once('error', reject);
      child.once('exit', () => reject(new Error()));
      child.stdout.on('data', chunk => {
        output += chunk.toString();
        if (output.length > 8192) return reject(new Error());
        if (!output.includes('\n')) return;
        try {
          const value = JSON.parse(output.split('\n')[0]).endpoint;
          const url = new URL(value);
          if (!['http:', 'ws:'].includes(url.protocol) || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password) throw new Error();
          resolve(value);
        } catch { reject(new Error()); }
      });
    });
    clearTimeout(timer);
    const browser = await connectImpl(endpoint);
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close().catch(() => {});
      throw new Error();
    }
    return {
      newContext: async () => context,
      close: async () => {
        try {
          const session = await browser.newBrowserCDPSession();
          await session.send('Browser.close').catch(() => {});
          await browser.close().catch(() => {});
        } catch {} finally { await closeProcess(); }
      }
    };
  } catch {
    await closeProcess();
    const reason = cause();
    throw new Error(`SeleniumBase/CDP launch failed. Check TSE_PYTHON and requirements-browser.txt.${reason ? ` Cause: ${reason}` : ''}`);
  } finally {
    clearTimeout(timer);
  }
}
