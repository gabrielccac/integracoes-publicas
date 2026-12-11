import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { locateChallengeAction, locateChallengePoints, locateGridTiles } from '../src/vision.js';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=', 'base64');
const apiKey = 'chave-ficticia-actions';
const click = { action: 'click', points: [{ x: 123.5, y: 456 }] };
const drag = { action: 'drag', from: { x: 100, y: 200 }, to: { x: 800, y: 700 } };
const reply = content => Response.json({ choices: [{ message: { content } }] });
const options = fetchImpl => ({ apiKey, fetchImpl });
const invalidResponse = detailCode => error => {
  assert.equal(error.message, 'Resposta inválida do serviço visual.');
  assert.equal(error.code, 'vision_invalid');
  assert.equal(error.detailCode, detailCode);
  assert.equal(error.cause, undefined);
  assert.deepEqual(Object.keys(error).sort(), ['code', 'detailCode']);
  return true;
};

test('ação usa recorte e contrato discriminado com modelo exato, minimal e uma única chamada', async () => {
  let calls = 0;
  const events = [];
  const result = await locateChallengeAction(image, {
    ...options(async (url, request) => {
      calls++;
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.deepEqual(request.headers, {
        Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json'
      });
      assert.ok(request.signal instanceof AbortSignal);
      assert.equal(request.signal.aborted, false);
      assert.equal(request.body.includes(apiKey), false);
      assert.equal(url.includes(apiKey), false);
      const body = JSON.parse(request.body);
      // O modelo pedido é respeitado, como já acontecia no contrato de pontos:
      // forçar um modelo aqui fazia qualquer comparação entre modelos medir o
      // mesmo modelo com nomes diferentes.
      assert.equal(body.model, 'modelo-ficticio-ignorado');
      assert.equal(body.max_tokens, 2000);
      assert.deepEqual(body.reasoning, { effort: 'minimal' });
      assert.equal(body.messages.length, 1);
      assert.equal(body.messages[0].role, 'user');
      assert.equal(body.messages[0].content.length, 2);
      const [instruction, picture] = body.messages[0].content;
      assert.equal(instruction.type, 'text');
      for (const term of ['Leia a instrução no próprio recorte', 'seleção', 'multiseleção', 'arrasto',
        '"action":"click"', '"action":"drag"', '"from"', '"to"', '"action":"unsupported"',
        'SEM coordenadas', 'recorte inteiro', '1000', 'mais de 4', 'Não invente ação', 'ilegível',
        'ambígua', 'digitação', 'áudio', 'múltiplos arrastos', 'sem campos adicionais']) {
        assert.ok(instruction.text.includes(term), term);
      }
      // O recorte enviado é ampliado, então o base64 não é mais o de entrada:
      // o contrato é enviar um PNG maior que o original.
      // Este recorte de 1x1 não é decodificável pelo sharp, então vale o
      // fallback: a chamada segue com a imagem original, sem falhar.
      // O recorte vai ampliado; o contrato é enviar um PNG em data URL.
      assert.equal(picture.type, 'image_url');
      assert.ok(picture.image_url.url.startsWith('data:image/png;base64,'));
      return reply(JSON.stringify(click));
    }),
    model: 'modelo-ficticio-ignorado',
    telemetry: { event: (event, fields) => events.push({ event, ...fields }) }
  });
  assert.deepEqual(result, click);
  assert.equal(calls, 1);
  assert.deepEqual(events, [{ event: 'vision.response', vision_http: 200 }]);
});

test('aceita clique, multiseleção, arrasto e unsupported sem transformar coordenadas', async () => {
  const values = [
    click,
    { action: 'click', points: [{ x: 10, y: 10 }, { x: 14.001, y: 10 }] },
    { action: 'click', points: Array.from({ length: 12 }, (_, index) => ({ x: 0.001 + index * 80, y: 999.999 })) },
    drag,
    { action: 'drag', from: { x: 0.001, y: 999.999 }, to: { x: 999.999, y: 0.001 } },
    { action: 'drag', from: { x: 100, y: 100 }, to: { x: 100, y: 100.001 } },
    { action: 'unsupported' }
  ];
  for (const value of values) {
    for (const content of [JSON.stringify(value), ` \n\`\`\`json\n${JSON.stringify(value)}\n\`\`\` \n`]) {
      assert.deepEqual(await locateChallengeAction(image, options(async () => reply(content))), value);
    }
  }
});

