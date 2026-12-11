import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { decode } from '@toon-format/toon';
import { readLogReport, formatLogReport } from '../src/log-report.js';

const base = { schema_version: 1, timestamp: '2026-11-24T22:00:00.000Z', event: 'emission.summary', session_id: '01234567-89ab-4cde-8fab-0123456789ab', seq: 2, duration_ms: 1000, outcome: 'success', engine: 'webkit' };

test('exporta resumos TOON uniformes, filtra eventos e remove campos privados novamente', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tse-report-'));
  try {
    const file = join(dir, 'events.jsonl');
    await writeFile(file, [
      'aviso sem JSON',
      JSON.stringify({ ...base, event: 'emission.started', seq: 1 }),
      JSON.stringify({ ...base, cpf: '00000000000', body: 'segredo-ficticio', arquivo: 'C:/privado.pdf', pdf_http: 200 }),
      JSON.stringify({ ...base, session_id: 'abcdef01-2345-4678-9abc-def012345678', outcome: 'error', auth_http: 401 }),
      JSON.stringify({ event: 'emission.summary', body: 'segredo-ficticio' })
    ].join('\n'));
    const report = await readLogReport(file);
    assert.equal(report.count, 2);
    assert.equal(report.omitted_lines, 2);
    assert.equal(report.records[0].auth_http, null);
    const toon = formatLogReport(report);
    assert.deepEqual(decode(toon), report);
    assert.equal(toon.includes('segredo-ficticio'), false);
    assert.equal(toon.includes('00000000000'), false);
    assert.equal(toon.includes('privado.pdf'), false);
    const session = await readLogReport(file, { sessionId: base.session_id, includeEvents: true });
    assert.equal(session.count, 2);
    assert.equal(session.scope, 'events');
    assert.deepEqual(JSON.parse(formatLogReport(session, 'json')), session);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rejeita arquivo ausente, filtro inválido e formato não suportado', async () => {
  await assert.rejects(readLogReport('arquivo-inexistente-privado.jsonl'));
  await assert.rejects(readLogReport('unused', { sessionId: 'token-privado' }), /Sessão/);
  assert.throws(() => formatLogReport({}, 'yaml'), /Formato/);
});

test('descarta linha excessiva sem perder o registro válido seguinte', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tse-long-line-'));
  try {
    const file = join(dir, 'events.jsonl');
    await writeFile(file, 'x'.repeat(200000) + '\n' + JSON.stringify(base));
    const report = await readLogReport(file);
    assert.equal(report.count, 1);
    assert.equal(report.omitted_lines, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('limita linhas por bytes UTF-8 e rejeita chaves especiais sem perder campos permitidos', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tse-utf8-line-'));
  try {
    const file = join(dir, 'events.jsonl');
    await writeFile(file, [
      JSON.stringify({ ...base, payload: '界'.repeat(6000) }),
      JSON.stringify({ ...base, constructor: 'segredo-ficticio', recovered_error_code: 'vision_invalid' })
    ].join('\n'));
    const report = await readLogReport(file);
    assert.equal(report.count, 1);
    assert.equal(report.omitted_lines, 1);
    assert.equal(report.records[0].recovered_error_code, 'vision_invalid');
    assert.equal(Object.hasOwn(report.records[0], 'constructor'), false);
    assert.equal(formatLogReport(report).includes('segredo-ficticio'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
