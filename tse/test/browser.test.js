import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { CertificateBrowserClient } from '../src/browser.js';

const eleitor = { cpf: '00000000000', nome: 'PESSOA FICTICIA', dataNascimento: '1990-01-01', nomeMae: 'MAE FICTICIA', nomePai: 'PAI FICTICIO' };

function fixture({ outputDir, authStatus = 200, pdfStatus = 200, contentType = 'application/pdf', pdf = Buffer.from('%PDF-1.7\nfixture'), pending = false, challenge = false, failLaunch = false, renderForm = true, captchaMode = 'manual', emissionMode = 'http', captureOnly = false, solveChallenge, onLog } = {}) {
  const auth = Promise.withResolvers();
  const certificate = Promise.withResolvers();
  let observingCertificate = false;
  const events = [];
  const responseListeners = [];
  const requestFailedListeners = [];
  let closed = false;
  const authResponse = {
    ok: () => authStatus === 200,
    status: () => authStatus,
    json: async () => ({ access_token: 'token-ficticio' }),
    request: () => ({
      method: () => 'POST',
      allHeaders: async () => ({ 'api-authorization': 'chave-ficticia' })
    }),
    url: () => 'https://cad-api.tse.jus.br/eleitor-oauth/oauth/token'
  };
  const certificateResponse = {
    status: () => pdfStatus,
    headers: () => ({ 'content-type': contentType }),
    body: async () => pdf,
    url: () => 'https://cad-api.tse.jus.br/eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral',
    request: () => ({ method: () => 'POST' })
  };
  const page = {
    on: (event, listener) => {
      if (event === 'response') responseListeners.push(listener);
      else if (event === 'requestfailed') requestFailedListeners.push(listener);
      else assert.equal(event, 'request');
    },
    setDefaultTimeout() {},
    goto: async url => { events.push({ goto: url }); },
    getByPlaceholder: label => ({
      fill: async value => { events.push({ field: label, value }); },
      waitFor: async () => {
        if (renderForm) return;
        requestFailedListeners.forEach(listener => listener({ url: () => 'https://tn3.tse.jus.br/main.js?id=2026-11-25-15' }));
        throw new Error('Timeout 20000ms exceeded.');
      }
    }),
    locator: selector => ({
      fill: async value => { events.push({ field: selector, value }); },
      selectOption: async value => { events.push({ field: selector, selection: value.label }); }
    }),
    getByRole: () => ({ click: async () => {
      if (!pending) {
        auth.resolve(authResponse);
        certificate.resolve(certificateResponse);
      }
    } }),
    route: async url => { events.push({ blockedBrowserRequest: url }); },
    waitForResponse: (predicate, options) => {
      assert.equal(predicate({ ...authResponse, url: () => 'https://outro.test/eleitor-oauth/oauth/token' }), false);
      assert.equal(options.timeout, 240000);
      if (predicate(authResponse)) return auth.promise;
      assert.equal(predicate(certificateResponse), true);
      observingCertificate = true;
      return certificate.promise;
    },
    frames: () => challenge ? [{
      url: () => 'https://newassets.hcaptcha.com/captcha/static/hcaptcha.html#frame=challenge',
      frameElement: async () => ({ isVisible: async () => !closed })
    }] : []
  };
  const context = {
    newPage: async () => page,
    request: {
      post: async (url, options) => {
        events.push({ post: url, options });
        return {
          status: () => pdfStatus,
          headers: () => ({ 'content-type': contentType }),
          body: async () => pdf,
          dispose: async () => { events.push({ disposed: true }); }
        };
      }
    }
  };
  const browser = {
    newContext: async () => context,
    close: async () => {
      closed = true;
      auth.reject(new Error('closed'));
      if (observingCertificate) certificate.reject(new Error('closed'));
    }
  };
  const browserType = {
    launch: async options => {
      assert.equal(options.headless, false);
      assert.equal(options.channel, 'chrome');
      if (failLaunch) throw new Error('erro interno sensível');
      return browser;
    }
  };
  return { client: new CertificateBrowserClient({ browserType, channel: 'chrome', emissionMode, outputDir, captchaMode, captureOnly, solveChallenge, onLog }), events, auth, authResponse, emitResponse: response => responseListeners.forEach(listener => listener(response)),
    emitRequestFailed: request => requestFailedListeners.forEach(listener => listener(request)), isClosed: () => closed };
}

