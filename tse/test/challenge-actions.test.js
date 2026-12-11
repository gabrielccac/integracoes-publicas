import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveBrowserChallenge } from '../src/challenge.js';

const normalizedDrag = { action: 'drag', from: { x: 200, y: 250 }, to: { x: 800, y: 750 } };
const viewportDrag = { from: { x: 200, y: 300 }, to: { x: 500, y: 500 } };

function fixture({ browser = 'chromium', skip = false, boxes, images, failDispatch, abortDispatch, verification, abortOnSubmit = true } = {}) {
  const controller = new AbortController();
  const events = [];
  const records = [];
  const logs = [];
  let boxReads = 0;
  let captures = 0;
  const box = { x: 100, y: 200, width: 500, height: 400 };
  const canvas = {
    first() { return this; }, isVisible: async () => true,
    boundingBox: async () => { events.push('box'); return boxes?.(++boxReads, box) ?? { ...box }; },
    screenshot: async () => { events.push('capture'); return Buffer.from(images?.(++captures) || 'static'); }
  };
  const submit = { getAttribute: async () => skip ? 'Skip' : 'Verify', click: async () => { events.push('submit'); if (abortOnSubmit) controller.abort(); } };
  const frame = {
    url: () => 'https://newassets.hcaptcha.com/mock#frame=challenge',
    frameElement: async () => ({ isVisible: async () => true }),
    locator: selector => selector === '.task-grid' ? { first: () => ({ isVisible: async () => false }) } : selector.includes('canvas') ? canvas : submit
  };
  const page = {
    frames: () => [frame], isClosed: () => false, waitForTimeout: async () => {},
    context: () => ({
      browser: () => ({ browserType: () => ({ name: () => browser }) }),
      newCDPSession: async () => ({
        send: async (method, value) => {
          events.push(value);
          if (abortDispatch?.(value)) controller.abort();
          if (failDispatch?.(value)) throw new Error('synthetic private dispatch error');
        },
        detach: async () => { events.push('detach'); }
      })
    }),
    mouse: {
      move: async (x, y) => { events.push({ type: 'move', x, y }); },
      down: async options => { events.push({ type: 'down', ...options }); },
      up: async options => { events.push({ type: 'up', ...options }); },
      click: async (x, y) => { events.push({ type: 'click', x, y }); }
    }
  };
  if (verification) page.waitForResponse = (predicate, options) => {
    assert.equal(options.timeout, 5000);
    assert.equal(predicate({ url: () => 'https://api.hcaptcha.com/checkcaptcha/mock' }), true);
    return verification();
  };
  const options = { signal: controller.signal,
    telemetry: { event: (event, fields) => logs.push({ event, ...fields }) },
    record: async (stage, fields, images) => records.push({ stage, fields, images }) };
  return { page, options, controller, events, records, logs };
}

test('canvas usa locateAction e registra drag normalizado e viewport sem cliques falsos', async () => {
  const f = fixture();
  let calls = 0;
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => {
    calls++;
    assert.ok(f.events.indexOf('box') < f.events.indexOf('capture'));
    return normalizedDrag;
  } });
  assert.equal(result.rodadas, 1);
  assert.equal(calls, 1);
  assert.deepEqual(f.records.find(value => value.stage === 'selection').fields, { round: 1, format: 'pontos_canvas', ...normalizedDrag });
  const before = f.records.find(value => value.stage === 'pre_drag');
  const after = f.records.filter(value => value.stage === 'post_drag').at(-1);
  assert.deepEqual(before.fields, { round: 1, format: 'pontos_canvas', action: 'drag', drag: viewportDrag });
  assert.deepEqual(after.fields, before.fields);
  assert.ok(before.images.before);
  assert.ok(after.images.after);
  assert.equal(f.records.some(value => /_click$/.test(value.stage)), false);
  assert.equal(f.logs.find(value => value.event === 'captcha.action').action, 'drag');
  assert.ok(f.events.indexOf('submit') > f.events.findIndex(value => value.type === 'mouseReleased'));
  assert.equal(f.events.at(-1), 'detach');
});

