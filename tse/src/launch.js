import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';

// Flags validadas com o Chrome real headful em Docker/Xvfb e Windows. Elas
// mantêm a janela ativa (sem throttling de renderer/timers) e reproduzem o
// ambiente de desktop que o antifraude do TSE espera (janela 1920x1080, pt-BR,
// WebGL por software via SwiftShader). Não remover --remote-allow-origins=*:
// o Playwright conecta ao CDP via WebSocket e o Chrome 111+ recusa origens
// sem essa flag.
export const CDP_CHROME_ARGS = [
  '--window-size=1920,1080',
  '--window-position=0,0',
  '--remote-allow-origins=*',
  '--no-first-run',
  '--no-service-autorun',
  '--disable-auto-reload',
  '--no-default-browser-check',
  '--homepage=about:blank',
  '--no-pings',
  '--wm-window-animations-disabled',
  '--animation-duration-scale=0',
  '--password-store=basic',
  '--deny-permission-prompts',
  '--disable-infobars',
  '--disable-breakpad',
  '--disable-prompt-on-repost',
  '--disable-password-generation',
  '--disable-ipc-flooding-protection',
  '--disable-background-timer-throttling',
  '--disable-search-engine-choice-screen',
  '--disable-backgrounding-occluded-windows',
  '--disable-client-side-phishing-detection',
  '--disable-top-sites',
  '--disable-translate',
  '--disable-renderer-backgrounding',
  '--disable-background-networking',
  '--disable-dev-shm-usage',
  '--disable-session-crashed-bubble',
  '--disable-features=IsolateOrigins,site-per-process,Translate,InsecureDownloadWarnings,DownloadBubble,DownloadBubbleV2,OptimizationTargetPrediction,OptimizationGuideModelDownloading,SidePanelPinning,UserAgentClientHint,PrivacySandboxSettings4',
  '--lang=pt-BR',
  '--enable-unsafe-swiftshader'
];

export function findChrome({ env = process.env, platform = process.platform, existsSyncImpl = existsSync } = {}) {
  const candidates = [env.TSE_CHROME_BIN, env.CHROME_BIN].filter(Boolean);
  if (platform === 'win32') {
    for (const base of [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]) {
      if (base) candidates.push(join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
    );
  } else if (platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
  } else {
    candidates.push(
      '/opt/google/chrome/google-chrome',
      '/opt/google/chrome/chrome',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome-beta',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser'
    );
  }
  return candidates.find(path => existsSyncImpl(path));
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export async function launchCdpBrowser({
  chromePath,
  spawnImpl = spawn,
  connectImpl = endpoint => chromium.connectOverCDP(endpoint, { timeout: 20000 }),
  fetchImpl = fetch,
  freePortImpl = freePort,
  mkdtempImpl = prefix => mkdtemp(prefix),
  rmImpl = rm,
  existsSyncImpl = existsSync,
  env = process.env,
  platform = process.platform,
  startupTimeoutMs = 30000,
  pollMs = 150,
  exitWaitMs = 10000,
  sleepImpl = sleep
} = {}) {
  const chrome = chromePath || findChrome({ env, platform, existsSyncImpl });
  if (!chrome) throw new Error('CDP launch failed: Chrome não encontrado. Defina TSE_CHROME_BIN.');
  const profile = await mkdtempImpl(join(tmpdir(), 'tse-cdp-'));
  const cleanupProfile = () => rmImpl(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
  let port;
  try {
    port = await freePortImpl();
  } catch {
    await cleanupProfile();
    throw new Error('CDP launch failed: não foi possível reservar uma porta local.');
  }
  const childEnv = { ...env };
  delete childEnv.OPENROUTER_API_KEY;
  delete childEnv.TSE_API_AUTHORIZATION;
  const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, ...CDP_CHROME_ARGS, 'about:blank'];
  let child;
  try {
    child = spawnImpl(chrome, args, { env: childEnv, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false });
  } catch {
    await cleanupProfile();
    throw new Error('CDP launch failed: não foi possível iniciar o Chrome.');
  }
  let exited = false;
  const exitPromise = new Promise(resolve => {
    const done = () => { exited = true; resolve(); };
    child.once?.('exit', done);
    child.once?.('error', done);
  });
  let stderr = '';
  child.stderr?.setEncoding?.('utf8');
  child.stderr?.on?.('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  child.stderr?.on?.('error', () => {});
  const cause = () => stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean).pop();
  const killTree = async () => {
    if (exited || !child) return;
    if (platform === 'win32' && child.pid) {
      await new Promise(resolve => {
        let killer;
        try {
          killer = spawnImpl('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } catch {
          resolve();
          return;
        }
        if (!killer || typeof killer.once !== 'function') {
          resolve();
          return;
        }
        killer.once('error', resolve);
        killer.once('exit', resolve);
      });
    } else {
      try { child.kill?.('SIGKILL'); } catch {}
    }
  };
  const endpoint = `http://127.0.0.1:${port}`;
  try {
    const deadline = Date.now() + startupTimeoutMs;
    let ready = false;
    while (Date.now() < deadline) {
      if (exited) throw new Error('Chrome encerrou antes de abrir o CDP.');
      try {
        const response = await fetchImpl(`${endpoint}/json/version`, { signal: AbortSignal.timeout(Math.max(1, Math.min(1500, startupTimeoutMs))) });
        if (response.ok) {
          ready = true;
          break;
        }
      } catch {}
      await sleepImpl(pollMs);
    }
    if (!ready) throw new Error('Tempo esgotado aguardando o CDP.');
    const browser = await connectImpl(endpoint);
    const context = browser.contexts()[0];
    if (!context) {
      await browser.close().catch(() => {});
      throw new Error('Chrome abriu sem contexto padrão.');
    }
    let closed = false;
    return {
      newContext: async () => context,
      close: async () => {
        if (closed) return;
        closed = true;
        try {
          try {
            const session = await browser.newBrowserCDPSession();
            await session.send('Browser.close').catch(() => {});
          } catch {}
          await browser.close().catch(() => {});
          if (!exited) {
            await killTree();
            await Promise.race([exitPromise, sleepImpl(exitWaitMs)]);
          }
        } finally {
          await cleanupProfile();
        }
      }
    };
  } catch {
    await killTree();
    await Promise.race([exitPromise, sleepImpl(Math.min(1000, exitWaitMs))]);
    await cleanupProfile();
    const reason = cause();
    throw new Error(`CDP launch failed. Check TSE_CHROME_BIN and installed Chrome.${reason ? ` Cause: ${reason}` : ''}`);
  }
}
