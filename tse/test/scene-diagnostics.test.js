import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChallengeRecorder } from '../src/diagnostics.js';
import { createEmissionLog, sanitizeLogRecord } from '../src/logging.js';
import { locateSceneAction } from '../src/scene-vision.js';
import sharp from 'sharp';

const image = await sharp({ create: { width: 100, height: 80, channels: 3, background: 'white' } }).png().toBuffer();
const objects = [
  { role: 'candidate', box: { left: 100, top: 100, right: 300, bottom: 300 } },
  { role: 'candidate', box: { left: 600, top: 500, right: 800, bottom: 700 } }
];
const failure = error => error.code === 'diagnostic_write_failed';
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'tse-scene-diagnostics-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, recorder: await createChallengeRecorder(directory) };
}

test('duas fases reais de parsing gravam IDs, caixas e crops privados antes de centros e contagens', async t => {
  const { directory, recorder } = await fixture(t);
  const responses = [{ mode: 'click', objects }, { action: 'click', targets: [{ id: 2, count: 3 }, { id: 1, count: 1 }] }];
  let calls = 0;
  let reserved = 1;
  const action = await locateSceneAction(image, {
    apiKey: 'fixture',
    fetchImpl: async () => Response.json({ choices: [{ message: { content: JSON.stringify(responses[calls++]) } }] }),
    reserveCall: () => { reserved++; },
    onScene: (scene, crops) => recorder.record('localization', { round: 1, scene_mode: scene.mode, objects: scene.objects }, Object.fromEntries(crops.map((crop, i) => [`object${i + 1}`, crop]))),
    onDecision: decision => recorder.record('id_selection', { round: 1, ...decision })
  });
  await recorder.record('selection', { round: 1, ...action });
  await recorder.record('post_click', { round: 1, clicks: Array.from({ length: 24 }, () => ({ x: 100, y: 200 })) });
  const rows = (await readFile(join(directory, 'index.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls, 2);
  assert.equal(reserved, 2);
  assert.deepEqual(rows.map(row => row.stage), ['localization', 'id_selection', 'selection', 'post_click']);
  assert.deepEqual(rows[0].objects.map(object => object.id), [1, 2]);
  assert.deepEqual(Object.keys(rows[0].images), ['object1', 'object2']);
  assert.deepEqual(rows[1].targets, responses[1].targets);
  assert.deepEqual(rows[2].points, [{ x: 700, y: 600 }, { x: 200, y: 200 }]);
  assert.deepEqual(rows[2].counts, [3, 1]);
  assert.equal(rows[3].clicks.length, 24);
});

test('recorder rejeita metadados de cena fora da etapa, IDs livres e contagens inválidas', async t => {
  const { recorder } = await fixture(t);
  const scene = objects.map((object, i) => ({ id: i + 1, ...object }));
  const invalid = [
    ['capture', { objects: scene }],
    ['selection', { targets: [{ id: 1, count: 1 }] }],
    ['localization', { scene_mode: 'click', objects: scene }, { object1: image }],
    ['localization', { scene_mode: 'click', objects: [{ ...scene[0], id: 2 }] }, { object1: image }],
    ['localization', { scene_mode: 'click', objects: [{ ...scene[0], role: 'source' }] }, { object1: image }],
    ['localization', { scene_mode: 'click', objects: [{ ...scene[0], box: { left: 100, top: 100, right: 50, bottom: 200 } }] }, { object1: image }],
    ['id_selection', { action: 'click', targets: [{ id: 1, count: 4 }] }],
    ['id_selection', { action: 'click', targets: [{ id: 1, count: 1 }, { id: 1, count: 2 }] }],
    ['id_selection', { action: 'drag', from_id: 1, to_id: 1 }],
    ['id_selection', { action: 'unsupported', targets: [{ id: 1, count: 1 }] }],
    ['selection', { action: 'click', points: [{ x: 200, y: 200 }], counts: [1, 2] }],
    ['post_click', { clicks: Array.from({ length: 25 }, () => ({ x: 100, y: 200 })) }],
    ['capture', {}, { object1: image }]
  ];
  for (const args of invalid) await assert.rejects(recorder.record(...args), failure);
});

test('logs mantêm somente a etapa visual e a contagem global, nunca objetos ou IDs', () => {
  const rows = [];
  const log = createEmissionLog('a0000000-0000-4000-8000-000000000000', {}, { write: line => rows.push(JSON.parse(line)), enabled: true });
  log.event('vision.response', { vision_stage: 'localize', vision_http: 200, objects, targets: [{ id: 1, count: 3 }], secret: 'fixture-never-log' });
  log.event('vision.response', { vision_stage: 'select', vision_http: 200, model_calls: 2 });
  log.event('vision.response', { vision_stage: 'arbitrary-text' });
  assert.equal(rows[0].vision_stage, 'localize');
  assert.equal(rows[1].vision_stage, 'select');
  assert.equal(rows[1].model_calls, 2);
  assert.equal(rows[2].vision_stage, undefined);
  for (const row of rows) {
    assert.equal(row.objects, undefined);
    assert.equal(row.targets, undefined);
    assert.equal(row.secret, undefined);
    assert.equal(JSON.stringify(sanitizeLogRecord(row)).includes('fixture-never-log'), false);
  }
});
