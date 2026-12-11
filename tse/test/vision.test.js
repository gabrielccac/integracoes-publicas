import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locateChallengePoints, locateGridTiles } from '../src/vision.js';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=', 'base64');
const apiKey = 'chave-ficticia-vision';
const points = { points: [{ x: 123.5, y: 456 }] };
const reply = content => Response.json({ choices: [{ message: { content } }] });
const options = fetchImpl => ({ apiKey, fetchImpl });

test('envia uma única imagem PNG e instrução, com modelo padrão e Bearer só no header', async () => {
  const previous = process.env.TSE_VISION_MODEL;
  delete process.env.TSE_VISION_MODEL;
  let calls = 0;
  try {
    const result = await locateChallengePoints(image, options(async (url, request) => {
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
      assert.equal(body.model, 'meta/muse-spark-1.3-contributor');
      assert.equal(body.max_tokens, 2000);
      assert.deepEqual(body.reasoning, { effort: 'minimal' });
      assert.equal(body.response_format, undefined);
      assert.equal(body.messages.length, 1);
      assert.equal(body.messages[0].role, 'user');
      const [instruction, picture] = body.messages[0].content;
      assert.equal(body.messages[0].content.length, 2);
      assert.equal(instruction.type, 'text');
      for (const term of ['instrução', 'guia lateral', 'quantidade', 'centros', 'imagem inteira', 'cabeçalho', 'botões', '1000']) {
        assert.ok(instruction.text.includes(term));
      }
      // O recorte vai ampliado; o contrato é enviar um PNG em data URL.
      assert.equal(picture.type, 'image_url');
      assert.ok(picture.image_url.url.startsWith('data:image/png;base64,'));
      return reply(JSON.stringify(points));
    }));
    assert.deepEqual(result, points);
    assert.equal(calls, 1);
  } finally {
    if (previous === undefined) delete process.env.TSE_VISION_MODEL;
    else process.env.TSE_VISION_MODEL = previous;
  }
});

test('aceita modelo explícito, modelo do ambiente e chave fictícia do ambiente', async () => {
  const previousModel = process.env.TSE_VISION_MODEL;
  const previousKey = process.env.OPENROUTER_API_KEY;
  process.env.TSE_VISION_MODEL = 'modelo-ficticio-ambiente';
  process.env.OPENROUTER_API_KEY = apiKey;
  try {
    for (const model of [undefined, 'modelo-ficticio-explicito']) {
      await locateChallengePoints(image, {
        model,
        fetchImpl: async (_, request) => {
          assert.equal(JSON.parse(request.body).model, model || 'modelo-ficticio-ambiente');
          assert.equal(request.headers.Authorization, `Bearer ${apiKey}`);
          return reply(JSON.stringify(points));
        }
      });
    }
  } finally {
    if (previousModel === undefined) delete process.env.TSE_VISION_MODEL;
    else process.env.TSE_VISION_MODEL = previousModel;
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
  }
});

test('rejeita chave ausente e PNG inválido ou maior que 10 MiB antes da rede', async () => {
  const fetchImpl = () => assert.fail('Não deveria acessar a rede');
  for (const key of ['', '   ', null]) {
    await assert.rejects(locateChallengePoints(image, { apiKey: key, fetchImpl }), {
      message: 'Configure OPENROUTER_API_KEY no ambiente do servidor.'
    });
  }
  for (const invalid of [null, 'PNG', new Uint8Array(image), Buffer.alloc(0), Buffer.from('not a PNG'), Buffer.alloc(10 * 1024 * 1024 + 1)]) {
    await assert.rejects(locateChallengePoints(invalid, options(fetchImpl)), /PNG de até 10 MiB/);
  }
  const maximum = Buffer.alloc(10 * 1024 * 1024);
  image.copy(maximum, 0, 0, 8);
  assert.deepEqual(await locateChallengePoints(maximum, options(async () => reply(JSON.stringify(points)))), points);
});

