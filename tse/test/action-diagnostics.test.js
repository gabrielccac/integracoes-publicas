import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createChallengeRecorder } from '../src/diagnostics.js';
import { createEmissionLog, sanitizeLogRecord } from '../src/logging.js';

test('diagnóstico distingue coordenadas normalizadas do arrasto enviado ao viewport', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tse-actions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const recorder = await createChallengeRecorder(directory);
  const selection = { action: 'drag', from: { x: 100, y: 200 }, to: { x: 700, y: 800 } };
  const drag = { from: { x: 150, y: 280 }, to: { x: 450, y: 520 } };
  await recorder.record('selection', { round: 1, format: 'pontos_canvas', ...selection });
  await recorder.record('pre_drag', { round: 1, action: 'drag', drag });
  await recorder.record('post_drag', { round: 1, action: 'drag', drag });
  await recorder.record('capture_failed', { round: 1, capture_code: 'capture_geometry_changed' });
  const records = (await readFile(join(directory, 'index.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(records[0].from, selection.from);
  assert.deepEqual(records[0].to, selection.to);
  assert.deepEqual(records[1].drag, drag);
  assert.deepEqual(records[2].drag, drag);
  assert.deepEqual(records.map(record => record.stage), ['selection', 'pre_drag', 'post_drag', 'capture_failed']);
  assert.equal(records[3].capture_code, 'capture_geometry_changed');
  assert.ok(records.every(record => record.round === 1));
});

test('diagnóstico de arrasto recusa campos livres e coordenadas incompletas ou inválidas', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tse-actions-invalid-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const recorder = await createChallengeRecorder(directory);
  const drag = { from: { x: 100, y: 100 }, to: { x: 300, y: 300 } };
  const invalid = [
    ['selection', { action: 'drag', from: { x: 10, y: 20 } }],
    ['selection', { action: 'drag', from: { x: 0, y: 20 }, to: { x: 10, y: 40 } }],
    ['pre_drag', { action: 'drag' }],
    ['post_drag', { action: 'click', drag }],
    ['pre_drag', { action: 'drag', drag: { from: { x: -1, y: 10 }, to: { x: 300, y: 300 } } }],
    ['pre_drag', { action: 'drag', drag: { ...drag, text: 'private-fixture' } }],
    ['pre_drag', { action: 'drag', drag, token: 'private-fixture' }]
  ];
  for (const [stage, fields] of invalid) {
    await assert.rejects(recorder.record(stage, fields), error => {
      assert.equal(error.code, 'diagnostic_write_failed');
      assert.equal(error.message.includes('private-fixture'), false);
      return true;
    });
  }
  assert.deepEqual(await readdir(directory), ['index.jsonl']);
  assert.equal(await readFile(join(directory, 'index.jsonl'), 'utf8'), '');
});

test('JSONL registra tipo da ação e fallback sem coordenadas ou resposta crua', () => {
  const records = [];
  const log = createEmissionLog('01234567-89ab-4cde-8fab-0123456789ab', {}, {
    enabled: true, write: line => records.push(JSON.parse(line))
  });
  log.event('captcha.action', { action: 'drag', operation: 'drag', from: { x: 1, y: 2 }, body: 'private-fixture' });
  log.event('vision.completed', { error_code: 'vision_invalid', vision_error_detail: 'vision_invalid_schema' });
  log.event('captcha.manual', { error_code: 'captcha_action_unsupported' });
  log.finish('cancelled', { solver_status: 'manual' });
  assert.equal(records[0].action, 'drag');
  assert.equal(records[0].operation, 'drag');
  assert.equal(records[0].from, undefined);
  assert.equal(records[1].vision_error_detail, 'vision_invalid_schema');
  assert.equal(records.at(-1).solver_reason, 'captcha_action_unsupported');
  assert.equal(JSON.stringify(records).includes('private-fixture'), false);
  assert.equal(sanitizeLogRecord(records[0]).action, 'drag');
});
