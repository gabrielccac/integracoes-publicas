import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateChallengeAction, mapChallengeAction } from '../src/pointer.js';
import { solveBrowserChallenge } from '../src/challenge.js';

const points = [{ x: 200, y: 300 }, { x: 700, y: 800 }];
const box = { x: 100, y: 200, width: 500, height: 400 };

test('counts opcionais preservam pontos únicos e são copiados ao validar e mapear', () => {
  const action = { action: 'click', points, counts: [3, 2] };
  const validated = validateChallengeAction(action);
  assert.deepEqual(validated, action);
  assert.notEqual(validated.counts, action.counts);
  assert.deepEqual(mapChallengeAction(action, box), {
    action: 'click', points: [{ x: 200, y: 320 }, { x: 450, y: 520 }], counts: [3, 2]
  });
  assert.deepEqual(validateChallengeAction({ action: 'click', points }), { action: 'click', points });
  const twelve = Array.from({ length: 12 }, (_, index) => ({ x: 20 + index * 20, y: 500 }));
  assert.equal(validateChallengeAction({ action: 'click', points: twelve, counts: twelve.map(() => 2) }).counts.reduce((a, b) => a + b), 24);
});

test('counts inválidos, desalinhados e soma maior que 24 não são aceitos', () => {
  for (const counts of [undefined, null, 2, '2', [], [1], [1, 2, 3], [0, 1], [-1, 1], [4, 1], [1.5, 2], ['2', 1], [NaN, 1], [Infinity, 1], [true, 1], Array(2)]) {
    assert.throws(() => validateChallengeAction({ action: 'click', points, counts }), { code: 'captcha_action_invalid' });
  }
  const nine = Array.from({ length: 9 }, (_, index) => ({ x: 20 + index * 20, y: 500 }));
  for (const action of [
    { action: 'click', points: nine, counts: nine.map(() => 3) },
    { action: 'click', points: [points[0], points[0]], counts: [1, 2] },
    { action: 'click', points: [], counts: [] },
    { action: 'unsupported', counts: [1] },
    { action: 'drag', from: points[0], to: points[1], counts: [1] }
  ]) assert.throws(() => validateChallengeAction(action), { code: 'captcha_action_invalid' });
});

function fixture({ abortAt, failAt, moveGeometry = false, browser = 'chromium' } = {}) {
  const controller = new AbortController();
  const events = [];
  const records = [];
  let releases = 0;
  const send = async event => {
    events.push(event);
    if (event.type === 'mouseReleased' || event.type === 'up') releases++;
    if (event.type === abortAt) controller.abort();
    if (event.type === failAt) throw new Error('synthetic dispatch failure');
  };
  const canvas = {
    first() { return this; }, isVisible: async () => true,
    screenshot: async () => Buffer.from('static'),
    boundingBox: async () => ({ ...box, x: box.x + (moveGeometry && releases > 0 ? 1 : 0) })
  };
  const submit = { getAttribute: async () => 'Verify', click: async () => { events.push('submit'); controller.abort(); } };
  const frame = {
    url: () => 'https://newassets.hcaptcha.com/mock#frame=challenge',
    frameElement: async () => ({ isVisible: async () => true }),
    locator: selector => selector === '.task-grid' ? { first: () => ({ isVisible: async () => false }) } : selector.includes('canvas') ? canvas : submit
  };
  const page = {
    frames: () => [frame], isClosed: () => false, waitForTimeout: async () => {},
    context: () => ({
      browser: () => ({ browserType: () => ({ name: () => browser }) }),
      newCDPSession: async () => ({ send: async (method, event) => {
        assert.equal(method, 'Input.dispatchMouseEvent');
        await send(event);
      }, detach: async () => events.push('detach') })
    }),
    mouse: {
      move: async (x, y) => send({ type: 'move', x, y }),
      down: async options => send({ type: 'down', ...options }),
      up: async options => send({ type: 'up', ...options })
    }
  };
  const options = {
    signal: controller.signal,
    locateAction: async () => ({ action: 'click', points, counts: [3, 2] }),
    record: async (stage, fields) => records.push({ stage, ...fields })
  };
  return { page, options, events, records };
}

