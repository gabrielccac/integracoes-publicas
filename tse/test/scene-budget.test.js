import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveBrowserChallenge } from '../src/challenge.js';

const click = { action: 'click', points: [{ x: 500, y: 500 }] };

function fixture({ grid = false, reject = true } = {}) {
  const controller = new AbortController();
  const records = [];
  const logs = [];
  const events = [];
  let image = 0;
  let offset = 0;
  let screenshots = 0;
  const box = { x: 100, y: 200, width: 300, height: 300 };
  const target = {
    first() { return this; }, isVisible: async () => true,
    boundingBox: async () => ({ ...box, x: box.x + offset }),
    screenshot: async () => { screenshots++; return Buffer.from(String(image)); }
  };
  const tiles = Array.from({ length: 9 }, () => ({
    isConnected: true, isVisible: async () => true,
    boundingBox: async () => ({ ...box }),
    screenshot: async () => Buffer.from('tile'), dispose: async () => {}
  }));
  const tileList = {
    count: async () => 9, elementHandles: async () => tiles,
    evaluateAll: async (fn, handles) => handles ? fn(tiles, handles) : Array(9).fill(false),
    nth: index => tiles[index]
  };
  const submit = { getAttribute: async () => 'Verify', click: async () => {
    events.push('submit');
    if (!reject) controller.abort();
  } };
  const frame = {
    url: () => 'https://newassets.hcaptcha.com/mock#frame=challenge',
    frameElement: async () => ({ isVisible: async () => true }),
    locator: selector => selector === '.task-grid' ? { first: () => ({ isVisible: async () => grid }) }
      : selector === '.task-grid .task' ? tileList : selector === '.button-submit[role="button"]' ? submit : target
  };
  const page = {
    frames: () => [frame], isClosed: () => false, waitForTimeout: async () => {},
    waitForResponse: () => Promise.resolve({ json: async () => ({ pass: false }) }),
    context: () => ({ newCDPSession: async () => ({
      send: async (method, event) => events.push(event), detach: async () => events.push('detach')
    }) })
  };
  const options = {
    signal: controller.signal,
    telemetry: { event: (event, fields) => logs.push({ event, ...fields }) },
    record: async (stage, fields, images) => records.push({ stage, fields, images })
  };
  return { page, options, controller, records, logs, events, change: () => image++, move: () => offset++, screenshots: () => screenshots };
}

test('duas fases em duas tentativas consomem quatro chamadas globais com round consistente', async () => {
  const f = fixture();
  let requests = 0;
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateSceneAction: async (image, options) => {
    requests++;
    const scene = { mode: 'click', objects: [{ id: 1, box: { x: 100, y: 100, width: 100, height: 100 } }] };
    await options.onScene(scene, [Buffer.from('crop')]);
    await options.reserveCall();
    requests++;
    await options.onDecision({ action: 'click', targets: [{ id: 1, count: 1 }] });
    if (requests === 2) f.change();
    return click;
  } });
  assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 4 });
  assert.equal(requests, 4);
  assert.deepEqual(f.logs.filter(log => log.event === 'vision.started').map(log => [log.round, log.model_calls]), [[1, 1], [1, 2], [2, 3], [2, 4]]);
  for (const stage of ['capture', 'localization', 'id_selection', 'selection']) {
    assert.deepEqual(f.records.filter(record => record.stage === stage).map(record => record.fields.round), [1, 2]);
  }
  assert.equal(f.records.find(record => record.stage === 'pre_click').fields.round, 2);
  const localized = f.records.find(record => record.stage === 'localization');
  assert.equal(localized.fields.scene_mode, 'click');
  assert.equal(localized.fields.objects.length, 1);
  assert.deepEqual(localized.images, { object1: Buffer.from('crop') });
  assert.deepEqual(f.records.find(record => record.stage === 'id_selection').fields, { round: 1, action: 'click', targets: [{ id: 1, count: 1 }] });
});

test('teto um bloqueia segunda reserva sem mascarar limite nem gastar segunda request', async () => {
  const f = fixture();
  let requests = 0;
  const result = await solveBrowserChallenge(f.page, { ...f.options, maxRounds: 1, locateSceneAction: async (image, options) => {
    requests++;
    f.change();
    await options.reserveCall();
    requests++;
    return click;
  } });
  assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 1 });
  assert.equal(requests, 1);
  assert.equal(f.logs.filter(log => log.event === 'vision.started').length, 1);
  assert.equal(f.events.length, 0);
  assert.equal(f.screenshots(), 1);
});

