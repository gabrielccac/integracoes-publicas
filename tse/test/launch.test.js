import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { launchSeleniumBaseBrowser } from '../src/launch.js';

function fixture(endpoint = 'http://127.0.0.1:9222') {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.on('finish', () => { child.emit('exit', 0); });
  let stopped = false;
  const context = {};
  return {
    child,
    context,
    stopped: () => stopped,
    spawnImpl: (python, args, options) => {
      assert.equal(python, 'python-ficticio');
      assert.equal(args[0], '-u');
      assert.equal(options.env.OPENROUTER_API_KEY, undefined);
      assert.equal(options.env.TSE_API_AUTHORIZATION, undefined);
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
      setImmediate(() => child.stdout.write(JSON.stringify({ endpoint }) + '\n'));
      return child;
    },
    connectImpl: async value => {
      assert.equal(value, endpoint);
      return {
        contexts: () => [context],
        newBrowserCDPSession: async () => ({ send: async method => { assert.equal(method, 'Browser.close'); stopped = true; } }),
        close: async () => {}
      };
    }
  };
}

test('abre SeleniumBase/CDP, reutiliza seu contexto e encerra apenas o processo próprio', async () => {
  const f = fixture();
  const browser = await launchSeleniumBaseBrowser({ python: 'python-ficticio', spawnImpl: f.spawnImpl, connectImpl: f.connectImpl });
  assert.equal(await browser.newContext(), f.context);
  await browser.close();
  assert.equal(f.stopped(), true);
  assert.equal(f.child.stdin.writableFinished, true);
});

test('recusa endpoint remoto e encerra o launcher sem tentar conectar', async () => {
  const f = fixture('http://remoto.test:9222');
  await assert.rejects(launchSeleniumBaseBrowser({ python: 'python-ficticio', spawnImpl: f.spawnImpl, connectImpl: () => assert.fail('Não deve conectar fora do loopback') }), /SeleniumBase/);
  assert.equal(f.child.stdin.writableFinished, true);
});

test('a causa da falha de launch chega na mensagem de erro', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.on('finish', () => { child.emit('exit', 1); });
  const spawnImpl = () => {
    setImmediate(() => {
      child.stdout.write(JSON.stringify({ endpoint: 'http://127.0.0.1:9222' }) + '\n');
      child.stderr.write('Traceback (most recent call last):\nException: display :99 indisponivel\n');
    });
    return child;
  };
  await assert.rejects(
    launchSeleniumBaseBrowser({ python: 'python-ficticio', spawnImpl, connectImpl: () => { throw new Error(); } }),
    error => error.message.includes('SeleniumBase') && error.message.includes('display :99 indisponivel')
  );
});

test('falha de conexão é sanitizada e encerra o launcher', async () => {
  const f = fixture();
  await assert.rejects(launchSeleniumBaseBrowser({ python: 'python-ficticio', spawnImpl: f.spawnImpl, connectImpl: () => { throw new Error('segredo-ficticio'); } }), error => !error.message.includes('segredo-ficticio'));
  assert.equal(f.child.stdin.writableFinished, true);
});
