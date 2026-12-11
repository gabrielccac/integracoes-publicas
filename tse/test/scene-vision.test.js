import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { locateSceneAction } from '../src/scene-vision.js';
import { unsupportedReasons } from '../src/action-reasons.js';

const image = await sharp({ create: { width: 100, height: 80, channels: 3, background: '#abc' } }).png().toBuffer();
const box = (left = 100, top = 200, right = 300, bottom = 400) => ({ left, top, right, bottom });
const candidate = (bounds = box()) => ({ role: 'candidate', box: bounds });
const clickScene = { mode: 'click', objects: [candidate(), candidate(box(500, 600, 700, 800))] };
const dragScene = { mode: 'drag', objects: [
  { role: 'destination', box: box(600, 600, 800, 800) },
  { role: 'source', box: box() },
  { role: 'destination', box: box(400, 400, 500, 500) }
] };
const clickDecision = { action: 'click', targets: [{ id: 2, count: 1 }, { id: 1, count: 1 }] };
const invalid = { code: 'vision_invalid', detailCode: 'vision_invalid_schema', message: 'Resposta inválida do serviço visual.' };
const mock = (responses, extra = {}) => {
  const calls = [];
  return {
    calls,
    options: {
      apiKey: 'chave-ficticia-scene',
      fetchImpl: async (_, request) => {
        calls.push(request);
        assert.ok(calls.length <= responses.length, 'Sem requests extras ou retries');
        return Response.json({ choices: [{ message: { content: JSON.stringify(responses[calls.length - 1]) } }] });
      },
      ...extra
    }
  };
};

test('localiza sem IDs e seleciona por IDs locais usando somente CAPTCHA e recortes ordenados', async () => {
  const order = [];
  const events = [];
  let savedCrops;
  const { calls, options } = mock([clickScene, clickDecision], {
    model: 'ignorado',
    telemetry: { event(name, fields) { assert.equal(this, options.telemetry); events.push({ name, fields }); } },
    async onScene(scene, crops) {
      order.push('scene');
      assert.equal(calls.length, 1);
      assert.deepEqual(scene, { mode: 'click', objects: clickScene.objects.map((object, index) => ({ id: index + 1, ...object })) });
      savedCrops = crops.map(crop => Buffer.from(crop));
      scene.objects[0].box.left = 900;
      crops[0].fill(0);
    },
    async reserveCall() { order.push('reserve'); assert.equal(calls.length, 1); },
    async onDecision(decision) { order.push('decision'); assert.deepEqual(decision, clickDecision); decision.targets[0].id = 99; }
  });
  assert.deepEqual(await locateSceneAction(image, options), { action: 'click', points: [{ x: 600, y: 700 }, { x: 200, y: 300 }] });
  assert.deepEqual(order, ['scene', 'reserve', 'decision']);
  assert.equal(calls.length, 2);
  for (const request of calls) {
    const body = JSON.parse(request.body);
    assert.equal(body.model, 'meta/muse-spark-1.3-contributor');
    assert.equal(body.max_tokens, 2000);
    assert.deepEqual(body.reasoning, { effort: 'minimal' });
  }
  const first = JSON.parse(calls[0].body).messages[0].content;
  const second = JSON.parse(calls[1].body).messages[0].content;
  assert.deepEqual(first.slice(1).map(part => part.image_url.url), [`data:image/png;base64,${image.toString('base64')}`]);
  assert.deepEqual(second.slice(1).map(part => part.image_url.url), [image, ...savedCrops].map(png => `data:image/png;base64,${png.toString('base64')}`));
  assert.match(first[0].text, /SEM IDs/);
  assert.match(first[0].text, /mais de 12 candidatos, não omita nem trunque/);
  assert.ok(second[0].text.indexOf('ID 1: role candidate') < second[0].text.indexOf('ID 2: role candidate'));
  assert.match(second[0].text, /nunca coordenadas/);
  assert.deepEqual(events, ['localize', 'select'].map(vision_stage => ({ name: 'vision.response', fields: { vision_http: 200, vision_stage } })));
});

