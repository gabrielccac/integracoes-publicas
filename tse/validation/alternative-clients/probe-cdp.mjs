import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright';
import { probePage, officialUrl } from '../probe.mjs';

const harPath = 'C:/Users/Gabriel/.capy/files/file_01M87GFMJ6AZV51D0E4VH8WEFM/www.tse.jus.br.har';
const result = { portal: null, formulario: null, captchaVisual: null, captchaFormato: null, tokenEnviado: null, authHttp: null, pdfHttp: null };
let browser;
let phase = 'har';
try {
  const har = JSON.parse(await readFile(harPath, 'utf8'));
  const entry = har.log.entries.find(({ request }) => request.method === 'POST' && new URL(request.url).pathname.endsWith('/certidao-quitacao-eleitoral'));
  const source = JSON.parse(entry.request.postData.text);
  const payload = Object.fromEntries(['nome', 'cpf', 'dataNascimento', 'nomeMae', 'nomePai'].map(key => [key, source[key] || '']));
  if (!payload.nome || !payload.cpf || !/^\d{4}-\d{2}-\d{2}$/.test(payload.dataNascimento)) throw new Error();
  phase = 'cdp_connect';
  browser = await chromium.connectOverCDP(process.argv[2], { timeout: 20000 });
  const page = browser.contexts()[0].pages()[0];
  let tokenObserved = false;
  let authRequestObserved = false;
  let portalHttp = null;
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.origin === 'https://cad-api.tse.jus.br' && url.pathname === '/eleitor-oauth/oauth/token') {
      authRequestObserved = true;
      tokenObserved ||= Boolean(new URLSearchParams(request.postData() || '').get('token_captcha'));
    }
  });
  page.on('response', response => {
    if (response.url() === officialUrl.split('#')[0]) portalHttp = response.status();
  });
  phase = 'probe';
  const started = performance.now();
  Object.assign(result, await probePage(page, payload));
  result.probeDuracaoSegundos = Math.round((performance.now() - started) / 10) / 100;
  result.tokenEnviado ||= tokenObserved;
  result.authRequestObserved = authRequestObserved;
  result.portalHttp = portalHttp;
} catch {
  result.erro = `${phase}_falhou`;
} finally {
  if (browser) await browser.close().catch(() => {});
}
process.stdout.write(JSON.stringify(result));
