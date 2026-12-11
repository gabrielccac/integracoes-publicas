import { chromium, firefox, webkit } from 'playwright';
import { randomUUID } from 'node:crypto';
import { eleitorSchema, garantirDiretorio, salvarPdf } from './tse.js';
import { solveBrowserChallenge } from './challenge.js';
import { launchSeleniumBaseBrowser } from './launch.js';
import { CHROME_BACKGROUND_ARGS } from './browser-flags.js';
import { locateChallengeAction, locateChallengePoints } from './vision.js';
import { createEmissionLog } from './logging.js';
import { createChallengeRecorder } from './diagnostics.js';
import { join } from 'node:path';

const appUrl = 'https://www.tse.jus.br/servicos-eleitorais/autoatendimento-eleitoral#/certidoes-eleitor/certidao-quitacao-eleitoral';
const authPath = '/eleitor-oauth/oauth/token';
const certUrl = 'https://cad-api.tse.jus.br/eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral';

export class CertificateBrowserClient {
  constructor({ browserType, engine = process.env.TSE_BROWSER_ENGINE || 'chromium', channel = process.env.TSE_BROWSER_CHANNEL || 'chrome', launchMode = process.env.TSE_BROWSER_LAUNCH || (engine === 'chromium' && channel === 'chrome' ? 'seleniumbase-cdp' : 'playwright'), emissionMode = process.env.TSE_EMISSION_MODE || 'browser', headless = process.env.TSE_HEADLESS === '1', outputDir, diagnosticDir, captureOnly = process.env.TSE_CAPTURE === '1', timeout = 240000, captchaMode = process.env.TSE_CAPTCHA_MODE || (process.env.OPENROUTER_API_KEY ? 'auto' : 'manual'), solveChallenge = solveBrowserChallenge, onLog } = {}) {
    if (!['chromium', 'firefox', 'webkit'].includes(engine)) throw new Error('TSE_BROWSER_ENGINE deve ser chromium, firefox ou webkit.');
    if (!['chrome', 'msedge', 'chromium'].includes(channel)) throw new Error('TSE_BROWSER_CHANNEL deve ser chrome, msedge ou chromium.');
    if (!['seleniumbase-cdp', 'playwright'].includes(launchMode)) throw new Error('TSE_BROWSER_LAUNCH deve ser seleniumbase-cdp ou playwright.');
    if (launchMode === 'seleniumbase-cdp' && (engine !== 'chromium' || channel !== 'chrome')) throw new Error('SeleniumBase/CDP usa Chromium com canal chrome.');
    this.browserType = browserType || (launchMode === 'seleniumbase-cdp' ? { launch: () => launchSeleniumBaseBrowser() } : { chromium, firefox, webkit }[engine]);
    this.engine = engine;
    this.channel = channel;
    if (typeof headless !== 'boolean' || (headless && launchMode === 'seleniumbase-cdp')) throw new Error('Headless requer abertura Playwright; SeleniumBase/CDP usa janela gráfica.');
    this.headless = headless;
    this.launchMode = launchMode;
    if (onLog !== undefined && typeof onLog !== 'function') throw new Error('onLog deve ser função.');
    this.onLog = onLog;
    if (!['browser', 'http'].includes(emissionMode)) throw new Error('TSE_EMISSION_MODE deve ser browser ou http.');
    this.emissionMode = emissionMode;
    this.outputDir = outputDir;
    if (diagnosticDir !== undefined && (typeof diagnosticDir !== 'string' || !diagnosticDir.trim())) throw new Error('Diretório de diagnóstico inválido.');
    this.diagnosticDir = diagnosticDir;
    // Modo captura: exercita o desafio até o envio sem tentar autenticar. Serve
    // para juntar episódios rotulados (imagem, instrução, veredito do provedor)
    // e alimentar o benchmark offline, que não gasta tráfego no TSE.
    this.captureOnly = Boolean(captureOnly);
    this.timeout = timeout;
    this.formAttempts = Math.max(1, Number(process.env.TSE_FORM_ATTEMPTS || 2));
    this.formBackoffMs = Math.max(0, Number(process.env.TSE_FORM_BACKOFF_MS || 20000));
    if (!['auto', 'manual'].includes(captchaMode)) throw new Error('TSE_CAPTCHA_MODE deve ser auto ou manual.');
    this.captchaMode = captchaMode;
    this.solveChallenge = solveChallenge;
    this.sessions = new Map();
  }