test('integra solver automático ao navegador e cancela inferência ao encerrar sessão', async () => {
  let solverSignal;
  let invoked = false;
  const f = fixture({
    pending: true, captchaMode: 'auto',
    solveChallenge: async (page, { signal, onState }) => {
      invoked = true;
      solverSignal = signal;
      onState('resolvendo_captcha');
      return new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'interrompido', rodadas: 1 }), { once: true }));
    }
  });
  const state = await f.client.start(eleitor);
  assert.equal(invoked, true);
  assert.equal(state.status, 'resolvendo_captcha');
  const result = await f.client.cancel(state.sessao);
  assert.equal(result.status, 'cancelado');
  assert.equal(solverSignal.aborted, true);
});

test('pipeline parte dos dados, autentica no browser e salva PDF por HTTP no mesmo contexto', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'tse-browser-'));
  const f = fixture({ outputDir });
  try {
    const initial = await f.client.start(eleitor);
    await f.client.sessions.get(initial.sessao).task;
    const result = await f.client.getSession(initial.sessao);
    assert.equal(result.status, 'concluido');
    assert.ok((await readFile(result.resultado.arquivo)).subarray(0, 5).equals(Buffer.from('%PDF-')));
    const post = f.events.find(event => event.post);
    assert.equal(post.post, 'https://cad-api.tse.jus.br/eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral');
    assert.deepEqual(post.options.data, eleitor);
    assert.equal(post.options.headers['API-Authorization'], 'chave-ficticia');
    assert.equal(post.options.maxRetries, 0);
    assert.equal(post.options.maxRedirects, 0);
    assert.equal(post.options.headers.Authorization, 'Bearer token-ficticio');
    assert.equal(f.events.filter(event => event.blockedBrowserRequest === post.post).length, 1);
    assert.ok(f.events.some(event => event.field === '#dataNascimento' && event.value === '01/01/1990'));
    assert.equal(JSON.stringify(result).includes('fictici'), false);
    assert.equal(f.isClosed(), true);
  } finally {
    await f.client.close();
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('desafio visível suspende emissão até autenticação; cancelamento fecha navegador', async () => {
  const f = fixture({ pending: true, challenge: true });
  const initial = await f.client.start(eleitor);
  assert.equal(initial.status, 'aguardando_captcha');
  assert.equal(f.events.some(event => event.post), false);
  await assert.rejects(f.client.start(eleitor), /andamento/);
  assert.equal((await f.client.cancel(initial.sessao)).status, 'cancelado');
  assert.equal(f.isClosed(), true);
  assert.equal(f.events.some(event => event.post), false);
});

test('filiação única seleciona a opção correspondente no formulário', async () => {
  for (const [field, option] of [['nomePai', 'APENAS NOME DE MÃE'], ['nomeMae', 'APENAS NOME DE PAI']]) {
    const f = fixture({ pending: true });
    const state = await f.client.start({ ...eleitor, [field]: '' });
    assert.ok(f.events.some(event => event.selection === option));
    await f.client.cancel(state.sessao);
  }
});

test('recusa autenticação sem chamar endpoint de PDF', async () => {
  const f = fixture({ authStatus: 401 });
  const state = await f.client.start(eleitor);
  await f.client.sessions.get(state.sessao).task;
  const result = await f.client.getSession(state.sessao);
  assert.equal(result.status, 'erro');
  assert.match(result.erro, /401/);
  assert.equal(f.events.some(event => event.post), false);
  assert.equal(f.isClosed(), true);
});

test('erros de PDF não são tratados como sucesso', async () => {
  for (const options of [{ pdfStatus: 403 }, { contentType: 'text/html' }, { pdf: Buffer.from('erro') }]) {
    const f = fixture(options);
    const state = await f.client.start(eleitor);
    await f.client.sessions.get(state.sessao).task;
    assert.equal((await f.client.getSession(state.sessao)).status, 'erro');
    assert.equal(f.isClosed(), true);
    assert.ok(f.events.some(event => event.disposed));
  }
});

test('falha ao abrir navegador é sanitizada e sessão desconhecida é rejeitada', async () => {
  const f = fixture({ failLaunch: true });
  const state = await f.client.start(eleitor);
  assert.equal(state.status, 'erro');
  assert.equal(state.erro.includes('sensível'), false);
  await assert.rejects(f.client.getSession('inexistente'), /desconhecida/);
});

test('diagnóstico distingue token enviado e indicadores da recusa sem exportar conteúdo privado', async () => {
  for (const token of ['', 'segredo-ficticio']) {
    const f = fixture({ pending: true, authStatus: 401 });
    f.authResponse.headers = () => ({ 'content-type': 'application/json' });
    f.authResponse.text = async () => JSON.stringify({ error: 'invalid_grant', error_description: 'CAPTCHA inválido ou expirado: segredo-ficticio' });
    f.authResponse.request = () => ({ method: () => 'POST', postData: () => new URLSearchParams({ token_captcha: token }).toString() });
    const state = await f.client.start(eleitor);
    f.auth.resolve(f.authResponse);
    await new Promise(resolve => setImmediate(resolve));
    await f.client.close();
    const result = await f.client.getSession(state.sessao);
    assert.deepEqual(result.diagnosticoAuth, {
      resposta: 'json', motivo: 'captcha', captchaEnviado: Boolean(token), codigo: 'invalid_grant', indicadores: ['invalido', 'expirado']
    });
    assert.equal(JSON.stringify(result).includes('segredo-ficticio'), false);
    assert.equal(f.events.some(event => event.post), false);
  }
});

test('an authentication failure never writes the voter payload or token to a diagnostic file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'certificate-privacy-'));
  const f = fixture({ pending: true, authStatus: 401 });
  f.client.diagnosticDir = directory;
  f.authResponse.request = () => ({
    method: () => 'POST',
    postData: () => new URLSearchParams({ cpf: eleitor.cpf, nome: 'PRIVATE-VOTER', token_captcha: 'PRIVATE-TOKEN' }).toString()
  });
  f.authResponse.text = async () => 'PRIVATE-RESPONSE';
  try {
    const state = await f.client.start(eleitor);
    f.auth.resolve(f.authResponse);
    await f.client.sessions.get(state.sessao).task;
    assert.deepEqual(await readdir(directory), [state.sessao]);
    assert.deepEqual(await readdir(join(directory, state.sessao)), ['index.jsonl']);
    assert.doesNotMatch(await readFile(join(directory, state.sessao, 'index.jsonl'), 'utf8'), /PRIVATE-|00000000000/);
  } finally {
    await f.client.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('close aguarda limpeza do solver mesmo após a sessão entrar em estado terminal', async () => {
  const solver = Promise.withResolvers();
  const f = fixture({ pending: true, authStatus: 401, captchaMode: 'auto', solveChallenge: () => solver.promise });
  const state = await f.client.start(eleitor);
  f.auth.resolve(f.authResponse);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.client.getSession(state.sessao)).status, 'erro');
  let finished = false;
  const closing = f.client.close().then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, false);
  solver.resolve({ status: 'interrompido', rodadas: 1 });
  await closing;
  const result = await f.client.getSession(state.sessao);
  assert.deepEqual(result.solver, { status: 'interrompido', rodadas: 1 });
  assert.equal(f.client.sessions.get(state.sessao).browser, undefined);
});

