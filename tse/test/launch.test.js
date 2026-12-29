import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { launchCdpBrowser } from '../src/launch.js';

function makeChild(pid = 4321) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stderr = new PassThrough();
  child.killed = null;
  child.kill = signal => { child.killed = signal; child.emit('exit', 0); };
  return child;
}

test('abre Chrome headful via CDP próprio, reutiliza o contexto e encerra processo e perfil', async () => {
  const child = makeChild();
  const context = {};
  const removed = [];
  let spawned = 0;
  const browser = await launchCdpBrowser({
    chromePath: '/fake/chrome',
    platform: 'win32',
    freePortImpl: async () => 9333,
    mkdtempImpl: async prefix => {
      assert.match(prefix, /tse-cdp-$/);
      return 'C:\\tmp\\tse-cdp-fake';
    },
    rmImpl: async (path, options) => { removed.push({ path, options }); },
    spawnImpl: (command, args, options) => {
      spawned++;
      assert.equal(command, '/fake/chrome');
      assert.equal(args[0], '--remote-debugging-port=9333');
      assert.equal(args[1], '--user-data-dir=C:\\tmp\\tse-cdp-fake');
      assert.ok(args.includes('--remote-allow-origins=*'));
      assert.ok(args.includes('--window-size=1920,1080'));
      assert.ok(args.includes('--lang=pt-BR'));
      assert.ok(args.includes('--enable-unsafe-swiftshader'));
      assert.ok(args.includes('--disable-backgrounding-occluded-windows'));
      assert.ok(args.includes('--disable-renderer-backgrounding'));
      assert.ok(args.includes('--disable-background-timer-throttling'));
      assert.ok(args.some(arg => arg.startsWith('--disable-features=IsolateOrigins,site-per-process')));
      assert.equal(args.at(-1), 'about:blank');
      assert.equal(options.env.OPENROUTER_API_KEY, undefined);
      assert.equal(options.env.TSE_API_AUTHORIZATION, undefined);
      assert.equal(options.windowsHide, false);
      return child;
    },
    fetchImpl: async url => {
      assert.equal(url, 'http://127.0.0.1:9333/json/version');
      return { ok: true };
    },
    connectImpl: async endpoint => {
      assert.equal(endpoint, 'http://127.0.0.1:9333');
      return {
        contexts: () => [context],
        newBrowserCDPSession: async () => ({ send: async method => { assert.equal(method, 'Browser.close'); child.emit('exit', 0); } }),
        close: async () => {}
      };
    }
  });
  assert.equal(spawned, 1);
  assert.equal(await browser.newContext(), context);
  await browser.close();
  await browser.close();
  assert.equal(removed.length, 1);
  assert.equal(removed[0].path, 'C:\\tmp\\tse-cdp-fake');
  assert.equal(removed[0].options.recursive, true);
  assert.equal(removed[0].options.force, true);
});

test('falha sem Chrome instalado sem tentar abrir processo', async () => {
  await assert.rejects(
    launchCdpBrowser({
      env: {},
      platform: 'linux',
      existsSyncImpl: () => false,
      spawnImpl: () => assert.fail('Não deve abrir processo sem Chrome')
    }),
    /Chrome não encontrado/
  );
});

test('Chrome que encerra cedo reporta a causa, limpa o perfil e não conecta', async () => {
  const child = makeChild();
  const removed = [];
  await assert.rejects(
    launchCdpBrowser({
      chromePath: '/fake/chrome',
      platform: 'linux',
      startupTimeoutMs: 200,
      pollMs: 1,
      mkdtempImpl: async () => '/tmp/tse-cdp-early',
      rmImpl: async path => { removed.push(path); },
      spawnImpl: () => {
        setTimeout(() => {
          child.stderr.write('Traceback irrelevante\nfatal: display :99 indisponivel\n');
          child.emit('exit', 1);
        }, 5);
        return child;
      },
      fetchImpl: async () => { throw new Error('not ready'); },
      connectImpl: () => assert.fail('Não deve conectar depois de o Chrome encerrar')
    }),
    error => error.message.includes('CDP launch failed') && error.message.includes('display :99 indisponivel')
  );
  assert.deepEqual(removed, ['/tmp/tse-cdp-early']);
});

test('tempo esgotado aguardando o CDP encerra o processo e limpa o perfil', async () => {
  const child = makeChild();
  const removed = [];
  await assert.rejects(
    launchCdpBrowser({
      chromePath: '/fake/chrome',
      platform: 'linux',
      startupTimeoutMs: 25,
      pollMs: 2,
      mkdtempImpl: async () => '/tmp/tse-cdp-timeout',
      rmImpl: async path => { removed.push(path); },
      spawnImpl: () => child,
      fetchImpl: async () => ({ ok: false }),
      connectImpl: () => assert.fail('Não deve conectar sem CDP')
    }),
    /CDP launch failed/
  );
  assert.equal(child.killed, 'SIGKILL');
  assert.deepEqual(removed, ['/tmp/tse-cdp-timeout']);
});

test('falha de conexão é sanitizada, encerra o Chrome e limpa o perfil', async () => {
  const child = makeChild();
  const removed = [];
  await assert.rejects(
    launchCdpBrowser({
      chromePath: '/fake/chrome',
      platform: 'linux',
      exitWaitMs: 10,
      mkdtempImpl: async () => '/tmp/tse-cdp-connect',
      rmImpl: async path => { removed.push(path); },
      spawnImpl: () => child,
      fetchImpl: async () => ({ ok: true }),
      connectImpl: () => { throw new Error('segredo-ficticio'); }
    }),
    error => !error.message.includes('segredo-ficticio') && error.message.includes('CDP launch failed')
  );
  assert.equal(child.killed, 'SIGKILL');
  assert.deepEqual(removed, ['/tmp/tse-cdp-connect']);
});

test('no Windows encerra a árvore do Chrome com taskkill quando o processo não sai sozinho', async () => {
  const child = makeChild(9876);
  const removed = [];
  const kills = [];
  const browser = await launchCdpBrowser({
    chromePath: 'C:\\fake\\chrome.exe',
    platform: 'win32',
    exitWaitMs: 20,
    mkdtempImpl: async () => 'C:\\tmp\\tse-cdp-win',
    rmImpl: async path => { removed.push(path); },
    spawnImpl: (command, args) => {
      if (command === 'taskkill') {
        kills.push(args);
        const killer = new EventEmitter();
        setImmediate(() => {
          child.emit('exit', 0);
          killer.emit('exit', 0);
        });
        return killer;
      }
      return child;
    },
    fetchImpl: async () => ({ ok: true }),
    connectImpl: async () => ({
      contexts: () => [{}],
      newBrowserCDPSession: async () => ({ send: async () => {} }),
      close: async () => {}
    })
  });
  await browser.close();
  assert.deepEqual(kills, [['/PID', '9876', '/T', '/F']]);
  assert.deepEqual(removed, ['C:\\tmp\\tse-cdp-win']);
});