test('click explícito e locatePoints legado mantêm recorder pre_click/post_click', async () => {
  for (const legacy of [false, true]) {
    const f = fixture();
    const result = await solveBrowserChallenge(f.page, { ...f.options,
      locateAction: async () => legacy ? assert.fail('Injeção legada deve ter prioridade') : { action: 'click', points: [{ x: 500, y: 500 }] },
      ...(legacy ? { locatePoints: async () => ({ points: [{ x: 500, y: 500 }] }) } : {}) });
    assert.equal(result.rodadas, 1);
    assert.deepEqual(f.records.find(value => value.stage === 'pre_click').fields.clicks, [{ x: 350, y: 400 }]);
    assert.ok(f.records.some(value => value.stage === 'post_click' && value.images?.after));
  }
});

test('unsupported e ações inválidas terminam em manual sem mouse nem submit', async () => {
  for (const [action, code] of [[{ action: 'unsupported' }, 'captcha_action_unsupported'], [{ action: 'click', points: [] }, 'captcha_action_invalid'], [{ ...normalizedDrag, to: normalizedDrag.from }, 'captcha_action_invalid'], [{ ...normalizedDrag, extra: 1 }, 'captcha_action_invalid']]) {
    const f = fixture();
    const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => action });
    assert.equal(result.motivo, code);
    assert.equal(f.events.some(value => typeof value === 'object'), false);
    assert.equal(f.events.includes('submit'), false);
  }
});

test('geometria alterada durante inferência descarta coordenadas mesmo com PNG idêntico', async () => {
  for (const key of ['x', 'y', 'width', 'height']) {
    const f = fixture({ boxes: (read, box) => ({ ...box, [key]: box[key] + (read >= 3 ? 1 : 0) }) });
    let calls = 0;
    const result = await solveBrowserChallenge(f.page, { ...f.options, maxRounds: 1, locateAction: async () => { calls++; return normalizedDrag; } });
    assert.equal(result.motivo, 'limite_de_rodadas');
    assert.equal(calls, 1);
    assert.ok(f.records.some(value => value.fields.capture_code === 'capture_geometry_changed'));
    assert.equal(f.events.some(value => typeof value === 'object'), false);
  }
});

test('revalida bbox imediatamente antes de dispatch depois do recorder e da sessão CDP', async () => {
  const f = fixture({ boxes: (read, box) => ({ ...box, x: box.x + (read >= 4 ? 1 : 0) }) });
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => normalizedDrag });
  assert.equal(result.motivo, 'capture_geometry_changed');
  assert.equal(f.events.some(value => typeof value === 'object'), false);
  assert.equal(f.events.at(-1), 'detach');
});

test('PNG alterado impede ação antiga e respeita quatro chamadas máximas', async () => {
  const f = fixture({ images: count => String(count) });
  let calls = 0;
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => { calls++; return normalizedDrag; } });
  assert.equal(result.motivo, 'limite_de_rodadas');
  assert.equal(calls, 4);
  assert.equal(f.events.some(value => typeof value === 'object'), false);
});

test('captura instável limita oito recapturas sem chamar inferência', async () => {
  const f = fixture({ boxes: (read, box) => ({ ...box, x: read }) });
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => assert.fail('Sem geometria estável') });
  assert.equal(result.motivo, 'capture_unstable');
  assert.equal(result.rodadas, 0);
  assert.equal(f.logs.filter(value => value.event === 'captcha.capture_retry').length, 8);
});

test('drag solta antes de detach em falha e abort, sem submeter seleção parcial', async () => {
  for (const abort of [false, true]) {
    const f = fixture({ [abort ? 'abortDispatch' : 'failDispatch']: value => value.type === 'mouseMoved' && value.buttons === 1 });
    const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => normalizedDrag });
    assert.equal(result.status, abort ? 'interrompido' : 'manual');
    assert.equal(f.events.at(-2).type, 'mouseReleased');
    assert.equal(f.events.at(-1), 'detach');
    assert.equal(f.events.includes('submit'), false);
    if (!abort) assert.equal(f.logs.at(-1).operation, 'drag');
  }
});

test('Firefox e WebKit executam drag com page.mouse sem CDP', async () => {
  for (const browser of ['firefox', 'webkit']) {
    const f = fixture({ browser });
    await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => normalizedDrag });
    assert.deepEqual(f.events.find(value => value.type === 'down'), { type: 'down', button: 'left' });
    assert.equal(f.events.filter(value => value.type === 'move').length, 13);
    assert.ok(f.events.find(value => value.type === 'up'));
    assert.equal(f.events.includes('detach'), false);
  }
});