  async start(input) {
    const eleitor = eleitorSchema.parse(input);
    const closing = [...this.sessions.values()].filter(session => session.browser && session.task && ['concluido', 'erro', 'cancelado'].includes(session.status));
    if (closing.length) await Promise.all(closing.map(session => session.task));
    if ([...this.sessions.values()].some(session => session.browser || session.status === 'iniciando')) {
      throw new Error('Já há uma emissão em andamento. Conclua ou cancele a sessão antes de iniciar outra.');
    }
    while (this.sessions.size >= 20) this.sessions.delete(this.sessions.keys().next().value);
    const sessao = randomUUID();
    const session = { status: 'iniciando', phase: 'launch', browser: undefined, page: undefined, task: undefined, controller: new AbortController(), responseTasks: [] };
    session.log = createEmissionLog(sessao, { engine: this.engine, channel: this.channel, launch_mode: this.launchMode, emission_mode: this.emissionMode, headless: this.headless }, { observe: this.onLog });
    session.log.event('emission.started');
    this.sessions.set(sessao, session);
    try {
      // O diretório é conferido antes do navegador: em 11/12 o PDF chegou com 200 e o
      // fluxo morreu em EACCES ao gravar, reportado como falha de transporte.
      await garantirDiretorio(this.outputDir);
      if (this.diagnosticDir) session.recorder = await createChallengeRecorder(join(this.diagnosticDir, sessao));
      session.browser = await this.browserType.launch({
        ...(this.engine !== 'chromium' || this.channel === 'chromium' ? {} : { channel: this.channel }),
        ...(this.engine === 'chromium' && process.env.TSE_CHROME_FLAGS === '1' ? { args: CHROME_BACKGROUND_ARGS } : {}),
        headless: this.headless
      });
      session.log.event('browser.ready', { phase: 'launch' });
      const context = await session.browser.newContext();
      const page = await context.newPage();
      session.page = page;
      page.on?.('response', response => {
        let url;
        try { url = new URL(response.url()); } catch { return; }
        if (!url.hostname.endsWith('.hcaptcha.com') || !url.pathname.includes('/checkcaptcha/')) return;
        const task = (async () => {
          const body = await response.json();
          if (typeof body?.pass === 'boolean') session.log.event('captcha.provider', { provider_pass: body.pass, provider_token_present: Boolean(body.generated_pass_UUID) });
          if (typeof body?.pass === 'boolean') {
            try { await session.recorder?.record('provider', { provider_pass: body.pass, provider_token_present: Boolean(body.generated_pass_UUID) }); }
            catch (error) { session.log.event('diagnostic.failed', { error_code: error.code === 'diagnostic_limit' ? 'diagnostic_limit' : 'diagnostic_write_failed', outcome: 'error' }); session.controller.abort(); }
          }
          if (body?.pass === true) session.controller.abort();
        })().catch(() => {});
        session.responseTasks.push(task);
      });
      // O auto-atendimento é uma SPA: se o CDN dos bundles barrar o IP, a página
      // chega com HTTP 200 e o formulário nunca aparece. Sem contar essas falhas,
      // o fluxo morre num timeout de preenchimento e culpa o seletor.
      session.assetFailures = 0;
      page.on?.('requestfailed', request => {
        const url = request.url?.() || '';
        if (/\.(?:js|css|woff2?)(?:\?|$)/i.test(url)) session.assetFailures++;
      });
      page.on?.('response', response => {
        if (response.status?.() !== 403) return;
        const url = response.url?.() || '';
        if (/\.(?:js|css|woff2?)(?:\?|$)/i.test(url)) session.assetFailures++;
      });
      page.setDefaultTimeout(30000);
      session.phase = 'form';
      // O TSE fica atrás do Akamai e responde "Access Denied" quando o IP passa
      // do que ele tolera. Uma requisição de 100 ms descobre isso antes de subir
      // um navegador inteiro para bater na mesma parede.
      if (process.env.TSE_PREFLIGHT !== '0') {
        const probe = await fetch(appUrl, { method: 'GET', signal: AbortSignal.timeout(15000) }).catch(() => undefined);
        if (probe && (probe.status === 403 || probe.status === 429)) {
          const blocked = new Error(`preflight_http_${probe.status}`);
          blocked.code = 'target_forbidden';
          blocked.http = probe.status;
          throw blocked;
        }
      }
      let formHttp = 0;
      for (let attempt = 1; ; attempt++) {
        const navigation = await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
        const http = navigation?.status?.() ?? 0;
        formHttp = http;
        session.log.event('form.loaded', { phase: 'form', http, attempt });
        if (http < 400) break;
        const blocked = http === 403 || http === 429;
        if (!blocked || attempt >= this.formAttempts) {
          const failure = new Error(`form_http_${http}`);
          failure.code = blocked ? 'target_forbidden' : 'form_http_error';
          failure.http = http;
          throw failure;
        }
        await page.waitForTimeout(this.formBackoffMs * attempt + Math.floor(Math.random() * 5000));
      }
      // O Akamai pode devolver a página de bloqueio com HTTP 200. Sem esta
      // leitura, o formulário nunca aparece e o fluxo morre 30 s depois num
      // timeout de preenchimento, sem dizer que o IP foi barrado.
      const interstitial = await Promise.resolve()
        .then(() => page.evaluate(() => `${document.title} ${document.body?.innerText?.slice(0, 400) || ''}`))
        .catch(() => '');
      if (/access denied|request rejected|edgesuite|forbidden/i.test(interstitial)) {
        const blocked = new Error('interstitial_forbidden');
        blocked.code = 'target_forbidden';
        blocked.http = formHttp;
        throw blocked;
      }
      const nome = page.getByPlaceholder('Nome do eleitor', { exact: true });
      try {
        await nome.waitFor({ state: 'visible', timeout: 20000 });
      } catch (error) {
        if (session.assetFailures > 0) {
          const blocked = new Error('assets_forbidden');
          blocked.code = 'target_forbidden';
          blocked.http = formHttp;
          throw blocked;
        }
        throw error;
      }
      await nome.fill(eleitor.nome);
      await page.getByPlaceholder('Número do título eleitoral ou CPF', { exact: true }).fill(eleitor.cpf);
      await page.locator('#dataNascimento').fill(eleitor.dataNascimento.split('-').reverse().join('/'));
      if (!eleitor.nomePai) await page.locator('select').selectOption({ label: 'APENAS NOME DE MÃE' });
      if (!eleitor.nomeMae) await page.locator('select').selectOption({ label: 'APENAS NOME DE PAI' });
      if (eleitor.nomeMae) await page.locator('#nomeMae').fill(eleitor.nomeMae);
      if (eleitor.nomePai) await page.locator('#nomePai').fill(eleitor.nomePai);
      let certificateResponse;
      if (this.emissionMode === 'browser' && !this.captureOnly) {
        certificateResponse = page.waitForResponse(response => response.url() === certUrl && response.request().method() === 'POST', { timeout: this.timeout });
        certificateResponse.catch(() => {});
      } else {
        await page.route(certUrl, route => route.abort('blockedbyclient'));
      }
      session.status = 'autenticando';
      // Quando o solver admite que não resolveu, o TSE não vai receber POST
      // nenhum: esperar o timeout inteiro da autenticação custava até 170 s para
      // chegar à mesma falha. Uma carência curta ainda cobre o POST que pode
      // estar em voo, e depois a emissão termina.
      let abandon;
      const solverGiveUp = new Promise(resolve => { abandon = resolve; });
      if (this.captureOnly) {
        await page.route(`https://cad-api.tse.jus.br${authPath}`, route => route.abort('blockedbyclient'));
      } else {
        const authResponse = page.waitForResponse(response => {
          const url = new URL(response.url());
          return url.origin === 'https://cad-api.tse.jus.br' && url.pathname === authPath && response.request().method() === 'POST';
        }, { timeout: this.timeout });
        authResponse.catch(() => {});
        session.task = this.complete(session, context, authResponse, eleitor, certificateResponse, solverGiveUp);
      }
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
      session.log.event('form.submitted', { phase: 'form' });
      if (this.captchaMode === 'auto' && session.status === 'autenticando') {
        // Três abordagens de resolução, escolhidas por TSE_SOLVER: cena (localiza
        // objetos e decide por recortes), ação direta (uma chamada sobre a imagem
        // inteira) e pontos (contrato antigo, só coordenadas).
        // O padrão é pontos: nas execuções reais foi o único que resolveu os
        // desafios (4 de 4), enquanto cena e ação se abstiveram em todas, e no
        // benchmark offline é o mais estável entre modelos.
        const solver = process.env.TSE_SOLVER || 'points';
        if (!['scene', 'action', 'points'].includes(solver)) throw new Error('TSE_SOLVER deve ser scene, action ou points.');
        const armGiveUp = () => {
          const parsed = Number(process.env.TSE_SOLVER_GRACE_MS ?? 5000);
          const grace = Number.isFinite(parsed) && parsed >= 0 ? parsed : 5000;
          const timer = setTimeout(() => abandon?.('abandoned'), grace);
          timer.unref?.();
        };
        session.solverTask = this.solveChallenge(page, {
          gridOnly: false,
          signal: session.controller.signal,
          telemetry: session.log,
          record: session.recorder?.record,
          ...(solver === 'action' ? { locateAction: locateChallengeAction } : {}),
          ...(solver === 'points' ? { locatePoints: locateChallengePoints } : {}),
          onState: status => {
            if (['autenticando', 'resolvendo_captcha'].includes(session.status)) session.status = status;
          }
        }).then(result => {
          session.solver = result;
          if (session.status === 'resolvendo_captcha') session.status = 'autenticando';
          if (result?.status !== 'aceito') armGiveUp();
        }).catch(() => {
          session.solver = { status: 'manual', motivo: 'solver_indisponivel' };
          if (session.status === 'resolvendo_captcha') session.status = 'autenticando';
          armGiveUp();
        });
      }
      if (this.captureOnly) {
        session.task = (async () => {
          await session.solverTask?.catch(() => {});
          session.controller.abort();
          session.status = 'capturado';
        })();
      }
      return this.getSession(sessao);
    } catch (error) {
      const diagnosticCode = ['diagnostic_write_failed', 'diagnostic_limit'].includes(error?.code) ? error.code : undefined;
      const failureCode = ['target_forbidden', 'form_http_error', 'output_dir_unwritable'].includes(error?.code) ? error.code : diagnosticCode || 'startup_failed';
      const formError = error?.http ? (error.http === 403 ? 'http_403' : error.http === 429 ? 'http_429' : 'http_other')
        : error?.name === 'TimeoutError' ? 'timeout'
        : /net::|ERR_/i.test(String(error?.message)) ? 'navigation'
        : 'other';
      session.log.event('emission.failed', { phase: session.phase, error_code: failureCode, ...(error?.http ? { http: error.http, form_error: formError } : session.phase === 'form' ? { form_error: formError } : {}), outcome: 'error' });
      if (diagnosticCode) session.log.event('diagnostic.failed', { error_code: diagnosticCode, outcome: 'error' });
      session.controller.abort();
      await session.browser?.close().catch(() => {});
      await session.task;
      session.status = 'erro';
      session.erro = error?.code === 'target_forbidden'
        ? error?.message === 'assets_forbidden'
          ? 'O TSE entregou a página, mas o CDN dele barrou os arquivos do próprio aplicativo. O navegador está certo: é bloqueio de borda por IP, então espere antes de tentar de novo.'
          : `O TSE recusou a requisição (HTTP ${error.http}). O navegador está certo: espere alguns minutos antes de tentar de novo.`
        : error?.code === 'form_http_error'
          ? `O formulário oficial respondeu HTTP ${error.http}; não é falha do navegador.`
          : 'Não foi possível iniciar o formulário oficial. Verifique o navegador instalado, a conexão e a disponibilidade do TSE.';
      session.browser = undefined;
      session.page = undefined;
      session.log.finish('error');
      return this.getSession(sessao);
    }
  }