test('mock CDP recebe cinco ciclos completos clickCount 1 sem fabricar coordenadas', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.equal(result.rodadas, 1);
  const pointer = f.events.filter(event => typeof event === 'object');
  assert.deepEqual(pointer.map(event => event.type), Array.from({ length: 5 }, () => ['mouseMoved', 'mousePressed', 'mouseReleased']).flat());
  for (const [index, event] of pointer.entries()) {
    assert.equal(event.x, index < 9 ? 200 : 450);
    assert.equal(event.y, index < 9 ? 320 : 520);
    if (event.type !== 'mouseMoved') assert.equal(event.clickCount, 1);
  }
  assert.deepEqual(f.records.find(record => record.stage === 'pre_click').clicks,
    [{ x: 200, y: 320 }, { x: 200, y: 320 }, { x: 200, y: 320 }, { x: 450, y: 520 }, { x: 450, y: 520 }]);
  assert.deepEqual(f.records.filter(record => record.stage === 'post_click').map(record => record.clicks.length), [1, 2, 3, 4, 5, 5]);
  assert.equal(f.events.at(-2), 'submit');
  assert.equal(f.events.at(-1), 'detach');
});

test('vinte e quatro cliques reais preservam diagnóstico sem aumentar pontos únicos', async () => {
  const f = fixture();
  const twelve = Array.from({ length: 12 }, (_, index) => ({ x: 20 + index * 20, y: 500 }));
  await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => ({ action: 'click', points: twelve, counts: twelve.map(() => 2) }) });
  assert.equal(f.events.filter(event => event.type === 'mousePressed').length, 24);
  assert.equal(f.events.filter(event => event.type === 'mouseReleased').length, 24);
  assert.equal(f.records.find(record => record.stage === 'selection').points.length, 12);
  assert.equal(f.records.find(record => record.stage === 'pre_click').clicks.length, 24);
  assert.equal(f.records.filter(record => record.stage === 'post_click').at(-1).clicks.length, 24);
});

test('sem counts há somente um ciclo por ponto', async () => {
  const f = fixture();
  await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => ({ action: 'click', points }) });
  assert.equal(f.events.filter(event => event.type === 'mousePressed').length, 2);
});

test('repetição revalida geometria antes de cada press', async () => {
  const f = fixture({ moveGeometry: true });
  const result = await solveBrowserChallenge(f.page, f.options);
  assert.equal(result.motivo, 'capture_geometry_changed');
  assert.equal(f.events.filter(event => event.type === 'mousePressed').length, 1);
  assert.equal(f.events.filter(event => event.type === 'mouseReleased').length, 1);
  assert.equal(f.events.includes('submit'), false);
  assert.equal(f.events.at(-1), 'detach');
});

test('abort ou falha durante repetição sempre solta antes de detach e não submete', async () => {
  for (const options of [{ abortAt: 'mousePressed' }, { abortAt: 'mouseReleased' }, { failAt: 'mousePressed' }]) {
    const f = fixture(options);
    const result = await solveBrowserChallenge(f.page, f.options);
    assert.equal(result.status, options.abortAt ? 'interrompido' : 'manual');
    assert.equal(f.events.filter(event => event.type === 'mousePressed').length, 1);
    assert.equal(f.events.at(-2).type, 'mouseReleased');
    assert.equal(f.events.at(-1), 'detach');
    assert.equal(f.events.includes('submit'), false);
  }
});

test('fallback envia down/up separados e mantém soltura garantida', async () => {
  for (const abortAt of [undefined, 'down']) {
    const f = fixture({ browser: 'firefox', abortAt });
    await solveBrowserChallenge(f.page, f.options);
    const downs = f.events.filter(event => event.type === 'down');
    const ups = f.events.filter(event => event.type === 'up');
    assert.equal(downs.length, abortAt ? 1 : 5);
    assert.equal(ups.length, downs.length);
    assert.ok([...downs, ...ups].every(event => event.clickCount === 1));
    if (abortAt) assert.equal(f.events.includes('submit'), false);
  }
});
