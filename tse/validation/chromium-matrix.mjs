import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { chromium } from 'playwright';
import { probePage, officialUrl } from './probe.mjs';

const harPath = 'C:/Users/Gabriel/.capy/files/file_01M87GFMJ6AZV51D0E4VH8WEFM/www.tse.jus.br.har';
const outputPath = 'C:/Users/Gabriel/.capy/work/tse-exploration/matrix/chromium.json';
const clients = [
  { cliente: 'chrome', options: { channel: 'chrome' } },
  { cliente: 'msedge', options: { channel: 'msedge' } },
  { cliente: 'brave', options: { executablePath: 'C:/Program Files/BraveSoftware/Brave-Browser/Application/brave.exe' } },
];
const helperErrors = new Set([
  'portal_access_denied',
  'formulario_indisponivel',
  'sem_desfecho_na_janela_observada',
  'falha_navegacao_ou_interacao',
]);

function emptyResult(erro) {
  return { portal: false, formulario: false, captchaVisual: false, captchaFormato: null, tokenEnviado: false, authHttp: null, pdfHttp: null, erro };
}

function sanitize(result) {
  return {
    portal: result.portal === true,
    formulario: result.formulario === true,
    captchaVisual: result.captchaVisual === true,
    captchaFormato: ['grade3x3', 'pontos_canvas', 'visual_outro'].includes(result.captchaFormato) ? result.captchaFormato : null,
    tokenEnviado: result.tokenEnviado === true,
    authHttp: Number.isInteger(result.authHttp) ? result.authHttp : null,
    pdfHttp: Number.isInteger(result.pdfHttp) ? result.pdfHttp : null,
    erro: result.erro == null ? null : helperErrors.has(result.erro) ? result.erro : 'erro_helper_nao_classificado',
  };
}

async function inspectUi(page) {
  const entrar = page.getByRole('button', { name: 'Entrar', exact: true });
  const ui = {
    formularioVisivel: await page.getByPlaceholder('Nome do eleitor', { exact: true }).isVisible().catch(() => false),
    entrarVisivel: await entrar.isVisible().catch(() => false),
    entrarHabilitado: await entrar.isEnabled().catch(() => false),
    alertaVisivel: await page.locator('[role="alert"]').evaluateAll(elements => elements.some(element => element.getClientRects().length > 0)).catch(() => false),
    indicadorCarregamentoVisivel: await page.locator('[role="progressbar"], [aria-busy="true"]').evaluateAll(elements => elements.some(element => element.getClientRects().length > 0)).catch(() => false),
    desafiosVisiveis: [],
  };
  for (const frame of page.frames()) {
    if (!frame.url().includes('hcaptcha.com/') || !frame.url().includes('frame=challenge')) continue;
    const visivel = await frame.frameElement().then(element => element.isVisible()).catch(() => false);
    if (!visivel) continue;
    ui.desafiosVisiveis.push({
      gradeVisivel: await frame.locator('.task-grid').first().isVisible().catch(() => false),
      canvasVisivel: await frame.locator('.challenge-container canvas').first().isVisible().catch(() => false),
      containerVisivel: await frame.locator('.challenge-container').first().isVisible().catch(() => false),
    });
  }
  return ui;
}

const corrected = process.argv.includes('--fase-corrigida');
let report = { inicio: new Date().toISOString(), officialUrl, headless: false, tentativas: [], erro: null };
if (corrected) {
  try {
    report = JSON.parse(await readFile(outputPath, 'utf8'));
    if (report.tentativas.length !== 6 || report.tentativas.some(record => record.fase === 'corrigida')) throw new Error();
    report.fimFaseOriginal = report.fim;
    report.rodadaCorrigida = { inicio: new Date().toISOString(), waitMs: 20000, erro: null };
    report.limitacoes = report.limitacoes.map(text => text === 'Limite de seis tentativas atingido; nenhuma repeticao adicional foi realizada.' ? 'Fase original: seis tentativas. Rodada adicional autorizada: uma tentativa corrigida por cliente.' : text);
  } catch {
    console.error('precondicao_fase_corrigida_nao_atendida');
    process.exit(1);
  }
}

try {
  let payload;
  try {
    const har = JSON.parse(await readFile(harPath, 'utf8'));
    const entry = har.log.entries.find(({ request }) => request.method === 'POST' && new URL(request.url).pathname.endsWith('/certidao-quitacao-eleitoral'));
    if (!entry) throw new Error();
    payload = JSON.parse(entry.request.postData.text);
    if (!payload || typeof payload.nome !== 'string' || typeof payload.cpf !== 'string' || typeof payload.dataNascimento !== 'string') throw new Error();
  } catch {
    payload = null;
    report.erro = 'payload_har_indisponivel_ou_invalido';
  }

  if (payload) {
    for (const client of clients) {
      for (let rodada = 1; rodada <= (corrected ? 1 : 2); rodada++) {
        const tentativa = corrected ? 3 : rodada;
        const start = performance.now();
        const record = { cliente: client.cliente, tentativa, inicio: new Date().toISOString(), versao: null, duracaoMs: null, resultado: emptyResult(null), erroFechamento: null };
        record.fase = corrected ? 'corrigida' : 'original';
        record.waitMs = corrected ? 20000 : 12000;
        let browser;
        let phase = 'launch';
        try {
          browser = await chromium.launch({ ...client.options, headless: false });
          record.versao = browser.version();
          phase = 'context';
          const context = await browser.newContext();
          const page = await context.newPage();
          phase = 'probe';
          record.resultado = sanitize(await probePage(page, payload, { waitMs: record.waitMs }));
          if (corrected && record.resultado.erro === 'sem_desfecho_na_janela_observada') {
            record.classificacaoCaptcha = 'indeterminado_apos_20s';
            record.ui = await inspectUi(page);
          }
        } catch {
          record.resultado = emptyResult(phase === 'launch' ? 'falha_inicializacao_browser' : phase === 'context' ? 'falha_criacao_pagina' : 'falha_helper');
        } finally {
          if (browser) {
            try {
              await browser.close();
            } catch {
              record.erroFechamento = 'falha_fechamento_browser';
            }
          }
          record.duracaoMs = Math.round(performance.now() - start);
          report.tentativas.push(record);
          await mkdir(dirname(outputPath), { recursive: true });
          await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
        }
        if (record.erroFechamento) throw new Error();
      }
    }
  }
} catch {
  report.erro = 'execucao_interrompida';
} finally {
  report.fim = new Date().toISOString();
  if (corrected) {
    report.rodadaCorrigida.fim = report.fim;
    report.rodadaCorrigida.erro = report.erro;
  }
  try {
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error('falha_gravacao_resultados');
    process.exitCode = 1;
  }
  if (report.erro) process.exitCode = 1;
}