test('PNG ou geometria alterados entre fases impedem a segunda request e ação obsoleta', async () => {
  for (const change of ['change', 'move']) {
    const f = fixture();
    let requests = 0;
    const result = await solveBrowserChallenge(f.page, { ...f.options, captureRetryLimit: 0,
      locateSceneAction: async (image, options) => {
        requests++;
        f[change]();
        await options.reserveCall();
        requests++;
        return click;
      }
    });
    assert.deepEqual(result, { status: 'manual', motivo: 'capture_unstable', rodadas: 1 });
    assert.equal(requests, 1);
    assert.equal(f.events.length, 0);
    assert.equal(f.logs.filter(log => log.event === 'vision.started').length, 1);
    const failed = f.records.find(record => record.stage === 'capture_failed');
    assert.equal(failed.fields.round, 1);
    assert.equal(failed.fields.capture_code, change === 'change' ? 'capture_grid_changed' : 'capture_geometry_changed');
    assert.ok(failed.images.after);
  }
});

test('recaptura entre fases usa somente saldo global e mantém round por tentativa', async () => {
  for (const change of ['change', 'move']) {
    const f = fixture();
    let requests = 0;
    const result = await solveBrowserChallenge(f.page, { ...f.options, maxRounds: 3,
      locateSceneAction: async (image, options) => {
        requests++;
        if (requests === 1) f[change]();
        await options.reserveCall();
        requests++;
        return click;
      }
    });
    assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 3 });
    assert.equal(requests, 3);
    assert.deepEqual(f.logs.filter(log => log.event === 'vision.started').map(log => [log.round, log.model_calls]), [[1, 1], [2, 2], [2, 3]]);
    assert.deepEqual(f.records.filter(record => record.stage === 'capture').map(record => record.fields.round), [1, 2]);
    assert.equal(f.records.find(record => record.stage === 'selection').fields.round, 2);
    assert.equal(f.records.find(record => record.stage === 'pre_click').fields.round, 2);
    assert.equal(f.events.filter(event => event.type === 'mousePressed').length, 1);
  }
});

test('orçamento 2+2 não reinicia após stale e impede uma quinta chamada', async () => {
  const f = fixture();
  let requests = 0;
  const result = await solveBrowserChallenge(f.page, { ...f.options, locateSceneAction: async (image, options) => {
    requests++;
    await options.reserveCall();
    requests++;
    f.change();
    return click;
  } });
  assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 4 });
  assert.equal(requests, 4);
  assert.equal(f.events.length, 0);
});

test('unsupported da primeira fase consome somente uma chamada e callbacks são opcionais', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, { signal: f.controller.signal, locateSceneAction: async (image, options) => {
    assert.equal(options.onScene, undefined);
    assert.equal(options.onDecision, undefined);
    return { action: 'unsupported', unsupported_reason: 'targets_uncertain' };
  } });
  assert.deepEqual(result, { status: 'manual', motivo: 'captcha_action_unsupported', rodadas: 1 });
  assert.equal(f.events.length, 0);
});

test('falha entre fases mantém custo e abort impede segunda reserva e dispatch', async () => {
  for (const abort of [false, true]) {
    const f = fixture();
    let requests = 0;
    const result = await solveBrowserChallenge(f.page, { ...f.options, locateSceneAction: async (image, options) => {
      requests++;
      if (!abort) throw new Error('private response');
      f.controller.abort();
      await options.reserveCall();
      requests++;
      return click;
    } });
    assert.equal(result.status, abort ? 'interrompido' : 'manual');
    if (!abort) assert.equal(result.motivo, 'solver_indisponivel');
    assert.equal(result.rodadas, 1);
    assert.equal(requests, 1);
    assert.equal(f.events.length, 0);
    assert.equal(JSON.stringify(f.logs).includes('private response'), false);
  }
});

test('erro depois da segunda reserva não devolve chamadas e stale permite só o saldo global', async () => {
  const f = fixture();
  let requests = 0;
  const result = await solveBrowserChallenge(f.page, { ...f.options, maxRounds: 3, locateSceneAction: async (image, options) => {
    requests++;
    await options.reserveCall();
    requests++;
    f.change();
    throw new Error('private response');
  } });
  assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 3 });
  assert.equal(requests, 3);
  assert.deepEqual(f.logs.filter(log => log.event === 'vision.started').map(log => log.round), [1, 1, 2]);
});

test('grid, locateAction e locatePoints legados seguem consumindo uma chamada', async () => {
  for (const mode of ['grid', 'action', 'points']) {
    const f = fixture({ grid: mode === 'grid' });
    let calls = 0;
    const locate = async () => { calls++; return mode === 'grid' ? { tiles: [1] } : mode === 'points' ? { points: click.points } : click; };
    const result = await solveBrowserChallenge(f.page, { ...f.options, maxRounds: 1,
      locateSceneAction: async () => assert.fail('legacy precedence'),
      ...(mode === 'grid' ? { locateTiles: locate } : mode === 'points' ? { locatePoints: locate } : { locateAction: locate })
    });
    assert.deepEqual(result, { status: 'manual', motivo: 'limite_de_rodadas', rodadas: 1 });
    assert.equal(calls, 1);
    assert.equal(f.logs.filter(log => log.event === 'vision.started').length, 1);
  }
});
