import { chromium, devices } from 'playwright';
import { readFile, mkdir, writeFile, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { probePage } from './probe.mjs';

const home = process.env.USERPROFILE || process.env.HOME;
const output = path.join(home, '.capy/work/tse-exploration/matrix');
const har = JSON.parse(await readFile(path.join(home, '.capy/files/file_01M87GFMJ6AZV51D0E4VH8WEFM/www.tse.jus.br.har'), 'utf8'));
const entry = har.log.entries.find(item => item.request.method === 'POST' && new URL(item.request.url).pathname.endsWith('/certidao-quitacao-eleitoral'));
const payload = JSON.parse(entry.request.postData.text);
const candidates = [
  process.env.ANDROID_HOME,
  process.env.ANDROID_SDK_ROOT,
  path.join(home, 'AppData/Local/Android/Sdk')
].filter(Boolean).map(root => path.join(root, 'platform-tools/adb.exe'));
let adbPath;
for (const candidate of candidates) {
  try { await access(candidate, constants.F_OK); adbPath = candidate; break; } catch {}
}
const lookup = spawnSync('where.exe', ['adb.exe'], { encoding: 'utf8', windowsHide: true });
if (!adbPath && lookup.status === 0) adbPath = lookup.stdout.trim().split(/\r?\n/)[0];
const results = [{
  cliente: 'Android nativo + CDP direto',
  executado: false,
  motivo: adbPath ? 'adb_encontrado_dispositivo_ainda_nao_validado' : 'adb_sdk_e_avd_nao_disponiveis_nos_caminhos_configurados',
  referencia: 'gabrielccac/certidoes: experiments/receita_direct_cdp_probe; requer SDK/API36 e emulador real'
}];

for (let attempt = 1; attempt <= 2; attempt++) {
  const started = performance.now();
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: false });
    const context = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await context.newPage();
    const result = await probePage(page, payload);
    const row = { cliente: 'Chrome desktop com emulação Pixel 7 (não Android real)', tentativa: attempt, versao: browser.version(), ...result, duracaoMs: Math.round(performance.now() - started) };
    results.push(row);
    console.log(JSON.stringify(row));
  } catch {
    const row = { cliente: 'Chrome desktop com emulação Pixel 7 (não Android real)', tentativa: attempt, erro: 'falha_de_infraestrutura', duracaoMs: Math.round(performance.now() - started) };
    results.push(row);
    console.log(JSON.stringify(row));
  } finally {
    await browser?.close().catch(() => {});
  }
}
await mkdir(output, { recursive: true });
await writeFile(path.join(output, 'mobile.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results[0]));
