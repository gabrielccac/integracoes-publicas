import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveBrowserChallenge } from '../src/challenge.js';

function fixture({ failures = 0, abortOnSubmit = true } = {}) {
  const controller = new AbortController();
  const image = Buffer.from('synthetic challenge crop');
  const clicks = [];
  const logs = [];
  const records = [];
  let captures = 0;
  const canvas = {
    first() { return this; }, isVisible: async () => true,
    screenshot: async () => {
      if (captures++ < failures) throw Object.assign(new Error('private browser URL'), { code: 'capture_grid_changed' });
      return image;
    },
    boundingBox: async () => ({ x: 100, y: 200, width: 500, height: 400 })
  };
  const frame = {
    url: () => 'https://newassets.hcaptcha.com/fixture#frame=challenge',
    frameElement: async () => ({ isVisible: async () => true }),
    locator: selector => selector === '.task-grid' ? { first: () => ({ isVisible: async () => false }) } : selector.includes('canvas') ? canvas : {
      getAttribute: async () => 'Verificar', click: async () => { if (abortOnSubmit) controller.abort(); }
    }
  };
  const page = {
    isClosed: () => false, frames: () => [frame], waitForTimeout: () => new Promise(resolve => setImmediate(resolve)),
    screenshot: async () => assert.fail('Não pode capturar a página com dados do eleitor'),
    context: () => ({ newCDPSession: async () => ({ send: async (method, value) => { clicks.push(value); }, detach: async () => {} }) })
  };
  return { page, image, controller, clicks, logs, records, telemetry: { event: (event, fields) => logs.push({ event, ...fields }) }, record: async (stage, fields, images) => records.push({ stage, fields, images }) };
}

test('recaptura transitória recupera sem consumir chamadas do modelo', async () => {
  const f = fixture({ failures: 2 });
  let calls = 0;
  const result = await solveBrowserChallenge(f.page, { signal: f.controller.signal, telemetry: f.telemetry, captureRetryLimit: 2, locatePoints: async () => { calls++; return { points: [{ x: 500, y: 500 }] }; } });
  assert.equal(calls, 1);
  assert.equal(result.rodadas, 1);
  assert.equal(f.logs.filter(record => record.event === 'captcha.capture_retry').length, 2);
  assert.equal(f.logs.some(record => record.event === 'captcha.manual'), false);
});

test('recaptura persistente tem limite e motivo específico, sem inferência inútil', async () => {
  const f = fixture({ failures: 100 });
  const result = await solveBrowserChallenge(f.page, { signal: f.controller.signal, telemetry: f.telemetry, captureRetryLimit: 2, locatePoints: async () => assert.fail('Não há imagem estável') });
  assert.deepEqual(result, { status: 'manual', motivo: 'capture_unstable', rodadas: 0 });
  assert.equal(f.logs.at(-1).capture_code, 'capture_grid_changed');
  assert.equal(JSON.stringify(f.logs).includes('private browser URL'), false);
});

test('evidência liga o recorte exato à seleção e aos cliques enviados', async () => {
  const f = fixture();
  await solveBrowserChallenge(f.page, { signal: f.controller.signal, record: f.record, locatePoints: async image => { assert.equal(image, f.image); return { points: [{ x: 500, y: 500 }] }; } });
  assert.equal(f.records.find(record => record.stage === 'capture').images.challenge, f.image);
  assert.deepEqual(f.records.find(record => record.stage === 'selection').fields.points, [{ x: 500, y: 500 }]);
  assert.deepEqual(f.records.find(record => record.stage === 'pre_click').fields.clicks, [{ x: 350, y: 400 }]);
  assert.deepEqual(f.records.filter(record => record.stage === 'post_click').at(-1).fields.clicks, [{ x: 350, y: 400 }]);
  assert.ok(f.records.some(record => record.images?.after));
});

test('aguarda verificação do provedor antes de iniciar outra rodada visual', async () => {
  const f = fixture({ abortOnSubmit: false });
  const verification = Promise.withResolvers();
  let calls = 0;
  let verdictRead = false;
  let waitingForVerdict;
  const submitted = new Promise(resolve => { waitingForVerdict = resolve; });
  f.page.waitForResponse = (predicate, options) => {
    assert.equal(predicate({ url: () => 'https://api.hcaptcha.com/checkcaptcha/fixture' }), true);
    assert.equal(predicate({ url: () => 'https://untrusted.test/checkcaptcha/fixture' }), false);
    assert.equal(options.timeout, 5000);
    waitingForVerdict();
    return verification.promise;
  };
  let secondCallAfterVerdict;
  const solving = solveBrowserChallenge(f.page, { signal: f.controller.signal, telemetry: f.telemetry, maxRounds: 2, locatePoints: async () => { calls++; if (calls === 2) secondCallAfterVerdict = verdictRead; return { points: [{ x: 500, y: 500 }] }; } });
  await submitted;
  assert.equal(calls, 1);
  verification.resolve({ json: async () => { verdictRead = true; return { pass: false }; } });
  const result = await solving;
  assert.equal(result.motivo, 'limite_de_rodadas');
  assert.equal(calls, 2);
  assert.equal(secondCallAfterVerdict, true);
  assert.equal(f.logs.find(record => record.event === 'captcha.verification').provider_pass, false);
});

test('falha do gravador é explícita e não conta como chamada do modelo', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, { signal: f.controller.signal, telemetry: f.telemetry, record: async () => { throw Object.assign(new Error('sanitized'), { code: 'diagnostic_limit' }); }, locatePoints: async () => assert.fail('Não deve inferir sem preservar entrada') });
  assert.equal(result.motivo, 'diagnostic_limit');
  assert.equal(result.rodadas, 0);
});
