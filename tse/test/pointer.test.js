import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateChallengeAction, mapChallengeAction, snapshotChallengeBox, sameChallengeBox, dragPointer } from '../src/pointer.js';

const box = { x: 100, y: 200, width: 500, height: 400 };
const drag = { from: { x: 200, y: 300 }, to: { x: 500, y: 500 } };

test('valida contrato estrito e converte ações normalizadas para viewport', () => {
  assert.deepEqual(mapChallengeAction({ action: 'drag', from: { x: 200, y: 250 }, to: { x: 800, y: 750 } }, box), { action: 'drag', ...drag });
  assert.deepEqual(mapChallengeAction({ action: 'click', points: [{ x: 500, y: 500 }] }, box), { action: 'click', points: [{ x: 350, y: 400 }] });
  assert.deepEqual(validateChallengeAction({ action: 'unsupported' }), { action: 'unsupported' });
  const shortDrag = { action: 'drag', from: { x: 100, y: 100 }, to: { x: 100.001, y: 100 } };
  assert.deepEqual(validateChallengeAction(shortDrag), shortDrag);
  assert.deepEqual(mapChallengeAction(shortDrag, box), { action: 'drag', from: { x: 150, y: 240 }, to: { x: 150.0005, y: 240 } });
  const many = Array.from({ length: 12 }, (_, i) => ({ x: 10 + i * 10, y: 500 }));
  assert.equal(validateChallengeAction({ action: 'click', points: many }).points.length, 12);
});

test('recusa ações ambíguas, coordenadas fora do recorte, duplicatas e arrastos degenerados', () => {
  const invalid = [undefined, null, [], {}, { points: [{ x: 500, y: 500 }] },
    { action: 'unsupported', points: [] }, { action: 'click', points: [] },
    { action: 'click', points: Array.from({ length: 13 }, (_, i) => ({ x: i * 10 + 1, y: 200 })) },
    { action: 'click', points: [{ x: 100, y: 100 }, { x: 104, y: 100 }] },
    { action: 'drag', from: { x: 100, y: 100 }, to: { x: 100, y: 100 } },
    { action: 'drag', ...drag, points: [] }, { action: 'drag', from: drag.from },
    { action: 'click', points: [{ x: 500, y: 500, z: 0 }] }];
  for (const value of [0, 1000, NaN, Infinity, -1, '500', undefined]) {
    invalid.push({ action: 'click', points: [{ x: value, y: 500 }] });
    invalid.push({ action: 'drag', from: { x: 500, y: value }, to: { x: 600, y: 600 } });
  }
  for (const value of invalid) assert.throws(() => validateChallengeAction(value), { code: 'captcha_action_invalid' });
});

test('snapshot copia a geometria e exige x, y, largura e altura estáveis', () => {
  const original = { ...box };
  const snapshot = snapshotChallengeBox(original);
  original.x++;
  assert.deepEqual(snapshot, box);
  assert.equal(sameChallengeBox(snapshot, box), true);
  for (const key of ['x', 'y', 'width', 'height']) assert.equal(sameChallengeBox(snapshot, { ...box, [key]: box[key] + 0.01 }), false);
  for (const value of [null, { ...box, width: 0 }, { ...box, x: -1 }, { ...box, y: NaN }, { ...box, width: Infinity }, { ...box, width: 100001 }]) {
    assert.throws(() => snapshotChallengeBox(value), { code: 'capture_geometry_changed' });
    assert.equal(sameChallengeBox(snapshot, value), false);
  }
});

function pointerFixture({ failAt, abortAt, fallback = false } = {}) {
  const events = [];
  const controller = new AbortController();
  const send = async event => {
    events.push(event);
    if (events.length === abortAt) controller.abort();
    if (events.length === failAt) throw new Error('synthetic dispatch failure');
  };
  const page = {
    waitForTimeout: async ms => { assert.equal(ms, 20); },
    mouse: {
      move: async (x, y) => send({ type: 'move', x, y }),
      down: async value => send({ type: 'down', ...value }),
      up: async value => send({ type: 'up', ...value })
    }
  };
  return { page, events, controller, cdp: fallback ? undefined : { send: async (method, event) => { assert.equal(method, 'Input.dispatchMouseEvent'); await send(event); } } };
}

test('CDP envia trajetória linear limitada com botão pressionado até a soltura', async () => {
  const f = pointerFixture();
  await dragPointer(f.page, drag, { cdp: f.cdp, signal: f.controller.signal });
  assert.equal(f.events.length, 15);
  assert.deepEqual(f.events[1], { type: 'mousePressed', ...drag.from, button: 'left', buttons: 1, clickCount: 1 });
  const moves = f.events.slice(2, -1);
  assert.equal(moves.length, 12);
  for (const [index, value] of moves.entries()) {
    assert.equal(value.x, drag.from.x + (drag.to.x - drag.from.x) * (index + 1) / 12);
    assert.equal(value.y, drag.from.y + (drag.to.y - drag.from.y) * (index + 1) / 12);
    assert.equal(value.buttons, 1);
  }
  assert.deepEqual(f.events.at(-1), { type: 'mouseReleased', ...drag.to, button: 'left', buttons: 0, clickCount: 1 });
});

test('solta o botão mesmo quando press/move falha ou ocorre abort durante drag', async () => {
  for (const fallback of [false, true]) {
    for (const options of [{ failAt: 2 }, { failAt: 4 }, { abortAt: 2 }, { abortAt: 4 }]) {
      const f = pointerFixture({ ...options, fallback });
      await assert.rejects(dragPointer(f.page, drag, { cdp: f.cdp, signal: f.controller.signal }));
      assert.equal(f.events.at(-1).type, fallback ? 'up' : 'mouseReleased');
      assert.equal(f.events.filter(value => value.type === (fallback ? 'up' : 'mouseReleased')).length, 1);
    }
  }
});

test('fallback page.mouse mantém drag limitado e abort prévio não envia ação', async () => {
  const f = pointerFixture({ fallback: true });
  await dragPointer(f.page, drag, { signal: f.controller.signal });
  assert.equal(f.events.filter(value => value.type === 'move').length, 13);
  assert.deepEqual(f.events[1], { type: 'down', button: 'left' });
  assert.deepEqual(f.events.at(-1), { type: 'up', button: 'left' });
  const g = pointerFixture();
  g.controller.abort();
  await assert.rejects(dragPointer(g.page, drag, { cdp: g.cdp, signal: g.controller.signal }), { code: 'captcha_action_aborted' });
  assert.deepEqual(g.events, []);
});

test('executor de drag também recusa viewport inválido antes de enviar eventos', async () => {
  const f = pointerFixture();
  for (const value of [undefined, { ...drag, to: drag.from }, { ...drag, from: { x: -1, y: 100 } }, { ...drag, to: { x: NaN, y: 100 } }]) {
    await assert.rejects(dragPointer(f.page, value, { cdp: f.cdp }), { code: 'captcha_action_invalid' });
  }
  assert.deepEqual(f.events, []);
});