test('tolera bloco json e os limites válidos de quantidade e coordenadas', async () => {
  for (const value of [points, { points: Array.from({ length: 12 }, () => ({ x: 0.001, y: 999.999 })) }]) {
    const result = await locateChallengePoints(image, options(async () => reply(` \n\`\`\`json\n${JSON.stringify(value)}\n\`\`\` \n`)));
    assert.deepEqual(result, value);
  }
});

test('tolera cerca e prosa ao redor do JSON e rejeita o resto sem vazar resposta', async () => {
  const sensitive = 'resposta-remota-ficticia-sensivel';
  // O modelo de visão embrulha a resposta com frequência. A validação forte é o
  // schema; recusar o embrulho transformava resposta correta em falha do cliente
  // em metade das chamadas com modelos alternativos.
  const tolerated = [
    `Texto ${JSON.stringify(points)}`,
    `${JSON.stringify(points)} texto`,
    `${JSON.stringify(points)} {}`,
    '```json\n' + JSON.stringify(points) + '\n```\ntexto'
  ];
  for (const content of tolerated) {
    assert.deepEqual(await locateChallengePoints(image, options(async () => reply(content))), points);
  }
  const invalid = [
    sensitive, '{', '{}', 'null', '[]', JSON.stringify({ ...points, extra: sensitive }),
    JSON.stringify({ points: [{ x: 1, y: 1, extra: sensitive }] }),
    JSON.stringify({ points: [] }), JSON.stringify({ points: Array(13).fill({ x: 1, y: 1 }) }),
    ...[0, 1000, -1, 1001, '5', null].flatMap(value => [
      JSON.stringify({ points: [{ x: value, y: 1 }] }), JSON.stringify({ points: [{ x: 1, y: value }] })
    ]),
    '{"points":[{"x":1e400,"y":1}]}', '{"points":[{"x":1,"y":-1e400}]}',
    '{"points":[{"x":NaN,"y":1}]}', '{"points":[{"x":1}]}', '{"points":[null]}'
  ];
  for (const content of invalid) {
    await assert.rejects(locateChallengePoints(image, options(async () => reply(content))), {
      message: 'Resposta inválida do serviço visual.'
    });
  }
  for (const envelope of [{}, { choices: [] }, { choices: [{ message: { content: points } }] }]) {
    await assert.rejects(locateChallengePoints(image, options(async () => Response.json(envelope))), /Resposta inválida/);
  }
  await assert.rejects(locateChallengePoints(image, options(async () => new Response(sensitive))), {
    message: 'Resposta inválida do serviço visual.'
  });
});

test('sanitiza HTTP 401 e falhas de rede, sem repetir requisição nem ler erro remoto', async () => {
  const sensitive = `${apiKey} token-ficticio ${image.toString('base64')}`;
  for (const failure of ['http', 'network']) {
    let calls = 0;
    await assert.rejects(locateChallengePoints(image, options(async () => {
      calls++;
      if (failure === 'network') throw new Error(sensitive);
      return { ok: false, status: 401, json: () => assert.fail('Não deveria ler erro remoto') };
    })), error => {
      assert.equal(error.message, failure === 'http'
        ? 'O serviço visual recusou a solicitação.' : 'Falha de conexão com o serviço visual.');
      assert.equal(error.cause, undefined);
      assert.equal(error.stack.includes(sensitive), false);
      return true;
    });
    assert.equal(calls, 1);
  }
});

test('timeout de 30 segundos cancela o fetch com erro sanitizado e sem retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  let calls = 0;
  let requestSignal;
  const pending = locateChallengePoints(image, options((_, request) => {
    calls++;
    requestSignal = request.signal;
    return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error(apiKey)), { once: true }));
  }));
  const rejection = assert.rejects(pending, { message: 'Tempo limite de 30 segundos excedido na consulta visual.' });
  // A preparação da imagem precedes a requisição: espera o fetch existir antes
  // de avançar o relógio falso, senão o teste mexe num sinal inexistente.
  const untilRequest = Date.now() + 2000;
  while (!requestSignal && Date.now() < untilRequest) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(29999);
  assert.equal(requestSignal.aborted, false);
  t.mock.timers.tick(1);
  await rejection;
  assert.equal(requestSignal.aborted, true);
  assert.equal(calls, 1);
});

