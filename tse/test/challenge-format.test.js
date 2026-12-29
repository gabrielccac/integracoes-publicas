import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveBrowserChallenge } from '../src/challenge.js';

function fixture({ visible = true, failure = false, abort = false, label = 'Get a new challenge' } = {}) {
  const controller = new AbortController();
  const logs = [];
  let refreshes = 0;
  const canvas = { first() { return this; }, isVisible: async () => true, screenshot: async () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]) };
  const frame = {
    url: () => 'https://newassets.hcaptcha.com/format-fixture#frame=challenge',
    frameElement: async () => ({ isVisible: async () => true }),
    locator: selector => {
      if (selector === '.task-grid') return { first: () => ({ isVisible: async () => false }) };
      if (selector.includes('canvas')) return canvas;
      assert.fail('Não pode selecionar ou submeter o desafio incompatível');
    },
    getByRole: (role, options) => {
      assert.equal(role, 'button');
      assert.equal(options.name.test(label), true);
      return { first() { return this; }, isVisible: async () => visible, click: async () => {
        refreshes++;
        if (failure) throw new Error('URL privada com token ficticio');
        if (abort) controller.abort();
      } };
    }
  };
  const page = { frames: () => [frame], isClosed: () => false, waitForTimeout: async () => {}, context: () => assert.fail('Não deve criar sessão de mouse') };
  const options = { signal: controller.signal, gridOnly: true, locatePoints: async () => assert.fail('Não pode inferir em canvas'), locateTiles: async () => assert.fail('Não existe grade'), telemetry: { event: (event, fields) => logs.push({ event, ...fields }) } };
  return { page, options, logs, count: () => refreshes };
}

test('política 3x3 tenta somente três trocas oficiais e não chama modelo em canvas', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.deepEqual(result, { status: 'manual', motivo: 'captcha_format_limit', rodadas: 0 });
  assert.equal(f.count(), 3);
  assert.equal(f.logs.filter(log => log.event === 'captcha.refresh').length, 3);
  assert.equal(f.logs.filter(log => log.event === 'captcha.unsupported').length, 4);
  assert.ok(f.logs.every(log => log.model_calls === 0));
});

test('política com limite zero não troca nem infere', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, { ...f.options, challengeRefreshLimit: 0 });
  assert.equal(result.motivo, 'captcha_format_limit');
  assert.equal(f.count(), 0);
});

test('botão oficial ausente termina com motivo específico sem reiniciar formulário', async () => {
  const f = fixture({ visible: false });
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.equal(result.motivo, 'captcha_refresh_unavailable');
  assert.equal(f.count(), 0);
});

test('falha no botão de troca é sanitizada e não repete cliques cegamente', async () => {
  const f = fixture({ failure: true });
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.equal(result.motivo, 'captcha_refresh_failed');
  assert.equal(f.count(), 1);
  assert.equal(JSON.stringify({ result, logs: f.logs }).includes('token ficticio'), false);
});

test('cancelamento interrompe a troca antes de uma nova tentativa', async () => {
  const f = fixture({ abort: true });
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.equal(result.status, 'interrompido');
  assert.equal(f.count(), 1);
});

test('grava somente recortes privados do formato recusado e respeita falha do gravador', async () => {
  const f = fixture();
  const stages = [];
  await solveBrowserChallenge(f.page, { ...f.options, challengeRefreshLimit: 0, record: async (stage, fields, images) => stages.push({ stage, fields, images }) });
  assert.equal(stages[0].stage, 'format_retry');
  assert.equal(stages[0].fields.attempt, 1);
  assert.deepEqual(Object.keys(stages[0].images), ['challenge']);
  const g = fixture();
  const result = await solveBrowserChallenge(g.page, { ...g.options, record: async () => { throw Object.assign(new Error('safe'), { code: 'diagnostic_limit' }); } });
  assert.equal(result.motivo, 'diagnostic_limit');
  assert.equal(g.count(), 0);
});

test('aceita o nome acessível português e rejeita configurações sem limite seguro', async () => {
  const f = fixture({ label: 'Obter um novo desafio', abort: true });
  await solveBrowserChallenge(f.page, f.options);
  assert.equal(f.count(), 1);
  for (const challengeRefreshLimit of [-1, 4, 1.5, '3']) await assert.rejects(solveBrowserChallenge(f.page, { ...f.options, challengeRefreshLimit }));
  await assert.rejects(solveBrowserChallenge(f.page, { ...f.options, gridOnly: 'true' }));
});