test('rejeita discriminantes inválidos, mistura de ações e campos adicionais em todos os níveis', async () => {
  const invalid = [
    null, [], {}, { points: click.points }, { action: 'CLICK', points: click.points },
    { action: 'select', points: click.points }, { action: null }, { action: 1 },
    { action: 'click' }, { action: 'click', from: drag.from, to: drag.to },
    { ...click, from: drag.from }, { ...click, to: drag.to }, { ...click, tiles: [1] },
    { ...click, extra: 'ficticio' }, { action: 'click', points: [{ x: 1, y: 2, extra: 3 }] },
    { action: 'drag', from: drag.from }, { action: 'drag', to: drag.to },
    { ...drag, points: click.points }, { ...drag, extra: true },
    { ...drag, from: { ...drag.from, extra: 1 } }, { ...drag, to: { ...drag.to, extra: 1 } },
    { action: 'unsupported', points: [] }, { action: 'unsupported', points: null },
    { action: 'unsupported', from: drag.from }, { action: 'unsupported', to: drag.to },
    { action: 'unsupported', x: 1, y: 2 }, { action: 'unsupported', reason: 'ficticio' }
  ];
  for (const value of invalid) {
    await assert.rejects(locateChallengeAction(image, options(async () => reply(JSON.stringify(value)))),
      invalidResponse('vision_invalid_schema'));
  }
});

test('valida limites, tipos e finitude de cada coordenada de clique e arrasto', async () => {
  for (const value of [0, 1000, -1, 1001, '5', null, true, {}, []]) {
    for (const axis of ['x', 'y']) {
      const invalid = [
        { action: 'click', points: [{ x: 100, y: 200, [axis]: value }] },
        { ...drag, from: { ...drag.from, [axis]: value } },
        { ...drag, to: { ...drag.to, [axis]: value } }
      ];
      for (const result of invalid) {
        await assert.rejects(locateChallengeAction(image, options(async () => reply(JSON.stringify(result)))),
          invalidResponse('vision_invalid_schema'));
      }
    }
  }
  for (const content of [
    '{"action":"click","points":[{"x":1e400,"y":1}]}',
    '{"action":"click","points":[{"x":1,"y":-1e400}]}',
    '{"action":"drag","from":{"x":1e400,"y":1},"to":{"x":2,"y":3}}',
    '{"action":"drag","from":{"x":2,"y":3},"to":{"x":1,"y":-1e400}}'
  ]) {
    await assert.rejects(locateChallengeAction(image, options(async () => reply(content))),
      invalidResponse('vision_invalid_schema'));
  }
  for (const point of [null, [], {}, { x: 1 }, { y: 2 }, [1, 2], '1,2']) {
    for (const value of [
      { action: 'click', points: [point] }, { ...drag, from: point }, { ...drag, to: point }
    ]) {
      await assert.rejects(locateChallengeAction(image, options(async () => reply(JSON.stringify(value)))),
        invalidResponse('vision_invalid_schema'));
    }
  }
});

test('cliques exigem 1 a 12 pontos separados por mais de 4 unidades euclidianas', async () => {
  const invalidPoints = [null, {}, [], Array.from({ length: 13 }, (_, index) => ({ x: 10 + index * 10, y: 20 })),
    [{ x: 10, y: 10 }, { x: 10, y: 10 }],
    [{ x: 10, y: 10 }, { x: 14, y: 10 }],
    [{ x: 10, y: 10 }, { x: 12, y: 12 }],
    [{ x: 10, y: 10 }, { x: 100, y: 100 }, { x: 10, y: 14 }]
  ];
  for (const points of invalidPoints) {
    await assert.rejects(locateChallengeAction(image, options(async () => reply(JSON.stringify({ action: 'click', points })))),
      invalidResponse('vision_invalid_schema'));
  }
  await assert.rejects(locateChallengeAction(image, options(async () => reply(JSON.stringify({
    action: 'drag', from: { x: 100, y: 200 }, to: { x: 100, y: 200 }
  })))), invalidResponse('vision_invalid_schema'));
});