test('abort externo prévio ou durante a requisição não expõe o motivo', async () => {
  const prior = new AbortController();
  prior.abort(new Error(apiKey));
  await assert.rejects(locateChallengePoints(image, {
    ...options(() => assert.fail('Não deveria chamar a rede')), signal: prior.signal
  }), { message: 'Consulta visual cancelada.' });
  const controller = new AbortController();
  const pending = locateChallengePoints(image, {
    ...options((_, request) => new Promise((_, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    })),
    signal: controller.signal
  });
  const rejection = assert.rejects(pending, { message: 'Consulta visual cancelada.' });
  controller.abort(new Error(apiKey));
  await rejection;
});

test('timeout também cobre leitura do corpo e libera timer após sucesso', async t => {
  t.after(() => t.mock.timers.reset());
  let requestSignal;
  await locateChallengePoints(image, options(async (_, request) => {
    requestSignal = request.signal;
    return reply(JSON.stringify(points));
  }));
  // O relógio falso entra depois da primeira chamada real, porque a preparação
  // da imagem depende de trabalho fora do timers falsos.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.timers.tick(30000);
  assert.equal(requestSignal.aborted, false);
  let secondSignal;
  const pending = locateChallengePoints(image, options(async (_, request) => {
    secondSignal = request.signal;
    return {
      ok: true,
      json: () => new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error(apiKey)), { once: true }))
    };
  }));
  const rejection = assert.rejects(pending, /Tempo limite de 30 segundos/);
  const untilSecond = Date.now() + 2000;
  while (!secondSignal && Date.now() < untilSecond) await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30000);
  await rejection;
});