test('modo browser salva o PDF emitido pela própria página sem duplicar a requisição', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'tse-native-'));
  const f = fixture({ outputDir, emissionMode: 'browser' });
  try {
    const initial = await f.client.start(eleitor);
    await f.client.sessions.get(initial.sessao).task;
    const result = await f.client.getSession(initial.sessao);
    assert.equal(result.status, 'concluido');
    assert.equal((await readFile(result.resultado.arquivo)).subarray(0, 5).toString(), '%PDF-');
    assert.equal(f.events.some(event => event.post || event.blockedBrowserRequest), false);
    assert.equal(JSON.stringify(result).includes('token-ficticio'), false);
  } finally {
    await f.client.close();
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('modo browser não salva respostas inválidas nem deixa espera pendente ao falhar a autenticação', async () => {
  for (const options of [{ authStatus: 401 }, { pdfStatus: 403 }, { contentType: 'text/html' }, { pdf: Buffer.from('erro') }]) {
    const f = fixture({ ...options, emissionMode: 'browser' });
    const state = await f.client.start(eleitor);
    await f.client.sessions.get(state.sessao).task;
    await f.client.close();
    const result = await f.client.getSession(state.sessao);
    assert.equal(result.status, 'erro');
    assert.equal(result.resultado, undefined);
    assert.equal(f.isClosed(), true);
    assert.equal(f.events.some(event => event.post), false);
  }
});

test('cancelar modo browser fecha as esperas de autenticação e do PDF', async () => {
  const f = fixture({ pending: true, emissionMode: 'browser' });
  const state = await f.client.start(eleitor);
  const result = await f.client.cancel(state.sessao);
  assert.equal(result.status, 'cancelado');
  assert.equal(f.client.sessions.get(state.sessao).browser, undefined);
  assert.equal(f.events.some(event => event.post), false);
});

test('autenticação confirmada encerra o solver e informa aceitação sem expor tokens', async () => {
  const f = fixture({
    pending: true, captchaMode: 'auto',
    solveChallenge: (page, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'interrompido', rodadas: 1 }), { once: true }))
  });
  const outputDir = await mkdtemp(join(tmpdir(), 'tse-accepted-'));
  f.client.outputDir = outputDir;
  try {
    const state = await f.client.start(eleitor);
    f.auth.resolve(f.authResponse);
    await f.client.sessions.get(state.sessao).task;
    const result = await f.client.getSession(state.sessao);
    assert.equal(result.status, 'concluido');
    assert.deepEqual(result.solver, { status: 'aceito', rodadas: 1 });
    assert.equal(JSON.stringify(result).includes('token-ficticio'), false);
  } finally {
    await f.client.close();
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('emissão produz resumo correlacionado sem payload, tokens ou caminho do PDF', async () => {
  const logs = [];
  const outputDir = await mkdtemp(join(tmpdir(), 'tse-logs-'));
  const f = fixture({ outputDir, onLog: record => logs.push(record) });
  try {
    const initial = await f.client.start(eleitor);
    await f.client.sessions.get(initial.sessao).task;
    await f.client.close();
    const summary = logs.find(record => record.event === 'emission.summary');
    assert.equal(summary.session_id, initial.sessao);
    assert.equal(summary.outcome, 'success');
    assert.equal(summary.auth_http, 200);
    assert.equal(summary.pdf_http, 200);
    assert.equal(logs.filter(record => record.event === 'emission.summary').length, 1);
    const text = JSON.stringify(logs);
    for (const value of [eleitor.nome, eleitor.cpf, eleitor.nomeMae, 'token-ficticio', 'chave-ficticia', outputDir]) assert.equal(text.includes(value), false);
  } finally {
    await f.client.close();
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('aprovação do provedor encerra inferência mas não substitui autenticação do TSE', async () => {
  for (const authStatus of [200, 401]) {
    let signal;
    const logs = [];
    const outputDir = await mkdtemp(join(tmpdir(), 'tse-provider-'));
    const f = fixture({
      pending: true, captchaMode: 'auto', authStatus, outputDir, onLog: record => logs.push(record),
      solveChallenge: (page, options) => {
        signal = options.signal;
        return new Promise(resolve => signal.addEventListener('abort', () => resolve({ status: 'interrompido', rodadas: 1 }), { once: true }));
      }
    });
    try {
      const state = await f.client.start(eleitor);
      f.emitResponse({ url: () => 'https://untrusted.test/checkcaptcha/test', json: async () => ({ pass: true }) });
      f.emitResponse({ url: () => 'https://api.hcaptcha.com/checkcaptcha/test', json: async () => ({ pass: false }) });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(signal.aborted, false);
      f.emitResponse({ url: () => 'https://api.hcaptcha.com/checkcaptcha/test', json: async () => ({ pass: true, generated_pass_UUID: 'segredo-ficticio' }) });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(signal.aborted, true);
      assert.equal(f.events.some(event => event.post), false);
      assert.equal((await f.client.getSession(state.sessao)).status, 'autenticando');
      f.auth.resolve(f.authResponse);
      await f.client.sessions.get(state.sessao).task;
      const result = await f.client.getSession(state.sessao);
      assert.equal(result.status, authStatus === 200 ? 'concluido' : 'erro');
      assert.equal(result.solver.status, authStatus === 200 ? 'aceito' : 'interrompido');
      assert.equal(f.events.filter(event => event.post).length, authStatus === 200 ? 1 : 0);
      assert.equal(JSON.stringify(logs).includes('segredo-ficticio'), false);
    } finally {
      await f.client.close();
      await rm(outputDir, { recursive: true, force: true });
    }
  }
});

test('timeout de espera do login tem código próprio sem exportar a exceção', async () => {
  const logs = [];
  const f = fixture({ pending: true, onLog: record => logs.push(record) });
  const state = await f.client.start(eleitor);
  f.auth.reject(Object.assign(new Error('URL privada com token sensível'), { name: 'TimeoutError' }));
  await f.client.sessions.get(state.sessao).task;
  assert.equal(logs.at(-1).error_code, 'auth_wait_timeout');
  assert.equal(JSON.stringify(logs).includes('sensível'), false);
});

test('client de produção permite o contrato de ações para canvas e preserva fallback manual', async () => {
  let policy;
  const f = fixture({ pending: true, captchaMode: 'auto', solveChallenge: async (page, options) => {
    policy = options.gridOnly;
    return { status: 'manual', motivo: 'captcha_action_unsupported', rodadas: 0 };
  } });
  try {
    const state = await f.client.start(eleitor);
    const session = f.client.sessions.get(state.sessao);
    await session.solverTask;
    assert.equal(policy, false);
    assert.deepEqual(session.solver, { status: 'manual', motivo: 'captcha_action_unsupported', rodadas: 0 });
    assert.equal(session.status, 'autenticando');
  } finally {
    await f.client.close();
  }
});

test('modo captura bloqueia o POST de auth e encerra após o desafio', async () => {
  const f = fixture({
    captureOnly: true, captchaMode: 'auto', emissionMode: 'browser',
    solveChallenge: async () => ({ status: 'resolvido', motivo: 'provider_pass', rodadas: 1 })
  });
  const state = await f.client.start(eleitor);
  assert.ok(f.events.some(event => event.blockedBrowserRequest === 'https://cad-api.tse.jus.br/eleitor-oauth/oauth/token'));
  for (let tick = 0; tick < 20; tick++) {
    const current = await f.client.getSession(state.sessao);
    if (current.status === 'capturado') {
      assert.equal(current.resultado, undefined);
      return;
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail('A sessão de captura não encerrou');
});

test('CDN barrando os bundles vira bloqueio de borda explícito, sem culpar o seletor', async () => {
  const f = fixture({ renderForm: false });
  f.auth.promise.catch(() => {});
  const state = await f.client.start(eleitor);
  assert.equal(state.status, 'erro');
  assert.match(state.erro, /CDN dele barrou os arquivos/);
});
