import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const dir = await mkdtemp(join(tmpdir(), 'certificate-e2e-'));
const client = new Client({ name: 'certificate-e2e', version: '1' });
const transport = new StdioClientTransport({
  command: process.execPath, args: ['--import', './validation/fixtures/offline-browser.mjs', 'src/server.js'],
  env: { ...process.env, OPENROUTER_API_KEY: '', TSE_OUTPUT_DIR: dir, TSE_HEADLESS: '1', TSE_BROWSER_ENGINE: 'chromium', TSE_BROWSER_CHANNEL: 'chrome', TSE_BROWSER_LAUNCH: 'playwright', TSE_CAPTCHA_MODE: 'manual', TSE_CAPTURE: '0', TSE_EMISSION_MODE: 'browser', TSE_PREFLIGHT: '0', TSE_LOG_LEVEL: 'off' }
});
const call = async (name, args) => {
  try {
    return await client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
  } catch (error) {
    throw new Error(name + ': ' + error.message, { cause: error });
  }
};
const start = async fullName => {
  const reply = await call('start_certificate_request', { fullName, cpf: '00000000000', dateOfBirth: '1990-01-01', motherName: 'Synthetic', fatherName: 'Synthetic' });
  assert.ok(reply.structuredContent?.sessionId, 'Expected a session ID');
  return { sessionId: reply.structuredContent.sessionId };
};
const waitFor = async (session, expected) => {
  for (let i = 0; i < 100; i++) {
    const { structuredContent: value } = await call('get_certificate_request', session);
    if (value.status === expected) return value;
    assert.ok(!['failed','completed','cancelled'].includes(value.status), 'Unexpected terminal status: ' + value.status);
    await delay(100);
  }
  assert.fail('Timed out waiting for ' + expected);
};
try {
  await client.connect(transport);
  console.log('MCP connected');
  const pending = await start('Pending');
  await waitFor(pending, 'authenticating');
  console.log('Pending session started');
  assert.equal((await call('cancel_certificate_request', pending)).structuredContent.status, 'cancelled');
  console.log('PASS: start, query and cancel');
  const rejected = await waitFor(await start('Rejected'), 'failed');
  assert.ok(!rejected.document);
  assert.deepEqual(await readdir(dir), []);
  console.log('PASS: authentication rejection, no file written');
  const result = await waitFor(await start('Success'), 'completed');
  assert.equal(result.document.mimeType, 'application/pdf');
  const data = await readFile(result.document.path);
  assert.equal(result.document.bytes, data.length);
  assert.equal(data.toString(), '%PDF-1.7\nOFFLINE TEST\n%%EOF');
  console.log('PASS: successful response, saved PDF matches fixture');
} finally {
  await client.close();
  await rm(dir, { recursive: true, force: true });
}
