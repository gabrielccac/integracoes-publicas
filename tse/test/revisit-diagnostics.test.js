import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unsupportedReasons } from '../src/action-reasons.js';
import { validateChallengeAction } from '../src/pointer.js';
import { createChallengeRecorder } from '../src/diagnostics.js';
import { createEmissionLog, sanitizeLogRecord } from '../src/logging.js';
import { solveBrowserChallenge } from '../src/challenge.js';

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9WQAAAAASUVORK5CYII=', 'base64');

test('motivo allowlisted de abstenção atravessa validação, recorder e log sem texto livre', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tse-revisit-reasons-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const recorder = await createChallengeRecorder(directory);
  const logs = [];
  const log = createEmissionLog('01234567-89ab-4cde-8fab-0123456789ab', {}, { enabled: true, write: line => logs.push(JSON.parse(line)) });
  assert.deepEqual(validateChallengeAction({ action: 'unsupported' }), { action: 'unsupported' });
  for (const unsupported_reason of unsupportedReasons) {
    const selection = validateChallengeAction({ action: 'unsupported', unsupported_reason });
    assert.equal(selection.unsupported_reason, unsupported_reason);
    await recorder.record('selection', { round: 1, ...selection });
    log.event('captcha.action', { ...selection, body: 'private-fixture', points: [{ x: 1, y: 2 }] });
    assert.equal(sanitizeLogRecord(logs.at(-1)).unsupported_reason, unsupported_reason);
    assert.equal(logs.at(-1).body, undefined);
    assert.equal(logs.at(-1).points, undefined);
  }
  const rows = (await readFile(join(directory, 'index.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row => row.unsupported_reason), unsupportedReasons);
  for (const unsupported_reason of ['private-fixture', '', null, {}, undefined]) {
    assert.throws(() => validateChallengeAction({ action: 'unsupported', unsupported_reason }), { code: 'captcha_action_invalid' });
  }
  await assert.rejects(recorder.record('selection', { action: 'click', unsupported_reason: 'targets_uncertain' }), { code: 'diagnostic_write_failed' });
  await assert.rejects(recorder.record('selection', { action: 'unsupported', unsupported_reason: 'private-fixture' }), { code: 'diagnostic_write_failed' });
  assert.equal(JSON.stringify(logs).includes('private-fixture'), false);
});

test('diagnóstico guarda caixa CSS original e dimensões PNG sem exportá-las ao log', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tse-revisit-geometry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const recorder = await createChallengeRecorder(directory);
  const capture_box = { x: 383.5, y: 102.5, width: 500, height: 470 };
  await recorder.record('capture', { round: 1, capture_box }, { challenge: image });
  const row = JSON.parse((await readFile(join(directory, 'index.jsonl'), 'utf8')).trim());
  assert.deepEqual(row.capture_box, capture_box);
  assert.equal(row.images.challenge.width, 1);
  assert.equal(row.images.challenge.height, 1);
  await assert.rejects(recorder.record('capture', { capture_box: { ...capture_box, width: 0 } }), { code: 'diagnostic_write_failed' });
  await assert.rejects(recorder.record('capture', { capture_box: { ...capture_box, text: 'private-fixture' } }), { code: 'diagnostic_write_failed' });
  const logs = [];
  const log = createEmissionLog('01234567-89ab-4cde-8fab-0123456789ab', {}, { enabled: true, write: line => logs.push(JSON.parse(line)) });
  log.event('captcha.detected', { capture_box });
  assert.equal(logs[0].capture_box, undefined);
});

test('rejeição explícita permanece causa terminal no resumo sanitizado', () => {
  const logs = [];
  const log = createEmissionLog('01234567-89ab-4cde-8fab-0123456789ab', {}, { enabled: true, write: line => logs.push(JSON.parse(line)) });
  log.event('captcha.manual', { error_code: 'provider_rejected' });
  log.finish('cancelled');
  assert.equal(logs.at(-1).solver_reason, 'provider_rejected');
  assert.equal(sanitizeLogRecord(logs.at(-1)).error_code, 'provider_rejected');
});

test('solver preserva abstenção explicada sem qualquer evento de mouse', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tse-revisit-solver-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const recorder = await createChallengeRecorder(directory);
  const logs = [];
  const canvas = { first() { return this; }, isVisible: async () => true, boundingBox: async () => ({ x: 10, y: 20, width: 500, height: 470 }), screenshot: async () => image };
  const frame = { url: () => 'https://newassets.hcaptcha.com/revisit#frame=challenge', frameElement: async () => ({ isVisible: async () => true }), locator: selector => selector === '.task-grid' ? { first: () => ({ isVisible: async () => false }) } : canvas };
  const page = { frames: () => [frame], isClosed: () => false, context: () => assert.fail('Não deve abrir CDP'), waitForTimeout: async () => {} };
  const result = await solveBrowserChallenge(page, { record: recorder.record, telemetry: { event: (event, fields) => logs.push({ event, ...fields }) }, locateAction: async () => ({ action: 'unsupported', unsupported_reason: 'targets_uncertain' }) });
  assert.equal(result.motivo, 'captcha_action_unsupported');
  const rows = (await readFile(join(directory, 'index.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(rows[0].capture_box.width, 500);
  assert.equal(rows.find(row => row.stage === 'selection').unsupported_reason, 'targets_uncertain');
  assert.equal(logs.find(row => row.event === 'captcha.action').unsupported_reason, 'targets_uncertain');
  assert.equal(rows.some(row => ['pre_click', 'post_click', 'pre_drag', 'post_drag'].includes(row.stage)), false);
});

test('log não associa motivos de abstenção a ações suportadas nem reaproveita motivo antigo', () => {
  for (const next of [{ action: 'click' }, { action: 'drag' }, { action: 'unsupported' }]) {
    const rows = [];
    const log = createEmissionLog('01234567-89ab-4cde-8fab-0123456789ab', {}, { enabled: true, write: line => rows.push(JSON.parse(line)) });
    log.event('captcha.action', { action: 'unsupported', unsupported_reason: 'targets_uncertain' });
    log.event('captcha.action', next);
    log.finish('cancelled');
    assert.equal(rows[0].unsupported_reason, 'targets_uncertain');
    assert.equal(rows[1].unsupported_reason, undefined);
    assert.equal(rows.at(-1).unsupported_reason, undefined);
    if (next.action !== 'unsupported') {
      const invalidAssociation = { ...rows[1], unsupported_reason: 'targets_uncertain' };
      assert.equal(sanitizeLogRecord(invalidAssociation).unsupported_reason, undefined);
      const direct = [];
      const directLog = createEmissionLog('01234567-89ab-4cde-8fab-0123456789ab', {}, { enabled: true, write: line => direct.push(JSON.parse(line)) });
      directLog.event('captcha.action', { ...next, unsupported_reason: 'targets_uncertain' });
      assert.equal(direct[0].unsupported_reason, undefined);
    }
  }
});