  async complete(session, context, authResponse, eleitor, certificateResponse, solverGiveUp) {
    let authenticated = false;
    try {
      const verdict = await (solverGiveUp ? Promise.race([authResponse, solverGiveUp]) : authResponse);
      if (session.status === 'cancelado') return;
      if (verdict === 'abandoned') {
        session.status = 'erro';
        session.erro = 'O CAPTCHA não foi resolvido, então a autenticação não chegou a ser tentada.';
        session.log.event('emission.failed', { phase: 'auth', error_code: 'solver_abandoned', outcome: 'error' });
        return;
      }
      const response = verdict;
      session.log.event('auth.completed', { phase: 'auth', auth_http: response.status() });
      if (!response.ok()) {
        const requestBody = response.request().postData?.();
        const contentType = response.headers?.()['content-type'] || '';
        const text = await response.text?.().catch(() => '') || '';
        let motivo = 'nao_classificado';
        let codigo;
        const indicadores = [];
        if (/access denied|request rejected/i.test(text)) motivo = 'recusa_de_borda';
        else if (contentType.includes('json')) {
          try {
            const body = JSON.parse(text);
            const message = String(body.error_description || body.message || body.error || '');
            if (['invalid_grant', 'invalid_request', 'access_denied', 'unauthorized'].includes(body.error)) codigo = body.error;
            if (/captcha/i.test(message)) {
              motivo = 'captcha';
              const normalized = message.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
              if (/invalid|nao.{0,12}valid/.test(normalized)) indicadores.push('invalido');
              if (/expirad|expired/.test(normalized)) indicadores.push('expirado');
              if (/nao.{0,12}informad|obrigator|missing|absent|ausente/.test(normalized)) indicadores.push('ausente');
            }
            else if (/cpf|nome|nascimento|filia/i.test(message)) motivo = 'dados_cadastrais';
            else if (/credenc|unauthoriz|autoriz/i.test(message)) motivo = 'autorizacao';
          } catch {}
        }
        session.diagnosticoAuth = {
          resposta: contentType.includes('json') ? 'json' : contentType.includes('html') ? 'html' : 'outro',
          motivo,
          ...(typeof requestBody === 'string' ? { captchaEnviado: Boolean(new URLSearchParams(requestBody).get('token_captcha')?.trim()) } : {}),
          ...(codigo ? { codigo } : {}),
          ...(indicadores.length ? { indicadores } : {})
        };
        session.status = 'erro';
        session.log.event('emission.failed', { phase: 'auth', error_code: 'auth_rejected', diagnosis: motivo, token_present: session.diagnosticoAuth.captchaEnviado, outcome: 'error' });
        session.erro = `O TSE recusou a autenticação (HTTP ${response.status()}).`;
        return;
      }
      const auth = await response.json();
      if (typeof auth.access_token !== 'string' || !auth.access_token) {
        session.status = 'erro';
        session.erro = 'O TSE não confirmou a autenticação.';
        session.log.event('emission.failed', { phase: 'auth', error_code: 'no_access_token', outcome: 'error' });
        return;
      }
      authenticated = true;
      session.controller.abort();
      session.status = 'emitindo';
      session.log.event('pdf.started', { phase: 'pdf' });
      let pdfResponse;
      if (this.emissionMode === 'browser') {
        pdfResponse = await certificateResponse;
      } else {
        const requestHeaders = await response.request().allHeaders();
        const apiAuthorization = requestHeaders['api-authorization'];
        if (!apiAuthorization) {
          session.status = 'erro';
          session.erro = 'O contrato de autenticação mudou: cabeçalho esperado ausente.';
          session.log.event('emission.failed', { phase: 'pdf', error_code: 'api_header_missing', outcome: 'error' });
          return;
        }
        pdfResponse = await context.request.post(certUrl, {
          headers: {
            'API-Authorization': apiAuthorization,
            Authorization: `Bearer ${auth.access_token}`,
            Origin: 'https://www.tse.jus.br',
            Referer: 'https://www.tse.jus.br/',
            Accept: 'application/pdf',
            sistema: 'tn3-web',
            usuario: 'tn3-web',
            ip: '1.1.1.1'
          },
          data: eleitor,
          timeout: 30000,
          maxRedirects: 0,
          maxRetries: 0
        });
      }
      try {
        session.log.event('pdf.completed', { phase: 'pdf', pdf_http: pdfResponse.status() });
        if (pdfResponse.status() !== 200) {
          session.status = 'erro';
          session.erro = `O TSE recusou a emissão (HTTP ${pdfResponse.status()}).`;
          session.log.event('emission.failed', { phase: 'pdf', error_code: 'pdf_rejected', outcome: 'error' });
          return;
        }
        if (!pdfResponse.headers()['content-type']?.toLowerCase().startsWith('application/pdf')) {
          session.status = 'erro';
          session.erro = 'O TSE não retornou um PDF.';
          session.log.event('emission.failed', { phase: 'pdf', error_code: 'invalid_pdf', outcome: 'error' });
          return;
        }
        session.resultado = await salvarPdf(await pdfResponse.body(), this.outputDir);
        session.log.event('pdf.completed', { phase: 'pdf', bytes: session.resultado.bytes });
        session.status = 'concluido';
      } finally {
        await pdfResponse.dispose?.();
      }
    } catch (error) {
      if (session.status !== 'cancelado') {
        session.status = 'erro';
        session.erro = 'Não foi possível concluir a emissão. O CAPTCHA pode estar pendente, o prazo pode ter terminado ou a conexão ter falhado. Não há repetição automática.';
        const sistema = ['EACCES', 'ENOENT', 'EROFS', 'EPERM', 'ENOSPC'].includes(error?.code);
        const codigo = error?.code === 'output_dir_unwritable' || sistema ? 'output_dir_unwritable'
          : error?.name === 'TimeoutError' ? (authenticated ? 'pdf_wait_timeout' : 'auth_wait_timeout')
          : authenticated ? 'pdf_processing_failed' : 'auth_wait_failed';
        if (codigo === 'output_dir_unwritable') session.erro = 'O diretório de saída não aceita escrita; nenhum PDF foi gravado.';
        session.log.event('emission.failed', { phase: authenticated ? 'pdf' : 'auth', error_code: codigo, outcome: 'error' });
      }
    } finally {
      session.controller.abort();
      let cleanupOk = true;
      await session.browser?.close().catch(() => { cleanupOk = false; });
      await session.solverTask;
      await Promise.allSettled(session.responseTasks);
      if (authenticated && session.solver) session.solver = { status: 'aceito', rodadas: session.solver.rodadas };
      session.browser = undefined;
      session.page = undefined;
      session.log.finish(session.status === 'concluido' ? 'success' : session.status === 'cancelado' ? 'cancelled' : 'error', { cleanup_ok: cleanupOk, solver_status: session.solver?.status, model_calls: session.solver?.rodadas });
    }
  }