test('click inclui counts alinhado apenas quando algum alvo pede repetição', async () => {
  const decision = { action: 'click', targets: [{ id: 2, count: 3 }, { id: 1, count: 1 }] };
  const { options } = mock([clickScene, decision]);
  assert.deepEqual(await locateSceneAction(image, options), {
    action: 'click', points: [{ x: 600, y: 700 }, { x: 200, y: 300 }], counts: [3, 1]
  });
});

test('drag usa centros e roles de origem e destino, não a ordem', async () => {
  const { options, calls } = mock([dragScene, { action: 'drag', from_id: 2, to_id: 1 }]);
  assert.deepEqual(await locateSceneAction(image, options), {
    action: 'drag', from: { x: 200, y: 300 }, to: { x: 700, y: 700 }
  });
  assert.equal(calls.length, 2);
});

test('unsupported aceita somente enum existente e não faz segunda chamada após localização', async () => {
  for (const reason of [undefined, ...unsupportedReasons]) {
    const fields = reason === undefined ? {} : { unsupported_reason: reason };
    const { options, calls } = mock([{ mode: 'unsupported', ...fields }], {
      reserveCall: () => assert.fail('Não reservar'), onScene: () => assert.fail('Não recortar')
    });
    assert.deepEqual(await locateSceneAction(image, options), { action: 'unsupported', ...fields });
    assert.equal(calls.length, 1);
    let recorded;
    const second = mock([clickScene, { action: 'unsupported', ...fields }], { onDecision: decision => { recorded = decision; } });
    assert.deepEqual(await locateSceneAction(image, second.options), { action: 'unsupported', ...fields });
    assert.deepEqual(recorded, { action: 'unsupported', ...fields });
  }
});

test('localização rejeita IDs do modelo, caixas e roles inválidos sem segunda chamada', async () => {
  const scenes = [
    { ...clickScene, id: 7 }, { mode: 'click', objects: [{ ...candidate(), id: 1 }] },
    { mode: 'click', objects: [] }, { mode: 'click', objects: Array(13).fill(candidate()) },
    { mode: 'click', objects: [{ role: 'source', box: box() }] },
    { mode: 'click', objects: [{ role: 'destination', box: box() }] },
    { mode: 'drag', objects: [candidate(), { role: 'source', box: box() }] },
    { mode: 'drag', objects: [{ role: 'source', box: box() }, { role: 'source', box: box() }] },
    { mode: 'drag', objects: [{ role: 'destination', box: box() }] },
    { mode: 'drag', objects: [{ role: 'source', box: box() }] },
    { mode: 'unsupported', unsupported_reason: 'private-raw-value' },
    { mode: 'unsupported', objects: [] },
    ...[box(0), box(1, 0), box(1, 1, 1000), box(1, 1, 999, 1000), box(500, 1, 400), box(1, 400, 999, 400), box('1'), { ...box(), extra: 'private' }]
      .map(bounds => ({ mode: 'click', objects: [candidate(bounds)] }))
  ];
  for (const scene of scenes) {
    const { calls, options } = mock([scene], { reserveCall: () => assert.fail('Não reservar') });
    await assert.rejects(locateSceneAction(image, options), invalid);
    assert.equal(calls.length, 1);
  }
});

