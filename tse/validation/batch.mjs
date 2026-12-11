import '../src/env.js';
import { readFile, readdir, mkdir, writeFile, appendFile } from 'node:fs/promises';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { homedir, release } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, firefox, webkit } from 'playwright';
import { CertificateBrowserClient } from '../src/browser.js';
import { eleitorSchema } from '../src/tse.js';
import { launchSeleniumBaseBrowser } from '../src/launch.js';
import { sanitizeLogRecord } from '../src/logging.js';

const root = fileURLToPath(new URL('../', import.meta.url));
async function fingerprintSources() {
  const files = (await readdir(path.join(root, 'src'))).filter(name => name.endsWith('.js')).map(name => `src/${name}`);
  files.push('src/launch_browser.py', 'package-lock.json', 'validation/batch.mjs');
  const fingerprints = {};
  for (const file of files.sort()) fingerprints[file] = createHash('sha256').update(await readFile(path.join(root, file))).digest('hex');
  return fingerprints;
}
const moduleFingerprint = await fingerprintSources();
const certPath = '/eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral';
const authPath = '/eleitor-oauth/oauth/token';
const exec = promisify(execFile);
const help = `Usage: node validation/batch.mjs [options]
  --engine chromium|firefox|webkit   --channel chrome|msedge|chromium
  --launch-mode seleniumbase-cdp|playwright
  --emission-mode http|browser     --repeat 1..10
  --cooldown-ms 30000..600000      minimum pause between runs (default 30000)
  --har PRIVATE_PATH              (or TSE_HAR_PATH)
  --output PRIVATE_DIRECTORY      (or TSE_VALIDATION_OUTPUT_DIR; outside repository)
  --headless | --headful          --timeout-ms 10000..600000
  --check                         validate configuration/HAR without live requests
  --diagnostics                   save private challenge crops/selection/clicks;
                                  end unattended runs when solver needs manual input
Defaults follow production environment, with chromium/chrome/seleniumbase-cdp,
headful, one run. PDFs remain private under output; no payload/images are exported.
Each run writes summary.json, events.jsonl and native sanitized production.jsonl.
Use npm run logs:report -- PRIVATE_RUN/production.jsonl for the native summaries.
Example: npm test && node validation/batch.mjs --emission-mode http --repeat 1
Memory: Node RSS is sampled every 2 seconds. Chromium RSS uses only PIDs reported
by that browser's CDP SystemInfo.getProcessInfo, never whole-machine RAM. Summed
RSS can double-count shared pages, excludes the Python launcher and unreported
children, is not private memory, and sampling may miss peaks. Firefox/WebKit
browser RSS is unavailable. Timings include observer/model work and final cleanup.
SHA256 source fingerprints cover module startup, run start and run end (not .env).
Unchanged fingerprints cannot rule out a transient edit or import-time race.
HTTP 429 from TSE/hCaptcha/vision stops the batch; vision 401/402/403 also stops
it instead of consuming further requests with invalid credentials or no budget.
`;

export function parseArgs(args) {
  const values = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (['--help', '--check', '--headless', '--headful', '--diagnostics'].includes(key)) values[key] = true;
    else if (['--engine', '--channel', '--launch-mode', '--emission-mode', '--repeat', '--har', '--output', '--timeout-ms', '--cooldown-ms'].includes(key) && args[i + 1] && !args[i + 1].startsWith('--')) values[key] = args[++i];
    else throw new Error('invalid_arguments');
  }
  const engine = values['--engine'] || process.env.TSE_BROWSER_ENGINE || 'chromium';
  const channel = values['--channel'] || process.env.TSE_BROWSER_CHANNEL || 'chrome';
  const launchMode = values['--launch-mode'] || process.env.TSE_BROWSER_LAUNCH || (engine === 'chromium' && channel === 'chrome' ? 'seleniumbase-cdp' : 'playwright');
  const emissionMode = values['--emission-mode'] || process.env.TSE_EMISSION_MODE || 'browser';
  const repeat = Number(values['--repeat'] || 1);
  const timeout = Number(values['--timeout-ms'] || 240000);
  const cooldownMs = Number(values['--cooldown-ms'] || 30000);
  const headless = values['--headful'] ? false : Boolean(values['--headless'] || process.env.TSE_HEADLESS === '1');
  if (!['chromium', 'firefox', 'webkit'].includes(engine) || !['chrome', 'msedge', 'chromium'].includes(channel) || !['seleniumbase-cdp', 'playwright'].includes(launchMode) || !['http', 'browser'].includes(emissionMode) || !Number.isInteger(repeat) || repeat < 1 || repeat > 10 || !Number.isInteger(timeout) || timeout < 10000 || timeout > 600000 || !Number.isInteger(cooldownMs) || cooldownMs < 30000 || cooldownMs > 600000 || values['--headless'] && values['--headful'] || launchMode === 'seleniumbase-cdp' && (engine !== 'chromium' || channel !== 'chrome' || headless)) throw new Error('invalid_arguments');
  const output = path.resolve(values['--output'] || process.env.TSE_VALIDATION_OUTPUT_DIR || path.join(homedir(), '.capy', 'work', 'tse-validation', randomUUID()));
  const relative = path.relative(root, output);
  if (!relative || !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)) throw new Error('output_must_be_private_outside_repository');
  return { engine, channel, launchMode, emissionMode, repeat, timeout, cooldownMs, headless, diagnostics: Boolean(values['--diagnostics']), har: values['--har'] || process.env.TSE_HAR_PATH, output, check: Boolean(values['--check']), help: Boolean(values['--help']) };
}

