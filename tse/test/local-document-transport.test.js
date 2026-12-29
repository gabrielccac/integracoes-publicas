import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { emitirCertidao } from '../src/tse.js';

test('outbound document transport reads a local PDF and never saves a rejected response', async () => {
  const bytes = Buffer.from('%PDF-1.7\nOFFLINE TRANSPORT\n%%EOF');
  const dir = await mkdtemp(join(tmpdir(), 'certificate-transport-'));
  const paths = [];
  let denied = false;
  const server = createServer((req, res) => {
    req.resume();
    paths.push(req.url);
    if (req.method !== 'POST') return res.writeHead(405).end();
    if (req.url === '/auth') return res.writeHead(denied ? 401 : 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(denied ? { error: 'unauthorized' } : { access_token: 'local-only' }));
    if (req.url === '/document') return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(bytes);
    res.writeHead(404).end();
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const options = { outputDir: dir, apiAuthorization: 'local-only', fetchImpl: (url, init) => {
      const path = new URL(url).pathname;
      return fetch(origin + (path.endsWith('/oauth/token') ? '/auth' : '/document'), init);
    }};
    const voter = { cpf: '00000000000', nome: 'Example', dataNascimento: '1990-01-01', nomeMae: 'Example Parent', nomePai: 'Example Parent', tokenCaptcha: 'synthetic' };
    const result = await emitirCertidao(voter, options);
    assert.deepEqual(await readFile(result.arquivo), bytes);
    assert.equal(result.bytes, bytes.length);
    const before = await readdir(dir);
    denied = true;
    await assert.rejects(emitirCertidao(voter, options), /401/);
    assert.deepEqual(await readdir(dir), before);
    assert.deepEqual(paths, ['/auth', '/document', '/auth']);
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
