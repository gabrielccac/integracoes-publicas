import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveBrowserChallenge } from '../src/challenge.js';

function fixture({ pass = false, timeout = false, staleRounds = 0, captureFailures = 0, pending = false, frozen = false } = {}) {
  const controller = new AbortController();
  const verification = Promise.withResolvers();
  const logs = [];
  let image = 0;
  let calls = 0;
  let submissions = 0;
  let presses = 0;
  let detached = false;
  let responseReads = 0;
  const canvas = {
    first() { return this; },
    isVisible: async () => true,
    boundingBox: async () => ({ x: 10, y: 20, width: 300, height: 300 }),
    screenshot: async () => {
      if (captureFailures-- > 0) throw Object.assign(new Error('synthetic'), { code: 'capture_grid_changed' });
      return Buffer.from(String(frozen ? 0 : image));
    }
  };
  const submitted = Promise.withResolvers();
  const submit = { getAttribute: async () => 'Verificar', click: async () => { submissions++; submitted.resolve(); } };
  const frame = {
    url: () => 'https://newassets.hcaptcha.com/rejection-fixture#frame=challenge',
    frameElement: async () => ({ isVisible: async () => true }),
    locator: selector => selector === '.task-grid' ? { first: () => ({ isVisible: async () => false }) } : selector.includes('canvas') ? canvas : submit
  };
  const page = {
    frames: () => [frame], isClosed: () => false, waitForTimeout: () => new Promise(resolve => setImmediate(resolve)),
    waitForResponse: () => pending ? verification.promise : timeout ? Promise.reject(new Error('synthetic timeout')) : Promise.resolve({ json: async () => {
      responseReads++;
      image++;
      return { pass };
    } }),
    context: () => ({ newCDPSession: async () => ({
      send: async (method, event) => {
        if (event.type === 'mousePressed') presses++;
        if (event.type === 'mouseReleased') image++;
      },
      detach: async () => { detached = true; }
    }) })
  };
  const options = {
    signal: controller.signal,
    telemetry: { event: (event, fields) => logs.push({ event, ...fields }) },
    locateAction: async () => {
      calls++;
      if (calls <= staleRounds) image++;
      return { action: 'click', points: [{ x: 500, y: 500 }] };
    }
  };
  return { page, options, controller, verification, logs, submitted: submitted.promise, change: () => { image++; }, counts: () => ({ calls, submissions, presses, detached, responseReads }) };
}

test('pass:false é rodada perdida e o fluxo tenta de novo até o limite', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 4 });
  assert.deepEqual(f.counts(), { calls: 4, submissions: 4, presses: 4, detached: true, responseReads: 4 });
  assert.equal(f.logs.filter(log => log.event === 'captcha.rejected' && log.source === 'provider').length, 4);
  assert.deepEqual(f.logs.at(-1), { event: 'captcha.manual', phase: 'captcha', error_code: 'limite_de_rodadas', model_calls: 4 });
});

test('rejeição conserva chamadas descartadas e o orçamento compartilhado de recaptura', async () => {
  const f = fixture({ staleRounds: 1, captureFailures: 2 });
  const result = await solveBrowserChallenge(f.page, { ...f.options, captureRetryLimit: 3 });
  assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 4 });
  assert.equal(f.counts().calls, 4);
  assert.equal(f.counts().submissions, 3);
  assert.equal(f.logs.filter(log => log.event === 'captcha.capture_retry').length, 3);
  assert.equal(f.logs.filter(log => log.event === 'captcha.rejected' && log.source === 'provider').length, 3);
  assert.equal(f.logs.at(-1).model_calls, 4);
});

test('rejeição na quarta chamada não reinicia nem devolve orçamento global', async () => {
  const f = fixture({ staleRounds: 3 });
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 4 });
  assert.equal(f.counts().calls, 4);
  assert.equal(f.counts().submissions, 1);
});

test('orçamento esgotado antes de submeter continua em limite_de_rodadas', async () => {
  const f = fixture({ staleRounds: 4 });
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 4 });
  assert.equal(f.counts().calls, 4);
  assert.equal(f.counts().submissions, 0);
});

test('cancelamento durante verificação não é rotulado como rejeição', async () => {
  const f = fixture({ pending: true });
  const solving = solveBrowserChallenge(f.page, f.options);
  await f.submitted;
  assert.equal(f.counts().submissions, 1);
  f.controller.abort();
  f.verification.resolve({ json: async () => ({ pass: false }) });
  assert.deepEqual(await solving, { status: 'interrompido', rodadas: 1 });
  assert.equal(f.logs.some(log => log.error_code === 'provider_rejected'), false);
  assert.equal(f.counts().calls, 1);
  assert.equal(f.counts().detached, true);
});

test('cancelamento ao observar pass:false prevalece sobre saída manual', async () => {
  const f = fixture();
  const telemetry = { event: (event, fields) => {
    f.options.telemetry.event(event, fields);
    if (event === 'captcha.verification') f.controller.abort();
  } };
  assert.deepEqual(await solveBrowserChallenge(f.page, { ...f.options, telemetry }), { status: 'interrompido', rodadas: 1 });
  assert.equal(f.logs.some(log => log.error_code === 'provider_rejected'), false);
});

test('pass:true e timeout preservam o fluxo existente, sem nova garantia de transição', async () => {
  for (const response of [{ pass: true }, { timeout: true }, { pass: 'false' }]) {
    const f = fixture(response);
    const locateAction = async () => {
      const action = await f.options.locateAction();
      if (f.counts().calls === 2) f.controller.abort();
      return action;
    };
    const telemetry = { event: (event, fields) => {
      f.options.telemetry.event(event, fields);
      if (event === 'captcha.verification_timeout') f.change();
    } };
    const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction, telemetry });
    assert.deepEqual(result, { status: 'interrompido', rodadas: 2 });
    assert.equal(f.counts().calls, 2);
    assert.equal(f.counts().submissions, 1);
    assert.equal(f.logs.some(log => log.error_code === 'provider_rejected'), false);
  }
});

test('desafio que não troca de imagem depois do envio encerra em vez de girar para sempre', async () => {
  const f = fixture({ timeout: true, frozen: true });
  const result = await solveBrowserChallenge(f.page, { ...f.options, repeatedWaitLimit: 5 });
  assert.deepEqual(result, { status: 'manual', motivo: 'desafio_sem_troca', rodadas: 1 });
  assert.equal(f.counts().submissions, 1);
  assert.deepEqual(f.logs.at(-1), { event: 'captcha.manual', phase: 'captcha', error_code: 'desafio_sem_troca', model_calls: 1 });
});