export function stopReasonForHttp(source, status) {
  if (['tse', 'captcha', 'vision'].includes(source) && status === 429) return 'rate_limited';
  if (source === 'vision' && status === 402) return 'provider_budget_exhausted';
  if (source === 'vision' && [401, 403].includes(status)) return 'provider_auth_failed';
  return null;
}

async function loadPayload(harPath) {
  if (!harPath) throw new Error('har_path_required');
  const har = JSON.parse(await readFile(harPath, 'utf8'));
  const entry = har?.log?.entries?.find(item => {
    try { return item.request.method === 'POST' && new URL(item.request.url).pathname === certPath; } catch { return false; }
  });
  return eleitorSchema.parse(JSON.parse(entry?.request?.postData?.text));
}

function isEndpoint(raw, pathname) {
  try { const url = new URL(raw); return url.origin === 'https://cad-api.tse.jus.br' && url.pathname === pathname; } catch { return false; }
}

async function browserRss(pids) {
  if (!pids.length) return null;
  if (process.platform === 'win32') {
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$v = Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Measure-Object -Property WorkingSet64 -Sum; if ($v.Count -gt 0) { $v.Sum }`], { windowsHide: true, timeout: 4000, maxBuffer: 8192 });
    return /^\d+\s*$/.test(stdout) ? Number(stdout.trim()) : null;
  }
  if (process.platform !== 'linux') return null;
  const sizes = await Promise.all(pids.map(async pid => {
    try { return Number(/^VmRSS:\s+(\d+)\s+kB$/m.exec(await readFile(`/proc/${pid}/status`, 'utf8'))?.[1] || 0) * 1024; } catch { return 0; }
  }));
  return sizes.reduce((a, b) => a + b, 0) || null;
}

export async function runOnce(config, payload, index) {
  if (process.env.TSE_LOG_LEVEL === 'off') throw new Error('volume_requires_logging');
  const started = performance.now();
  const runStartFingerprint = await fingerprintSources();
  const runId = randomUUID();
  const directory = path.join(config.output, runId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const tasks = [];
  const events = [];
  const productionRecords = [];
  const providerTokens = new Set();
  const authTokens = new Set();
  const modelFormats = new Set();
  let cdp;
  let timer;
  let sampling;
  let browserVersion = null;
  let modelCalls = 0;
  let nativeRequests = 0;
  let nativeAborted = 0;
  let httpRequests = 0;
  let nodeRssPeakBytes = process.memoryUsage().rss;
  let browserRssPeakBytes = null;
  let stopReason = null;
  let stopping;
  let solverStopped = false;
  const stopForHttp = (source, status) => {
    const reason = stopReasonForHttp(source, status);
    if (!reason) return;
    stopReason ||= reason;
    stopping ||= client.close().catch(() => {});
  };
  const event = value => events.push({ elapsedMs: Math.round(performance.now() - started), ...value });
  const onLog = value => {
      try {
        const sanitized = sanitizeLogRecord(value);
        if (!sanitized) return;
        productionRecords.push(sanitized);
        if (sanitized.event === 'vision.response') stopForHttp('vision', sanitized.vision_http);
        if (sanitized.event === 'diagnostic.failed' || ['diagnostic_write_failed', 'diagnostic_limit'].includes(sanitized.error_code)) {
          stopReason ||= 'diagnostic_failed';
          stopping ||= client.close().catch(() => {});
        } else if (config.diagnostics && sanitized.event === 'captcha.manual') {
          solverStopped = true;
          stopping ||= client.close().catch(() => {});
        }
        const { schema_version, timestamp, event: name, session_id, seq, ...safe } = sanitized;
        event({ stage: 'production', name, ...safe });
        if (value.event === 'vision.started' && ['grade3x3', 'pontos_canvas'].includes(value.format)) {
          modelCalls++;
          modelFormats.add(value.format);
          event({ stage: 'model', call: modelCalls, format: value.format });
        }
        if (value.event === 'vision.response' && Number.isInteger(value.vision_http) && value.vision_http >= 100 && value.vision_http <= 599) event({ stage: 'model_http', http: value.vision_http });
      } catch {}
  };
  const enqueue = task => tasks.push(task.catch(() => { event({ stage: 'observer', result: 'unavailable' }); }));
  const sample = () => {
    if (sampling) return;
    sampling = (async () => {
      nodeRssPeakBytes = Math.max(nodeRssPeakBytes, process.memoryUsage().rss);
      if (!cdp) return;
      const info = await cdp.send('SystemInfo.getProcessInfo');
      const pids = [...new Set(info.processInfo.map(item => item.id).filter(pid => Number.isSafeInteger(pid) && pid > 0))];
      const bytes = await browserRss(pids);
      if (bytes !== null) browserRssPeakBytes = Math.max(browserRssPeakBytes || 0, bytes);
    })().catch(() => {}).finally(() => { sampling = undefined; });
  };
  const observePage = page => {
    const route = page.route.bind(page);
    page.route = (url, handler, ...args) => route(url, (requestRoute, request) => handler(new Proxy(requestRoute, {
      get(target, key) {
        if (key === 'abort') return async (...abortArgs) => {
          const result = await target.abort(...abortArgs);
          if (isEndpoint(target.request().url(), certPath) && target.request().method() === 'POST') { nativeAborted++; event({ stage: 'native_pdf', result: 'aborted' }); }
          return result;
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    }), request), ...args);
    page.on('request', request => {
      if (isEndpoint(request.url(), certPath) && request.method() === 'POST') nativeRequests++;
    });
    page.on('response', response => enqueue((async () => {
      const url = new URL(response.url());
      if (url.hostname === 'tse.jus.br' || url.hostname.endsWith('.tse.jus.br')) stopForHttp('tse', response.status());
      if (url.hostname === 'hcaptcha.com' || url.hostname.endsWith('.hcaptcha.com')) stopForHttp('captcha', response.status());
      if ((url.hostname === 'hcaptcha.com' || url.hostname.endsWith('.hcaptcha.com')) && /\/(getcaptcha|checkcaptcha)\//.test(url.pathname)) {
        const body = await response.json().catch(() => undefined);
        if (typeof body?.generated_pass_UUID === 'string') providerTokens.add(body.generated_pass_UUID);
        event({ stage: 'captcha_provider', operation: url.pathname.includes('/checkcaptcha/') ? 'check' : 'get', http: response.status(), pass: typeof body?.pass === 'boolean' ? body.pass : null, tokenGenerated: Boolean(body?.generated_pass_UUID) });
      }
      if (isEndpoint(response.url(), authPath) && response.request().method() === 'POST') {
        const token = new URLSearchParams(response.request().postData() || '').get('token_captcha');
        if (token) authTokens.add(token);
        event({ stage: 'auth', http: response.status(), captchaSent: Boolean(token) });
      }
      if (isEndpoint(response.url(), certPath) && response.request().method() === 'POST') event({ stage: 'native_pdf', http: response.status() });
    })()));
  };
  const client = new CertificateBrowserClient({
    engine: config.engine, channel: config.channel, launchMode: config.launchMode,
    emissionMode: config.emissionMode, headless: config.headless, timeout: config.timeout,
    onLog,
    outputDir: path.join(directory, 'pdf'), captchaMode: 'auto',
    ...(config.diagnostics ? { diagnosticDir: path.join(directory, 'diagnostics') } : {}),
    browserType: { launch: async options => {
      const browser = config.launchMode === 'seleniumbase-cdp'
        ? await launchSeleniumBaseBrowser({ headless: config.headless })
        : await ({ chromium, firefox, webkit }[config.engine]).launch({ ...options, headless: config.headless });
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (...args) => {
        const context = await newContext(...args);
        const actual = context.browser?.() || browser;
        browserVersion = actual.version?.() || null;
        if (config.engine === 'chromium') cdp = await actual.newBrowserCDPSession?.().catch(() => undefined);
        context.on('page', observePage);
        const post = context.request.post.bind(context.request);
        context.request.post = async (url, options) => {
          if (!isEndpoint(url, certPath)) return post(url, options);
          httpRequests++;
          event({ stage: 'http_pdf', result: 'requested' });
          const response = await post(url, options);
          event({ stage: 'http_pdf', http: response.status() });
          return response;
        };
        sample();
        return context;
      };
      return browser;
    } }
  });
  let state;
  let failure = null;
  timer = setInterval(sample, 2000);
  try {
    state = await client.start(payload);
    const deadline = performance.now() + config.timeout;
    while (!['concluido', 'erro', 'cancelado'].includes(state.status)) {
      if (performance.now() > deadline) { failure = 'harness_timeout'; break; }
      await delay(1000);
      state = await client.getSession(state.sessao);
    }
  } catch { failure = 'execution_failed'; }
  finally {
    await client.close().catch(() => { failure ||= 'cleanup_failed'; });
    await stopping;
    clearInterval(timer);
    await sampling;
    await Promise.allSettled(tasks);
    await cdp?.detach().catch(() => {});
    if (state?.sessao) state = await client.getSession(state.sessao).catch(() => undefined);
  }
  const runEndFingerprint = await fingerprintSources();
  const sourceChangedDuringRun = JSON.stringify(runStartFingerprint) !== JSON.stringify(runEndFingerprint);
  const terminal = productionRecords.findLast(record => record.event === 'emission.summary');
  const summary = {
    schemaVersion: 1, runId, index, os: { platform: process.platform, release: release(), arch: process.arch },
    versions: { node: process.version, playwright: createRequire(import.meta.url)('playwright/package.json').version, browser: browserVersion },
    engine: config.engine, channel: config.channel, launchMode: config.launchMode, emissionMode: config.emissionMode, headless: config.headless,
    elapsedMs: Math.round(performance.now() - started), result: stopReason || failure || (solverStopped ? 'solver_stopped' : ['concluido', 'erro', 'cancelado'].includes(state?.status) ? state.status : 'unknown'),
    diagnostics: Boolean(config.diagnostics), captureCode: terminal?.capture_code ?? null, solverReason: terminal?.solver_reason ?? null,
    stopReason, authHttp: terminal?.auth_http ?? null, pdfHttp: terminal?.pdf_http ?? null, providerPass: terminal?.provider_pass ?? null,
    errorCode: terminal?.error_code ?? null, diagnosis: terminal?.diagnosis ?? null, cleanupOk: terminal?.cleanup_ok ?? null,
    modelCalls: Math.max(modelCalls, Number.isSafeInteger(state?.solver?.rodadas) ? state.solver.rodadas : 0), modelFormats: [...modelFormats], pdfBytes: Number.isSafeInteger(state?.resultado?.bytes) ? state.resultado.bytes : null,
    tokenCorrelation: authTokens.size ? [...authTokens].every(token => providerTokens.has(token)) : null,
    requests: { nativePdf: nativeRequests, nativeAborted, httpPdf: httpRequests },
    duplicatePrevention: config.emissionMode === 'http' ? { singleHttpRequest: httpRequests === 1, nativeEmissionBlocked: nativeRequests > 0 && nativeAborted === nativeRequests } : null,
    sourceChangedDuringRun, moduleSnapshotMayDiffer: sourceChangedDuringRun || JSON.stringify(moduleFingerprint) !== JSON.stringify(runStartFingerprint),
    sourceFingerprint: { algorithm: 'sha256', moduleStart: moduleFingerprint, runStart: runStartFingerprint, runEnd: runEndFingerprint },
    memory: { nodeRssPeakBytes, browserRssPeakBytes, browserMethod: browserRssPeakBytes === null ? 'unavailable' : 'cdp_process_ids_summed_rss', sampleIntervalMs: 2000 }
  };
  providerTokens.clear();
  authTokens.clear();
  await writeFile(path.join(directory, 'events.jsonl'), events.map(value => JSON.stringify({ schemaVersion: 1, runId, ...value })).join('\n') + '\n', { mode: 0o600 });
  await writeFile(path.join(directory, 'production.jsonl'), productionRecords.map(value => JSON.stringify(value)).join('\n') + '\n', { mode: 0o600 });
  await writeFile(path.join(directory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  await appendFile(path.join(config.output, 'runs.jsonl'), JSON.stringify(summary) + '\n', { mode: 0o600 });
  return summary;
}

export async function runBatch(config, payload, { run = runOnce, pause = delay, report = summary => console.log(JSON.stringify(summary)) } = {}) {
  const summaries = [];
  for (let index = 1; index <= config.repeat; index++) {
    if (index > 1) await pause(config.cooldownMs);
    const summary = await run(config, payload, index);
    summaries.push(summary);
    report(summary);
    if (summary.stopReason || summary.sourceChangedDuringRun || summary.moduleSnapshotMayDiffer || summary.cleanupOk === false) break;
  }
  return summaries;
}

export async function main(args = process.argv.slice(2)) {
  if (args.includes('--help')) { console.log(help); return; }
  try {
    const config = parseArgs(args);
    const payload = await loadPayload(config.har);
    if (config.check) { console.log(JSON.stringify({ schemaVersion: 1, result: 'configuration_valid', liveRequests: 0 })); return; }
    const summaries = await runBatch(config, payload);
    if (summaries.length !== config.repeat || summaries.some(summary => summary.result !== 'concluido')) process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ schemaVersion: 1, result: 'configuration_or_harness_failed' }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