test('seleção rejeita IDs inexistentes ou repetidos, counts inválidos, coordenadas e ações incompatíveis', async () => {
  const decisions = [
    ...[0, -1, 3, 13, 1.5, '1', null].map(id => ({ action: 'click', targets: [{ id, count: 1 }] })),
    ...[0, 4, -1, 1.5, '1', null, undefined].map(count => ({ action: 'click', targets: [{ id: 1, count }] })),
    { action: 'click', targets: [] }, { action: 'click', targets: [{ id: 1, count: 1 }, { id: 1, count: 2 }] },
    { action: 'click', targets: [{ id: 1, count: 1, x: 123 }] },
    { action: 'click', points: [{ x: 123, y: 456 }] },
    { action: 'click', targets: [{ id: 1, count: 1 }], points: [{ x: 123, y: 456 }] },
    { action: 'drag', from_id: 1, to_id: 2 },
    { action: 'unsupported', unsupported_reason: 'private-raw-value' },
    { action: 'unsupported', targets: [] }
  ];
  for (const decision of decisions) {
    const { options, calls } = mock([clickScene, decision]);
    await assert.rejects(locateSceneAction(image, options), invalid);
    assert.equal(calls.length, 2);
  }
  for (const decision of [
    { action: 'drag', from_id: 1, to_id: 2 }, { action: 'drag', from_id: 2, to_id: 2 },
    { action: 'drag', from_id: 2, to_id: 4 }, clickDecision
  ]) {
    await assert.rejects(locateSceneAction(image, mock([dragScene, decision]).options), invalid);
  }
});

test('limita soma a 24 e rejeita centros duplicados', async () => {
  const scene = { mode: 'click', objects: Array.from({ length: 12 }, (_, index) => candidate(box(1 + index * 50, 1, 10 + index * 50, 10))) };
  const targets = scene.objects.map((_, index) => ({ id: index + 1, count: 2 }));
  const result = await locateSceneAction(image, mock([scene, { action: 'click', targets }]).options);
  assert.equal(result.points.length, 12);
  assert.deepEqual(result.counts, Array(12).fill(2));
  await assert.rejects(locateSceneAction(image, mock([scene, { action: 'click', targets: targets.map(target => ({ ...target, count: 3 })) }]).options), invalid);
  await assert.rejects(locateSceneAction(image, mock([
    { mode: 'click', objects: [candidate(), candidate(box(150, 250, 250, 350))] }, clickDecision
  ]).options), invalid);
  await assert.rejects(locateSceneAction(image, mock([
    { mode: 'drag', objects: [{ role: 'source', box: box() }, { role: 'destination', box: box() }] },
    { action: 'drag', from_id: 1, to_id: 2 }
  ]).options), invalid);
});

test('centros candidatos até 4 unidades e drag com origem igual ao destino não reservam seleção', async () => {
  const scenes = [
    { mode: 'click', objects: [candidate(), candidate(box(150, 250, 250, 350))] },
    { mode: 'click', objects: [candidate(), candidate(box(104, 200, 304, 400))] },
    { mode: 'click', objects: [candidate(), candidate(box(102, 201, 302, 401))] },
    { mode: 'drag', objects: [{ role: 'source', box: box() }, { role: 'destination', box: box(150, 250, 250, 350) }] }
  ];
  for (const scene of scenes) {
    const { options, calls } = mock([scene], {
      reserveCall: () => assert.fail('Não reservar'), onScene: () => assert.fail('Não registrar cena inválida')
    });
    await assert.rejects(locateSceneAction(image, options), invalid);
    assert.equal(calls.length, 1);
  }
  const scene = { mode: 'click', objects: [candidate(), candidate(box(104.001, 200, 304.001, 400))] };
  assert.equal((await locateSceneAction(image, mock([scene, clickDecision]).options)).points.length, 2);
});

test('limita bytes agregados do original e recortes antes da segunda chamada', async () => {
  const padded = Buffer.concat([image, Buffer.alloc(10 * 1024 * 1024 - image.length)]);
  const { options, calls } = mock([clickScene], {
    reserveCall: () => assert.fail('Não reservar'), onScene: () => assert.fail('Não registrar imagens acima do limite')
  });
  await assert.rejects(locateSceneAction(padded, options), invalid);
  assert.equal(calls.length, 1);
});