test('distingue envelope, JSON e schema preservando código legado e sem guardar resposta bruta', async () => {
  const sensitive = 'resposta-remota-ficticia-nao-deve-ser-exposta';
  const events = [];
  const cases = [
    [() => new Response(sensitive), 'vision_invalid_envelope'],
    ...[null, {}, { choices: [] }, { choices: [{ message: { content: { sensitive } } }] }]
      .map(value => [() => Response.json(value), 'vision_invalid_envelope']),
    ...[sensitive, '{', '{"action":"click","points":[{"x":NaN,"y":1}]}']
      .map(content => [() => reply(content), 'vision_invalid_json']),
    [() => reply(JSON.stringify({ ...click, extra: sensitive })), 'vision_invalid_schema']
  ];
  for (const [response, detailCode] of cases) {
    await assert.rejects(locateChallengeAction(image, {
      ...options(async () => response()),
      telemetry: { event: (event, fields) => events.push({ event, ...fields }) }
    }), error => {
      invalidResponse(detailCode)(error);
      for (const text of [String(error), error.stack, JSON.stringify(error)]) {
        assert.equal(text.includes(sensitive), false);
        assert.equal(text.includes(apiKey), false);
        assert.equal(text.includes(image.toString('base64')), false);
      }
      return true;
    });
  }
  for (const wrapped of [`Texto ${JSON.stringify(click)}`, `${JSON.stringify(click)} {}`, `\`\`\`json
${JSON.stringify(click)}
\`\`\`
${sensitive}`]) {
    assert.deepEqual(await locateChallengeAction(image, options(async () => reply(wrapped))), click);
  }
  assert.equal(events.length, cases.length);
  assert.ok(events.every(event => JSON.stringify(event) === JSON.stringify({ event: 'vision.response', vision_http: 200 })));
});

test('APIs antigas mantêm formato, modelo configurável e vision_invalid', async () => {
  for (const [locate, value] of [
    [opts => locateChallengePoints(image, opts), { points: Array(12).fill({ x: 1, y: 2 }) }],
    [opts => locateGridTiles({ image, tiles: Array(9).fill(image) }, opts), { tiles: [1, 5, 9] }]
  ]) {
    assert.deepEqual(await locate({
      ...options(async (_, request) => {
        assert.equal(JSON.parse(request.body).model, 'modelo-ficticio-legado');
        return reply(JSON.stringify(value));
      }),
      model: 'modelo-ficticio-legado'
    }), value);
    await assert.rejects(locate(options(async () => reply('{}'))), invalidResponse('vision_invalid_schema'));
  }
});

test('ação valida PNG e chave antes da rede', async () => {
  const fetchImpl = () => assert.fail('Rede não deveria ser chamada');
  for (const invalid of [undefined, null, 'PNG', new Uint8Array(image), Buffer.alloc(0), Buffer.from('PNG'), Buffer.alloc(10 * 1024 * 1024 + 1)]) {
    await assert.rejects(locateChallengeAction(invalid, options(fetchImpl)), /PNG de até 10 MiB/);
  }
  for (const invalid of ['', '   ', null]) {
    await assert.rejects(locateChallengeAction(image, { apiKey: invalid, fetchImpl }), /OPENROUTER_API_KEY/);
  }
});