test('grade envia captura completa seguida dos nove candidatos na ordem row-major', async () => {
  const tiles = Array.from({ length: 9 }, (_, index) => Buffer.concat([image, Buffer.from(`candidato-ficticio-${index + 1}`)]));
  let calls = 0;
  const result = await locateGridTiles({ image, tiles }, {
    ...options(async (url, request) => {
      calls++;
      assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.equal(request.headers.Authorization, `Bearer ${apiKey}`);
      assert.equal(request.headers['Content-Type'], 'application/json');
      assert.ok(request.signal instanceof AbortSignal);
      assert.equal(request.body.includes(apiKey), false);
      const body = JSON.parse(request.body);
      assert.equal(body.model, 'modelo-ficticio-grade');
      assert.equal(body.max_tokens, 2000);
      assert.deepEqual(body.reasoning, { effort: 'minimal' });
      assert.equal(body.response_format, undefined);
      assert.equal(body.messages.length, 1);
      assert.equal(body.messages[0].role, 'user');
      const [instruction, ...pictures] = body.messages[0].content;
      assert.equal(instruction.type, 'text');
      for (const term of ['primeira imagem', 'captura completa', 'instrução', 'referência', 'row-major', 'SOMENTE JSON', '"tiles"', 'Não retorne coordenadas']) {
        assert.ok(instruction.text.includes(term));
      }
      assert.deepEqual(pictures, [image, ...tiles].map(png => ({
        type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` }
      })));
      return reply('{"tiles":[1,5,9]}');
    }),
    model: 'modelo-ficticio-grade'
  });
  assert.deepEqual(result, { tiles: [1, 5, 9] });
  assert.equal(calls, 1);
});

test('grade aceita um a nove índices distintos e bloco json', async () => {
  for (const tiles of [[9], [9, 8, 7, 6, 5, 4, 3, 2, 1]]) {
    assert.deepEqual(await locateGridTiles({ image, tiles: Array(9).fill(image) }, options(async () =>
      reply(`\`\`\`json\n${JSON.stringify({ tiles })}\n\`\`\``))), { tiles });
  }
});

test('grade rejeita índices fora da faixa, repetidos, tipos errados e contratos extras', async () => {
  const invalid = [
    { tiles: [] }, { tiles: [0] }, { tiles: [10] }, { tiles: [-1] }, { tiles: [1.5] },
    { tiles: ['1'] }, { tiles: [null] }, { tiles: [true] }, { tiles: [1, 1] },
    { tiles: [1, 2, 3, 4, 5, 6, 7, 8, 9, 1] }, { tiles: [{ x: 1, y: 2 }] },
    { tiles: [1], extra: apiKey }, { tiles: [1], points: [] }, points, {}, null, [1, 2]
  ];
  for (const value of invalid) {
    await assert.rejects(locateGridTiles({ image, tiles: Array(9).fill(image) }, options(async () => reply(JSON.stringify(value)))), {
      message: 'Resposta inválida do serviço visual.'
    });
  }
  assert.deepEqual(await locateGridTiles({ image, tiles: Array(9).fill(image) }, options(async () => reply('Texto {"tiles":[1]}'))), { tiles: [1] });
  for (const content of ['{"tiles":[NaN]}', '{"tiles":[1e400]}', '{']) {
    await assert.rejects(locateGridTiles({ image, tiles: Array(9).fill(image) }, options(async () => reply(content))), {
      message: 'Resposta inválida do serviço visual.'
    });
  }
});

test('grade valida nove Buffers PNG e captura antes da rede', async () => {
  const fetchImpl = () => assert.fail('Não deveria chamar a rede');
  for (const tiles of [undefined, null, {}, [], Array(8).fill(image), Array(10).fill(image)]) {
    await assert.rejects(locateGridTiles({ image, tiles }, options(fetchImpl)), /exatamente nove/);
  }
  for (const invalid of [null, new Uint8Array(image), Buffer.from('PNG inválido'), Buffer.alloc(10 * 1024 * 1024 + 1)]) {
    const tiles = Array(9).fill(image);
    tiles[4] = invalid;
    await assert.rejects(locateGridTiles({ image, tiles }, options(fetchImpl)), /PNG de até 10 MiB/);
    await assert.rejects(locateGridTiles({ image: invalid, tiles: Array(9).fill(image) }, options(fetchImpl)), /PNG de até 10 MiB/);
  }
  await assert.rejects(locateGridTiles({ image, tiles: Array(9) }, options(fetchImpl)), /PNG de até 10 MiB/);
  await assert.rejects(locateGridTiles({ image, tiles: Array(9).fill(image) }, { apiKey: '', fetchImpl }), /OPENROUTER_API_KEY/);
});

test('grade preserva erros HTTP, rede, cancelamento e timeout sanitizados', async t => {
  const input = { image, tiles: Array(9).fill(image) };
  for (const [fetchImpl, message] of [
    [async () => new Response(apiKey, { status: 401 }), 'O serviço visual recusou a solicitação.'],
    [async () => { throw new Error(apiKey); }, 'Falha de conexão com o serviço visual.']
  ]) {
    await assert.rejects(locateGridTiles(input, options(fetchImpl)), { message });
  }
  const controller = new AbortController();
  controller.abort(new Error(apiKey));
  await assert.rejects(locateGridTiles(input, {
    ...options(() => assert.fail('Não deveria chamar a rede')), signal: controller.signal
  }), { message: 'Consulta visual cancelada.' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = locateGridTiles(input, options((_, request) => new Promise((_, reject) => {
    request.signal.addEventListener('abort', () => reject(new Error(apiKey)), { once: true });
  })));
  const rejection = assert.rejects(pending, { message: 'Tempo limite de 30 segundos excedido na consulta visual.' });
  t.mock.timers.tick(30000);
  await rejection;
});

