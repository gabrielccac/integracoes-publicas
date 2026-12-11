import '../src/env.js';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import path from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { CertificateBrowserClient } from '../src/browser.js';
import { solveBrowserChallenge } from '../src/challenge.js';
import { locateChallengePoints, locateGridTiles } from '../src/vision.js';
import { launchSeleniumBaseBrowser } from '../src/launch.js';

const home = process.env.USERPROFILE || process.env.HOME;
const output = path.join(home, '.capy/work/tse-exploration/live', String(Date.now()));
await mkdir(output, { recursive: true });
const har = JSON.parse(await readFile(path.join(home, '.capy/files/file_01M87GFMJ6AZV51D0E4VH8WEFM/www.tse.jus.br.har'), 'utf8'));
const entry = har.log.entries.find(item => item.request.method === 'POST' && new URL(item.request.url).pathname.endsWith('/certidao-quitacao-eleitoral'));
const payload = JSON.parse(entry.request.postData.text);
const engine = process.argv[2] || 'webkit';
const events = [];
let modelCalls = 0;
const responseTasks = [];
const providerTokens = new Set();
let authToken;
function record(event) {
  events.push(event);
  console.log(JSON.stringify(event));
}
const fetchImpl = async (url, options) => {
  const response = await fetch(url, options);
  record({ etapa: 'openrouter', http: response.status });
  return response;
};
async function locate(input, options, format) {
  modelCalls++;
  const image = format === 'grade3x3' ? input.image : input;
  await writeFile(path.join(output, `desafio-${modelCalls}-${format}.png`), image);
  record({ etapa: 'inferindo', formato: format, chamada: modelCalls });
  try {
    const result = format === 'grade3x3'
      ? await locateGridTiles(input, { ...options, fetchImpl })
      : await locateChallengePoints(input, { ...options, fetchImpl });
    record({ etapa: 'selecao_modelo', formato: format, ...result });
    return result;
  } catch {
    record({ etapa: 'falha_inferencia', formato: format });
    throw new Error('Falha na inferência visual.');
  }
}
const client = new CertificateBrowserClient({
  engine,
  browserType: {
    launch: async options => {
      const endpoint = process.env.TSE_VALIDATION_CDP_ENDPOINT;
      const useSeleniumBase = !endpoint && engine === 'chromium' && process.env.TSE_BROWSER_LAUNCH !== 'playwright' && (process.env.TSE_BROWSER_CHANNEL || 'chrome') === 'chrome';
      const browser = endpoint
        ? await chromium.connectOverCDP(endpoint, { timeout: 20000 })
        : useSeleniumBase ? await launchSeleniumBaseBrowser() : await ({ chromium, firefox, webkit }[engine]).launch(options);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (...args) => {
        const context = endpoint ? browser.contexts()[0] : await newContext(...args);
        context.on('page', page => page.on('response', response => {
          const task = (async () => {
            const url = new URL(response.url());
            if (url.hostname.endsWith('.hcaptcha.com') && /\/(getcaptcha|checkcaptcha)\//.test(url.pathname)) {
              const data = await response.json().catch(() => undefined);
              if (typeof data?.generated_pass_UUID === 'string') providerTokens.add(data.generated_pass_UUID);
              record({ etapa: 'provedor_captcha', operacao: url.pathname.includes('/checkcaptcha/') ? 'verificar' : 'obter', http: response.status(), aprovado: typeof data?.pass === 'boolean' ? data.pass : null, tokenGerado: Boolean(data?.generated_pass_UUID) });
            }
            if (url.origin === 'https://cad-api.tse.jus.br' && url.pathname === '/eleitor-oauth/oauth/token' && response.request().method() === 'POST') {
              const form = new URLSearchParams(response.request().postData() || '');
              authToken = form.get('token_captcha');
              record({ etapa: 'contrato_auth', http: response.status(), grantPassword: form.get('grant_type') === 'password', cpfCorreto: form.get('cpf') === payload.cpf, nomeCorreto: form.get('nome') === payload.nome, nascimentoCorreto: form.get('dataNascimento') === payload.dataNascimento, filiacaoCorreta: form.get('filiacoes') === [payload.nomeMae, payload.nomePai].filter(Boolean).join(',') });
            }
          })().catch(() => {});
          responseTasks.push(task);
        }));
        return context;
      };
      return browser;
    }
  },
  captchaMode: 'auto',
  solveChallenge: (page, options) => solveBrowserChallenge(page, {
    ...options,
    locatePoints: (input, opts) => locate(input, opts, 'pontos_canvas'),
    locateTiles: (input, opts) => locate(input, opts, 'grade3x3')
  })
});
let state;
try {
  record({ etapa: 'inicio', engine, chaveConfigurada: Boolean(process.env.OPENROUTER_API_KEY), modelo: process.env.TSE_VISION_MODEL || 'meta/muse-spark-1.3-contributor' });
  state = await client.start(payload);
  let last;
  while (true) {
    const current = JSON.stringify(state);
    if (current !== last) { record(state); last = current; }
    if (['concluido', 'erro', 'cancelado'].includes(state.status)) break;
    await setTimeout(2000);
    state = await client.getSession(state.sessao);
  }
  if (state.status !== 'concluido') process.exitCode = 1;
} catch {
  record({ etapa: 'erro_de_execucao' });
  process.exitCode = 1;
} finally {
  await client.close();
  await Promise.allSettled(responseTasks);
  if (authToken) record({ etapa: 'correlacao_token', correspondeAoProvedor: providerTokens.has(authToken) });
  if (state?.sessao) state = await client.getSession(state.sessao);
  await writeFile(path.join(output, 'resultado.json'), JSON.stringify({ engine, modelCalls, state, events }, null, 2));
  console.log(JSON.stringify({ relatorio: path.join(output, 'resultado.json') }));
}
