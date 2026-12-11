import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { firefox, webkit } from 'playwright';
import { probePage } from './probe.mjs';

const require = createRequire(import.meta.url);
const harPath = 'C:/Users/Gabriel/.capy/files/file_01M87GFMJ6AZV51D0E4VH8WEFM/www.tse.jus.br.har';
const outputPath = 'C:/Users/Gabriel/.capy/work/tse-exploration/matrix/engines.json';
const allowedErrors = new Set([
  'portal_access_denied',
  'formulario_indisponivel',
  'sem_desfecho_na_janela_observada',
  'falha_navegacao_ou_interacao',
]);

async function main() {
  const har = JSON.parse(await readFile(harPath, 'utf8'));
  const entry = har.log.entries.find(({ request }) => {
    const url = new URL(request.url);
    return request.method === 'POST' && url.origin === 'https://cad-api.tse.jus.br'
      && url.pathname.endsWith('/certidao-quitacao-eleitoral');
  });
  if (!entry?.request.postData?.text) throw new Error('payload_indisponivel');
  const source = JSON.parse(entry.request.postData.text);
  const payload = Object.fromEntries(['dataNascimento', 'nome', 'nomeMae', 'nomePai', 'cpf']
    .map(key => [key, source[key]]));
  if (['dataNascimento', 'nome', 'cpf'].some(key => typeof payload[key] !== 'string' || !payload[key])) {
    throw new Error('payload_invalido');
  }
  const matrix = {
    plataforma: process.platform,
    playwright: require('playwright/package.json').version,
    iniciadoEm: new Date().toISOString(),
    headless: false,
    solverVisual: false,
    tentativas: [],
  };
  await mkdir(dirname(outputPath), { recursive: true });
  for (const [engine, browserType] of [['firefox', firefox], ['webkit', webkit]]) {
    for (let tentativa = 1; tentativa <= 2; tentativa++) {
      const started = performance.now();
      const result = {
        engine,
        tentativa,
        disponivel: false,
        versao: null,
        portal: false,
        formulario: false,
        captchaVisual: false,
        captchaFormato: null,
        tokenEnviado: false,
        authHttp: null,
        pdfHttp: null,
        erro: null,
        duracaoMs: null,
      };
      let browser;
      try {
        browser = await browserType.launch({ headless: false, timeout: 30000 });
        result.disponivel = true;
        result.versao = browser.version();
        const page = await browser.newPage();
        page.setDefaultTimeout(20000);
        const observed = await probePage(page, payload);
        for (const key of ['portal', 'formulario', 'captchaVisual', 'tokenEnviado']) {
          result[key] = observed[key] === true;
        }
        result.captchaFormato = ['grade3x3', 'pontos_canvas', 'visual_outro'].includes(observed.captchaFormato)
          ? observed.captchaFormato : null;
        for (const key of ['authHttp', 'pdfHttp']) {
          const status = observed[key];
          result[key] = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
        }
        result.erro = observed.erro
          ? (allowedErrors.has(observed.erro) ? observed.erro : 'falha_probe')
          : null;
      } catch (error) {
        const message = String(error?.message || '');
        result.erro = browser ? 'falha_navegador_ou_probe'
          : /executable doesn't exist/i.test(message) ? 'binario_playwright_indisponivel'
          : /not supported|unsupported|host system is missing dependencies/i.test(message)
            ? 'engine_indisponivel_no_windows' : 'falha_launch';
      } finally {
        if (browser) await browser.close().catch(() => {});
        result.duracaoMs = Math.round(performance.now() - started);
      }
      matrix.tentativas.push(result);
      await writeFile(outputPath, `${JSON.stringify(matrix, null, 2)}\n`, 'utf8');
      console.log(JSON.stringify(result));
    }
  }
}

main().catch(() => {
  console.error('matriz_nao_concluida_sem_detalhes_sensiveis');
  process.exitCode = 1;
});
