import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, stat, rm, writeFile, unlink, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { createChallengeRecorder } from '../src/diagnostics.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1sAAAAASUVORK5CYII=', 'base64');
const safeError = code => error => {
  assert.equal(error.message, code);
  assert.equal(error.code, code);
  assert.equal(error.cause, undefined);
  return true;
};
async function fixture(t) {
  const parent = await mkdtemp(path.join(tmpdir(), 'tse-diagnostics-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const directory = path.join(parent, randomUUID());
  const recorder = await createChallengeRecorder(directory);
  return { parent, directory, recorder, records: async () => (await readFile(path.join(directory, 'index.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) };
}

test('diagnóstico grava somente campos validados, nomes gerados e hashes relativos dos recortes', async t => {
  const f = await fixture(t);
  const fields = { round: 1, attempt: 10, format: 'grade3x3', tiles: [2, 7], points: [{ x: 0, y: 1000 }], clicks: [{ x: 123.5, y: 456.75 }], boxes: [{ x: 1, y: 2, width: 90, height: 80 }], selected_states: [true, false, null, false, false, false, true, false, false] };
  await f.recorder.record('capture', fields, { challenge: png, tile1: png, tile9: png });
  await f.recorder.record('selection', fields);
  await f.recorder.record('pre_click', {}, { before: png });
  await f.recorder.record('post_click', {}, { after: png });
  await f.recorder.record('submitted', {}, { submitted: png });
  await f.recorder.record('capture_failed', { capture_code: 'capture_grid_replaced' });
  await f.recorder.record('error', { capture_code: 'capture_other' });
  const rows = await f.records();
  assert.deepEqual(rows[0].tiles, [2, 7]);
  assert.equal(rows[0].attempt, 10);
  assert.equal(rows.length, 7);
  for (const row of rows) {
    assert.equal(row.schema_version, 1);
    for (const image of Object.values(row.images)) {
      assert.match(image.file, /^\d{3}-(capture|pre_click|post_click|submitted)-r[0-4]-(challenge|tile[1-9]|before|after|submitted)\.png$/);
      assert.equal(path.basename(image.file), image.file);
      assert.equal(image.bytes, png.length);
      assert.equal(image.sha256, createHash('sha256').update(png).digest('hex'));
      assert.deepEqual(await readFile(path.join(f.directory, image.file)), png);
    }
  }
  assert.equal(JSON.stringify(rows).includes(f.directory), false);
});

test('diagnóstico recusa tokens, texto, URLs, headers, chaves extras e caminhos sem vazar os valores', async t => {
  const f = await fixture(t);
  for (const key of ['token', 'generated_pass_UUID', 'text', 'url', 'headers', 'cpf', 'nome', '../secret']) {
    await assert.rejects(f.recorder.record('provider', { [key]: 'segredo-eleitor-ficticio' }), safeError('diagnostic_write_failed'));
  }
  await assert.rejects(f.recorder.record('../segredo-eleitor-ficticio'), safeError('diagnostic_write_failed'));
  await assert.rejects(f.recorder.record('selection', { clicks: [{ x: 1, y: 2, text: 'segredo-eleitor-ficticio' }] }), safeError('diagnostic_write_failed'));
  await assert.rejects(f.recorder.record('capture', {}, { '../segredo-eleitor-ficticio': png }), safeError('diagnostic_write_failed'));
  assert.deepEqual(await readdir(f.directory), ['index.jsonl']);
  assert.equal(await readFile(path.join(f.directory, 'index.jsonl'), 'utf8'), '');
});

test('diagnóstico valida enums, geometrias, índices e estados estritamente', async t => {
  const f = await fixture(t);
  const invalid = [null, [], { round: 0 }, { round: 5 }, { round: 1.5 }, { attempt: 0 }, { attempt: 11 }, { format: 'texto' }, { capture_code: 'segredo' }, { provider_pass: 'true' }, { provider_token_present: 1 }, { tiles: [] }, { tiles: [1, 1] }, { tiles: [0] }, { tiles: [10] }, { points: [{ x: NaN, y: 1 }] }, { points: [{ x: 1001, y: 1 }] }, { points: [{ x: -1, y: 1 }] }, { clicks: [{ x: Infinity, y: 1 }] }, { clicks: [{ x: 100001, y: 1 }] }, { boxes: [{ x: 0, y: 0, width: 0, height: 1 }] }, { boxes: [{ x: 0, y: -1, width: 1, height: 1 }] }, { boxes: [{ x: 0, y: 0, width: 1, height: 100001 }] }, { selected_states: [true] }, { selected_states: Array(9).fill('false') }];
  for (const fields of invalid) await assert.rejects(f.recorder.record('selection', fields), safeError('diagnostic_write_failed'));
  for (const capture_code of ['capture_grid_count', 'capture_grid_hidden', 'capture_grid_handles', 'capture_tile_hidden', 'capture_tile_box', 'capture_tile_moved', 'capture_grid_changed', 'capture_grid_replaced', 'capture_screenshot_timeout', 'capture_frame_detached', 'capture_browser_closed', 'capture_other']) {
    await f.recorder.record('capture_failed', { capture_code });
  }
  assert.equal((await f.records()).length, 12);
});

test('diagnóstico aceita apenas Buffers PNG de até 10MiB nas chaves fixas', async t => {
  const f = await fixture(t);
  for (const image of [png.toString('base64'), new Uint8Array(png), Buffer.alloc(8), Buffer.alloc(10 * 1024 * 1024 + 1)]) {
    await assert.rejects(f.recorder.record('capture', {}, { challenge: image }), safeError('diagnostic_write_failed'));
  }
  for (const key of ['tile0', 'tile10', 'page', 'fullpage', 'screenshot']) await assert.rejects(f.recorder.record('capture', {}, { [key]: png }), safeError('diagnostic_write_failed'));
  assert.equal((await f.records()).length, 0);
});

test('diagnóstico serializa solver/provedor concorrentes e correlaciona o último round/format', async t => {
  const f = await fixture(t);
  const pending = [f.recorder.record('provider', { provider_pass: false })];
  for (let round = 1; round <= 4; round++) {
    const format = round % 2 ? 'grade3x3' : 'pontos_canvas';
    pending.push(f.recorder.record('capture', { round, format }, { challenge: png }));
    pending.push(f.recorder.record('provider', { provider_pass: true, provider_token_present: true }));
  }
  await Promise.all(pending);
  const rows = await f.records();
  assert.deepEqual(rows.map(row => row.seq), Array.from({ length: 9 }, (_, i) => i + 1));
  assert.equal(rows[0].round, undefined);
  for (let round = 1; round <= 4; round++) {
    assert.equal(rows[round * 2].round, round);
    assert.equal(rows[round * 2].format, round % 2 ? 'grade3x3' : 'pontos_canvas');
    assert.equal(rows[round * 2].provider_token_present, true);
  }
});

test('diagnóstico captura os dados e Buffers no momento da chamada, antes da fila de I/O', async t => {
  const f = await fixture(t);
  const image = Buffer.from(png);
  const fields = { round: 1, tiles: [2] };
  const promise = f.recorder.record('selection', fields, { challenge: image });
  fields.round = 4;
  fields.tiles[0] = 9;
  image.fill(0);
  await promise;
  const [row] = await f.records();
  assert.equal(row.round, 1);
  assert.deepEqual(row.tiles, [2]);
  assert.deepEqual(await readFile(path.join(f.directory, row.images.challenge.file)), png);
});

test('diagnóstico limita a sessão a 256 registros mesmo com chamadas concorrentes', async t => {
  const f = await fixture(t);
  const results = await Promise.allSettled(Array.from({ length: 257 }, () => f.recorder.record('provider', { provider_pass: false })));
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 256);
  const rejected = results.find(item => item.status === 'rejected');
  safeError('diagnostic_limit')(rejected.reason);
  assert.equal((await f.records()).length, 256);
});

test('diagnóstico limita a sessão a 80 imagens e não escreve a 81ª', async t => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 80 }, () => f.recorder.record('capture', {}, { challenge: png })));
  await assert.rejects(f.recorder.record('capture', {}, { challenge: png }), safeError('diagnostic_limit'));
  assert.equal((await readdir(f.directory)).filter(file => file.endsWith('.png')).length, 80);
});

test('diagnóstico limita todos os bytes da sessão, incluindo o índice, a 50MiB', async t => {
  const f = await fixture(t);
  const image = Buffer.alloc(10 * 1024 * 1024);
  png.copy(image);
  for (let i = 0; i < 4; i++) await f.recorder.record('capture', {}, { challenge: image });
  await assert.rejects(f.recorder.record('capture', {}, { challenge: image }), safeError('diagnostic_limit'));
  const sizes = await Promise.all((await readdir(f.directory)).map(async file => (await stat(path.join(f.directory, file))).size));
  assert.ok(sizes.reduce((sum, size) => sum + size, 0) <= 50 * 1024 * 1024);
  assert.equal((await f.records()).length, 4);
});

test('diagnóstico sanitiza falhas de I/O, remove imagens sem índice e não continua a sessão quebrada', async t => {
  const f = await fixture(t);
  await unlink(path.join(f.directory, 'index.jsonl'));
  await assert.rejects(f.recorder.record('capture', {}, { challenge: png }), safeError('diagnostic_write_failed'));
  assert.deepEqual(await readdir(f.directory), []);
  await assert.rejects(f.recorder.record('provider'), safeError('diagnostic_write_failed'));
});

test('diagnóstico não sobrescreve sessão existente nem aceita diretório dentro do código', async t => {
  const f = await fixture(t);
  await f.recorder.record('provider', { provider_pass: false });
  await assert.rejects(createChallengeRecorder(f.directory), safeError('diagnostic_write_failed'));
  assert.equal((await f.records()).length, 1);
  await assert.rejects(createChallengeRecorder(path.join(fileURLToPath(new URL('../', import.meta.url)), randomUUID())), safeError('diagnostic_write_failed'));
  const secretPath = path.join(f.parent, 'segredo-eleitor-ficticio');
  await writeFile(secretPath, 'not a directory');
  await assert.rejects(createChallengeRecorder(path.join(secretPath, randomUUID())), safeError('diagnostic_write_failed'));
});

test('diagnóstico aplica permissões POSIX privadas e recusa symlink de diretório', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  await f.recorder.record('capture', {}, { challenge: png });
  assert.equal((await stat(f.directory)).mode & 0o777, 0o700);
  for (const file of await readdir(f.directory)) assert.equal((await stat(path.join(f.directory, file))).mode & 0o777, 0o600);
  const link = path.join(f.parent, randomUUID());
  const target = path.join(f.parent, randomUUID());
  await mkdir(target);
  await symlink(target, link);
  await assert.rejects(createChallengeRecorder(link), safeError('diagnostic_write_failed'));
});