test('HTTP, redirect e transporte são sanitizados sem ler erros remotos nem repetir chamadas', async () => {
  for (const status of [301, 302, 307, 401, 429, 500, null]) {
    let calls = 0;
    const events = [];
    await assert.rejects(locateChallengeAction(image, {
      ...options(async (_, request) => {
        calls++;
        assert.equal(request.redirect, 'error');
        if (status === null) throw new Error(apiKey);
        return { ok: false, status, json: () => assert.fail('Não ler corpo de erro remoto') };
      }),
      telemetry: { event: (event, fields) => events.push({ event, ...fields }) }
    }), error => {
      assert.equal(error.code, status === null ? 'vision_transport' : 'vision_http');
      assert.equal(error.message, status === null ? 'Falha de conexão com o serviço visual.' : 'O serviço visual recusou a solicitação.');
      assert.equal(error.cause, undefined);
      assert.equal(error.stack.includes(apiKey), false);
      return true;
    });
    assert.equal(calls, 1);
    assert.deepEqual(events, status === null ? [] : [{ event: 'vision.response', vision_http: status }]);
  }
});

test('ação respeita cancelamento prévio e durante fetch sem expor motivo', async () => {
  const prior = new AbortController();
  prior.abort(new Error(apiKey));
  await assert.rejects(locateChallengeAction(image, {
    ...options(() => assert.fail('Não deveria chamar fetch')), signal: prior.signal
  }), { code: 'vision_cancelled', message: 'Consulta visual cancelada.' });
  const controller = new AbortController();
  let calls = 0;
  const pending = locateChallengeAction(image, {
    ...options((_, request) => {
      calls++;
      return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }));
    }),
    signal: controller.signal
  });
  const rejection = assert.rejects(pending, { code: 'vision_cancelled', message: 'Consulta visual cancelada.' });
  // A preparação da imagem acontece antes da chamada, então o fetch só começa
  // alguns ticks depois: sem esperar, o teste cancela antes de a requisição existir.
  const untilCalls = Date.now() + 2000;
  while (calls === 0 && Date.now() < untilCalls) await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error(apiKey));
  await rejection;
  assert.equal(calls, 1);
});

test('ação cancela fetch exatamente em 30s, sem retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let signal;
  const pending = locateChallengeAction(image, options((_, request) => {
    calls++;
    signal = request.signal;
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error(apiKey)), { once: true }));
  }));
  const rejection = assert.rejects(pending, {
    code: 'vision_timeout', message: 'Tempo limite de 30 segundos excedido na consulta visual.'
  });
  const untilSignal = Date.now() + 2000;
  while (!signal && Date.now() < untilSignal) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(29999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await rejection;
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
});

test('timeout cobre leitura do corpo e timer é removido após sucesso ou resposta inválida', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  for (const content of [JSON.stringify(drag), '{}']) {
    const pending = locateChallengeAction(image, options(async (_, request) => {
      signals.push(request.signal);
      return reply(content);
    }));
    if (content === '{}') await assert.rejects(pending, invalidResponse('vision_invalid_schema'));
    else await pending;
  }
  t.mock.timers.tick(30000);
  assert.ok(signals.every(signal => !signal.aborted));
  let calls = 0;
  const reading = Promise.withResolvers();
  const pending = locateChallengeAction(image, options(async (_, request) => {
    calls++;
    return {
      ok: true, status: 200,
      json: () => {
        reading.resolve();
        return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error(apiKey)), { once: true }));
      }
    };
  }));
  const rejection = assert.rejects(pending, {
    code: 'vision_timeout', message: 'Tempo limite de 30 segundos excedido na consulta visual.'
  });
  await reading.promise;
  t.mock.timers.tick(30000);
  await rejection;
  assert.equal(calls, 1);
});

test('amplia o recorte antes de enviar quando a imagem é decodificável', async () => {
  const small = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ffffff' } }).png().toBuffer();
  let sent;
  await locateChallengeAction(small, {
    ...options(async (url, request) => {
      const body = JSON.parse(request.body);
      sent = Buffer.from(body.messages[0].content[1].image_url.url.split(',')[1], 'base64');
      return reply(JSON.stringify(click));
    }),
    model: 'modelo-ficticio'
  });
  assert.equal((await sharp(small).metadata()).width, 4);
  assert.equal((await sharp(sent).metadata()).width, 8);
});