test('falhas em onScene e reserva impedem segunda request; onDecision impede retorno', async () => {
  for (const callback of ['onScene', 'reserveCall', 'onDecision']) {
    const failure = Object.assign(new Error('diagnostic_write_failed'), { code: 'diagnostic_write_failed' });
    const { options, calls } = mock([clickScene, clickDecision], { [callback]: async () => { throw failure; } });
    await assert.rejects(locateSceneAction(image, options), error => error === failure);
    assert.equal(calls.length, callback === 'onDecision' ? 2 : 1);
  }
});

test('abort antes, durante requests e entre fases preserva signal e não continua', async () => {
  const prior = new AbortController();
  prior.abort(new Error('private-abort'));
  const first = mock([], { signal: prior.signal });
  await assert.rejects(locateSceneAction(image, first.options), { code: 'vision_cancelled' });
  assert.equal(first.calls.length, 0);
  for (const callback of ['onScene', 'reserveCall', 'onDecision']) {
    const controller = new AbortController();
    const { options, calls } = mock([clickScene, clickDecision], {
      signal: controller.signal, [callback]: async () => { controller.abort(new Error('private-abort')); }
    });
    await assert.rejects(locateSceneAction(image, options), { code: 'vision_cancelled', message: 'Consulta visual cancelada.' });
    assert.equal(calls.length, callback === 'onDecision' ? 2 : 1);
  }
  for (const abortAt of [1, 2]) {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(locateSceneAction(image, {
      apiKey: 'chave-ficticia', signal: controller.signal,
      fetchImpl: async (_, request) => {
        calls++;
        assert.equal(request.signal.aborted, false);
        if (calls === abortAt) {
          controller.abort(new Error('private-abort'));
          assert.equal(request.signal.aborted, true);
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify(clickScene) } }] });
      }
    }), { code: 'vision_cancelled', message: 'Consulta visual cancelada.' });
    assert.equal(calls, abortAt);
  }
});

test('erro HTTP ou JSON na primeira fase não gera seleção, retry ou texto bruto', async () => {
  for (const response of [new Response('private-raw-value', { status: 503 }),
    Response.json({ choices: [{ message: { content: 'private-raw-value' } }] })]) {
    let calls = 0;
    const events = [];
    await assert.rejects(locateSceneAction(image, {
      apiKey: 'chave-ficticia', telemetry: { event: (name, fields) => events.push({ name, fields }) },
      fetchImpl: async () => { calls++; return response; }, reserveCall: () => assert.fail('Não reservar')
    }), error => {
      assert.ok(['vision_http', 'vision_invalid'].includes(error.code));
      assert.equal(error.message.includes('private-raw-value'), false);
      return true;
    });
    assert.equal(calls, 1);
    assert.equal(events[0].fields.vision_stage, 'localize');
  }
});

test('falha ao decodificar PNG após localização impede callback e segunda request', async () => {
  const { options, calls } = mock([clickScene], {
    reserveCall: () => assert.fail('Não reservar'), onScene: () => assert.fail('Não registrar recortes inválidos')
  });
  await assert.rejects(locateSceneAction(image.subarray(0, 24), options), invalid);
  assert.equal(calls.length, 1);
});

test('erro HTTP na seleção identifica etapa e não repete requisição', async () => {
  const events = [];
  let calls = 0;
  await assert.rejects(locateSceneAction(image, {
    apiKey: 'chave-ficticia', telemetry: { event: (name, fields) => events.push({ name, fields }) },
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return Response.json({ choices: [{ message: { content: JSON.stringify(clickScene) } }] });
      return new Response('private-raw-value', { status: 429 });
    }
  }), { code: 'vision_http', message: 'O serviço visual recusou a solicitação.' });
  assert.equal(calls, 2);
  assert.deepEqual(events, [
    { name: 'vision.response', fields: { vision_http: 200, vision_stage: 'localize' } },
    { name: 'vision.response', fields: { vision_http: 429, vision_stage: 'select' } }
  ]);
});
