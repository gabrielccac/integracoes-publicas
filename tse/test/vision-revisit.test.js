import { test } from 'node:test';
import assert from 'node:assert/strict';
import { locateChallengeAction, locateChallengePoints, locateGridTiles } from '../src/vision.js';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=', 'base64');
const reasons = ['instruction_missing', 'instruction_unreadable', 'instruction_ambiguous', 'targets_uncertain', 'gesture_not_supported'];
const options = value => ({
  apiKey: 'chave-ficticia-revisit',
  fetchImpl: async () => Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] })
});
const invalidSchema = error => {
  assert.equal(error.code, 'vision_invalid');
  assert.equal(error.detailCode, 'vision_invalid_schema');
  return true;
};

test('unsupported preserva resposta antiga e aceita somente motivos opcionais padronizados', async () => {
  for (const value of [{ action: 'unsupported' }, ...reasons.map(unsupported_reason => ({ action: 'unsupported', unsupported_reason }))]) {
    assert.deepEqual(await locateChallengeAction(image, options(value)), value);
  }
});

test('motivo de abstenção rejeita texto livre, tipos inválidos, coordenadas e campos extras', async () => {
  const invalid = [
    ...['', 'unknown', 'TARGETS_UNCERTAIN', 'Não reconheci as formas', null, 1, true, [], {}]
      .map(unsupported_reason => ({ action: 'unsupported', unsupported_reason })),
    { action: 'unsupported', reason: 'targets_uncertain' },
    { action: 'unsupported', unsupported_reason: 'targets_uncertain', explanation: 'texto livre' },
    { action: 'unsupported', unsupported_reason: 'targets_uncertain', points: [{ x: 100, y: 200 }] },
    { action: 'unsupported', unsupported_reason: 'targets_uncertain', from: { x: 100, y: 200 } },
    { action: 'unsupported', unsupported_reason: 'targets_uncertain', to: { x: 500, y: 600 } },
    { action: 'click', points: [{ x: 100, y: 200 }], unsupported_reason: 'targets_uncertain' },
    { action: 'drag', from: { x: 100, y: 200 }, to: { x: 500, y: 600 }, unsupported_reason: 'gesture_not_supported' }
  ];
  for (const value of invalid) {
    await assert.rejects(locateChallengeAction(image, options(value)), invalidSchema);
  }
});

test('prompt distingue comparação entre candidatos e referência sem forçar seleção ou compensar coordenadas', async () => {
  let calls = 0;
  const value = { action: 'unsupported', unsupported_reason: 'targets_uncertain' };
  const result = await locateChallengeAction(image, {
    apiKey: 'chave-ficticia-revisit',
    model: 'modelo-alternativo-ignorado',
    fetchImpl: async (_, request) => {
      calls++;
      const body = JSON.parse(request.body);
      // O modelo pedido é respeitado agora; o padrão continua sendo o muse-spark.
      assert.equal(body.model, 'modelo-alternativo-ignorado');
      assert.equal(body.max_tokens, 2000);
      assert.deepEqual(body.reasoning, { effort: 'minimal' });
      assert.equal(body.messages.length, 1);
      assert.equal(body.messages[0].content.length, 2);
      const [instruction, picture] = body.messages[0].content;
      assert.equal(instruction.type, 'text');
      for (const term of ['N formas iguais', 'entre os próprios candidatos', 'N objetos distintos',
        'não pressupõe uma referência externa', 'apenas quando a instrução pedir',
        'interior central de cada silhueta', 'recorte inteiro, incluindo o cabeçalho',
        'normalizadas de 0 a 1000', 'Não remova o cabeçalho', 'nem aplique deslocamentos',
        'compensações ad-hoc', 'SEM coordenadas', 'campo opcional "unsupported_reason"',
        'sem esse campo continua válida', 'Não forneça justificativa em texto livre',
        'Abstenha-se quando não houver segurança', 'não force uma seleção', ...reasons]) {
        assert.ok(instruction.text.includes(term), term);
      }
      assert.equal(picture.type, 'image_url');
      assert.ok(picture.image_url.url.startsWith('data:image/png;base64,'));
      return Response.json({ choices: [{ message: { content: JSON.stringify(value) } }] });
    }
  });
  assert.deepEqual(result, value);
  assert.equal(calls, 1);
});

test('contratos de pontos e grade legados não recebem campos de abstenção', async () => {
  const points = { points: [{ x: 100, y: 200 }] };
  const tiles = { tiles: [1, 3] };
  assert.deepEqual(await locateChallengePoints(image, options(points)), points);
  assert.deepEqual(await locateGridTiles({ image, tiles: Array(9).fill(image) }, options(tiles)), tiles);
  await assert.rejects(locateChallengePoints(image, options({ ...points, unsupported_reason: 'targets_uncertain' })), invalidSchema);
  await assert.rejects(locateGridTiles({ image, tiles: Array(9).fill(image) }, options({ ...tiles, unsupported_reason: 'targets_uncertain' })), invalidSchema);
});