  async getSession(sessao) {
    const session = this.sessions.get(sessao);
    if (!session) throw new Error('Sessão desconhecida ou expirada.');
    let status = session.status;
    if (status === 'autenticando' && session.page) {
      for (const frame of session.page.frames()) {
        if (!frame.url().includes('hcaptcha.com/') || !frame.url().includes('frame=challenge')) continue;
        const visible = await frame.frameElement().then(element => element.isVisible()).catch(() => false);
        if (visible && session.status === 'autenticando') status = 'aguardando_captcha';
      }
    }
    if (session.status !== 'autenticando') status = session.status;
    return {
      sessao,
      status,
      ...(status === 'aguardando_captcha' ? { acao: 'Resolva o desafio hCaptcha na janela do navegador aberta. O client continuará sozinho após a autenticação.' } : {}),
      ...(session.resultado ? { resultado: session.resultado } : {}),
      ...(session.solver ? { solver: session.solver } : {}),
      ...(session.diagnosticoAuth ? { diagnosticoAuth: session.diagnosticoAuth } : {}),
      ...(session.erro ? { erro: session.erro } : {})
    };
  }

  async cancel(sessao) {
    const session = this.sessions.get(sessao);
    if (!session) throw new Error('Sessão desconhecida ou expirada.');
    if (session.browser && ['iniciando', 'autenticando', 'resolvendo_captcha', 'emitindo', 'capturado'].includes(session.status)) {
      session.status = 'cancelado';
      session.controller.abort();
      await session.browser.close().catch(() => {});
    }
    await session.task;
    return this.getSession(sessao);
  }

  async close() {
    await Promise.all([...this.sessions.keys()].map(sessao => this.cancel(sessao)));
  }
}
