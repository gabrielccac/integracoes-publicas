import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEmissionLog } from '../src/logging.js';

const id = '01234567-89ab-4cde-8fab-0123456789ab';

test('JSONL contém contexto correlacionável e exatamente um resumo terminal', () => {
  const lines = [];
  const observed = [];
  const log = createEmissionLog(id, { engine: 'webkit', launch_mode: 'playwright', emission_mode: 'http', headless: true }, { write: line => lines.push(line), observe: event => observed.push(event), enabled: true });
  log.event('emission.started');
  log.event('auth.completed', { auth_http: 200 });
  log.finish('success', { pdf_http: 200, bytes: 1234 });
  log.finish('error');
  log.event('emission.failed', { error_code: 'auth_rejected' });
  const records = lines.map(line => JSON.parse(line));
  assert.deepEqual(records.map(record => record.seq), [1, 2, 3]);
  assert.equal(records.filter(record => record.event === 'emission.summary').length, 1);
  assert.equal(records[2].auth_http, 200);
  assert.equal(records[2].pdf_http, 200);
  assert.equal(records[2].engine, 'webkit');
  assert.equal(records[2].outcome, 'success');
  assert.equal(records[2].session_id, id);
  assert.equal(typeof records[2].duration_ms, 'number');
  assert.equal(Object.isFrozen(observed[0]), true);
  assert.ok(lines.every(line => line.endsWith('\n') && line.split('\n').length === 2));
});

test('allowlist rejeita PII, segredos, corpos, caminhos e valores inválidos em campos conhecidos', () => {
  const lines = [];
  const secret = 'credencial-privada-ficticia';
  const log = createEmissionLog(id, { engine: secret, cpf: '00000000000' }, { write: line => lines.push(line), enabled: true });
  log.event(secret, { auth_http: 200 });
  log.event('emission.failed', { nome: 'PESSOA FICTICIA', cpf: '00000000000', token: secret, Authorization: secret, body: { secret }, arquivo: 'C:/privado/documento.pdf', error_code: secret, auth_http: secret, bytes: Infinity, stage_duration_ms: -1, token_present: secret, outcome: secret, timestamp: secret, session_id: secret });
  log.finish('error');
  const output = lines.join('');
  assert.equal(output.includes(secret), false);
  assert.equal(output.includes('PESSOA'), false);
  assert.equal(output.includes('00000000000'), false);
  assert.equal(output.includes('documento.pdf'), false);
  assert.equal(lines.length, 2);
  assert.throws(() => createEmissionLog(secret), /inválido/);
});

test('falha do destino de logs ou observer não interrompe a emissão; off não emite nada', () => {
  const log = createEmissionLog(id, {}, { enabled: true, write: () => { throw new Error('falhou'); }, observe: () => { throw new Error('falhou'); } });
  assert.doesNotThrow(() => { log.event('emission.started'); log.finish('error'); });
  const off = createEmissionLog(id, {}, { enabled: false, write: () => assert.fail('Log desabilitado'), observe: () => assert.fail('Observer desabilitado') });
  off.event('emission.started');
  off.finish('success');
});

test('resumo de sucesso distingue erro recuperado de falha terminal', () => {
  const records = [];
  const log = createEmissionLog(id, {}, { enabled: true, write: line => records.push(JSON.parse(line)) });
  log.event('captcha.manual', { outcome: 'error', error_code: 'solver_indisponivel', operation: 'capture', browser_error: 'detached' });
  log.finish('success', { auth_http: 200, pdf_http: 200 });
  const summary = records.at(-1);
  assert.equal(summary.outcome, 'success');
  assert.equal(summary.severity, 'INFO');
  assert.equal(summary.error_code, undefined);
  assert.equal(summary.browser_error, undefined);
  assert.equal(summary.operation, undefined);
  assert.equal(summary.recovered_error_code, 'solver_indisponivel');
});

test('resumo preserva a causa do solver mesmo quando termina por prazo de login', () => {
  const records = [];
  const log = createEmissionLog(id, {}, { enabled: true, write: line => records.push(JSON.parse(line)) });
  log.event('captcha.capture_retry', { capture_code: 'capture_grid_changed', attempt: 1 });
  log.event('captcha.manual', { error_code: 'capture_unstable', capture_code: 'capture_grid_replaced' });
  log.event('emission.failed', { error_code: 'auth_wait_timeout', phase: 'auth', outcome: 'error' });
  log.finish('error');
  assert.equal(records.at(-1).error_code, 'auth_wait_timeout');
  assert.equal(records.at(-1).solver_reason, 'capture_unstable');
  assert.equal(records.at(-1).capture_code, 'capture_grid_replaced');
});