test('dispatch de drag não implica aceitação: Skip impede submit', async () => {
  const f = fixture({ skip: true });
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => normalizedDrag });
  assert.equal(result.motivo, 'selecao_nao_confirmada');
  assert.ok(f.events.find(value => value.type === 'mouseReleased'));
  assert.equal(f.events.includes('submit'), false);
});

test('abort após inferência não envia ação', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => { f.controller.abort(); return normalizedDrag; } });
  assert.equal(result.status, 'interrompido');
  assert.equal(f.events.some(value => typeof value === 'object'), false);
});

test('abort no recorder de captura impede chamada visual e abort pós-ação impede submit', async () => {
  for (const abortStage of ['capture', 'pre_drag', 'post_drag']) {
    const f = fixture();
    let calls = 0;
    const record = async (stage, fields, images) => {
      await f.options.record(stage, fields, images);
      if (stage === abortStage) f.controller.abort();
    };
    const result = await solveBrowserChallenge(f.page, { ...f.options, record, locateAction: async () => { calls++; return normalizedDrag; } });
    assert.equal(result.status, 'interrompido');
    assert.equal(calls, abortStage === 'capture' ? 0 : 1);
    assert.equal(f.events.includes('submit'), false);
    if (abortStage !== 'post_drag') assert.equal(f.events.some(value => typeof value === 'object'), false);
  }
});

test('recapturas antes e depois da inferência compartilham o mesmo orçamento', async () => {
  const f = fixture({ boxes: (read, box) => ({ ...box, x: box.x + (read === 2 ? 1 : 0) }), images: count => String(count) });
  let calls = 0;
  const result = await solveBrowserChallenge(f.page, { ...f.options, captureRetryLimit: 1, locateAction: async () => { calls++; return normalizedDrag; } });
  assert.equal(result.motivo, 'capture_unstable');
  assert.equal(calls, 1);
  assert.equal(f.logs.filter(value => value.event === 'captcha.capture_retry').length, 1);
  assert.equal(f.events.some(value => typeof value === 'object'), false);
});

test('pass:false é resposta do provedor, nunca timeout ou aceitação inferida do drag', async () => {
  for (const timeout of [false, true]) {
    const f = fixture({ abortOnSubmit: false, verification: () => timeout
      ? Promise.reject(Object.assign(new Error('synthetic timeout'), { name: 'TimeoutError' }))
      : Promise.resolve({ json: async () => ({ pass: false }) }) });
    const telemetry = { event: (event, fields) => {
      f.options.telemetry.event(event, fields);
      if (event === 'captcha.verification' || event === 'captcha.verification_timeout') f.controller.abort();
    } };
    await solveBrowserChallenge(f.page, { ...f.options, telemetry, locateAction: async () => normalizedDrag });
    assert.equal(f.logs.some(value => value.event === 'captcha.verification_timeout'), timeout);
    const checked = f.logs.find(value => value.event === 'captcha.verification');
    assert.equal(checked?.provider_pass, timeout ? undefined : false);
  }
});

test('limites maiores que quatro inferências ou oito recapturas são recusados', async () => {
  const f = fixture();
  for (const options of [{ maxRounds: 5 }, { maxRounds: 0 }, { maxRounds: NaN }, { maxRounds: 1.5 }, { maxRounds: '4' }, { captureRetryLimit: 9 }]) {
    await assert.rejects(solveBrowserChallenge(f.page, { ...f.options, ...options }));
  }
});

test('injeção legada sem bbox pode cancelar, mas nunca despacha uma seleção sem snapshot', async () => {
  const f = fixture();
  const frame = f.page.frames()[0];
  const canvas = frame.locator('.challenge-container canvas');
  delete canvas.boundingBox;
  const result = await solveBrowserChallenge(f.page, { ...f.options, locatePoints: async () => ({ points: [{ x: 500, y: 500 }] }) });
  assert.equal(result.motivo, 'capture_geometry_changed');
  assert.equal(f.events.some(value => typeof value === 'object'), false);
  assert.equal(f.events.includes('submit'), false);
});

test('vision.completed conserva apenas o detailCode estruturado da falha visual', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateAction: async () => {
    throw Object.assign(new Error('synthetic private body'), { code: 'vision_invalid', detailCode: 'vision_invalid_schema' });
  } });
  assert.equal(result.status, 'manual');
  assert.equal(f.logs.find(value => value.event === 'vision.completed').vision_error_detail, 'vision_invalid_schema');
  assert.equal(JSON.stringify(f.logs).includes('synthetic private body'), false);
});
