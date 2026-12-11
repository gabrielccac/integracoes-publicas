import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { solveBrowserChallenge } from '../src/challenge.js';

const engines = (process.env.TSE_TEST_ENGINES || 'chromium').split(',').map(value => value.trim()).filter(Boolean);
const fixtureUrl = 'https://newassets.hcaptcha.com/local-actions-fixture#frame=challenge';
const evidenceDirectory = join(homedir(), '.capy', 'work', 'tse-actions-validation');
const clicks = { action: 'click', points: [{ x: 250, y: 400 }, { x: 680, y: 750 }] };
const drag = { action: 'drag', from: { x: 200, y: 300 }, to: { x: 800, y: 700 } };

function fixtureHtml(mode) {
  return `<!doctype html><html><head><style>
body{margin:0;min-height:1400px;background:#fff}
.challenge-container{position:absolute;left:43px;top:171px;width:400px;height:300px}
canvas{display:block;width:400px;height:300px;touch-action:none}
.button-submit{position:absolute;left:43px;top:510px;padding:8px;background:#ddd}
</style></head><body><div class="challenge-container"><canvas width="400" height="300"></canvas></div>
<div class="button-submit" role="button" aria-label="Pular">Verificar fixture local</div><script>
const mode=${JSON.stringify(mode)};
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
const submit=document.querySelector('.button-submit');
const expected=mode==='click'?[{x:100,y:120},{x:272,y:225}]:[{x:80,y:90},{x:320,y:210}];
const state=window.fixtureState={events:[],selected:[],held:false,origin:false,moved:false,arrived:false,completed:false,submissions:[],violations:[]};
ctx.fillStyle='#eee';ctx.fillRect(0,0,400,300);
for(const p of expected){ctx.fillStyle='#234';ctx.fillRect(p.x-7,p.y-7,14,14)}
function local(e){const r=canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top}}
function near(p,q){return Math.hypot(p.x-q.x,p.y-q.y)<=2}
function log(e){const p=local(e);const item={type:e.type,...p,buttons:e.buttons,button:e.button,trusted:e.isTrusted};state.events.push(item);return p}
function complete(){state.completed=true;submit.setAttribute('aria-label','Verificar');ctx.fillStyle='#238636';ctx.fillRect(0,0,12,12)}
canvas.addEventListener('mousedown',e=>{const p=log(e);state.held=e.isTrusted&&e.button===0&&e.buttons===1;state.origin=state.held&&near(p,expected[mode==='click'?state.selected.length:0]||{x:-99,y:-99});state.moved=false;state.arrived=false});
canvas.addEventListener('mousemove',e=>{const p=log(e);if(mode==='drag'&&state.held&&state.origin&&e.isTrusted&&e.buttons===1){state.moved=true;if(near(p,expected[1]))state.arrived=true}});
window.addEventListener('mouseup',e=>{const p=log(e);if(mode==='drag'&&state.held&&state.origin&&state.moved&&state.arrived&&e.isTrusted&&e.buttons===0&&near(p,expected[1])){state.selected=[expected[0],expected[1]];ctx.fillStyle='#238636';ctx.fillRect(75,85,250,130);complete()}state.held=false});
canvas.addEventListener('click',e=>{const p=log(e);if(mode!=='click'||!e.isTrusted||!state.origin||e.buttons!==0||!near(p,expected[state.selected.length]||{x:-99,y:-99}))return;state.selected.push(expected[state.selected.length]);ctx.fillStyle='#238636';ctx.fillRect(p.x-6,p.y-6,12,12);if(state.selected.length===expected.length)complete()});
submit.addEventListener('click',e=>{const entry={completed:state.completed,selected:state.selected.slice(),eventCount:state.events.length,trusted:e.isTrusted};state.submissions.push(entry);if(!entry.completed||!e.isTrusted)state.violations.push('submission-before-recognition');window.fixtureSubmitted()});
</script></body></html>`;
}

function observeTransport(page, engine, controller, fault) {
  const trace = { sessions: 0, cdp: [], mouse: [], injected: false };
  let held = false;
  async function inject() {
    if (!fault || trace.injected) return;
    trace.injected = true;
    if (fault === 'abort') controller.abort();
    else throw new Error('synthetic drag transport failure');
  }
  const mouse = new Proxy(page.mouse, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return async (...args) => {
        trace.mouse.push({ method: key, args });
        const result = await value.apply(target, args);
        if (key === 'down') held = true;
        if (key === 'up') held = false;
        if (key === 'move' && held) await inject();
        return result;
      };
    }
  });
  const context = new Proxy(page.context(), {
    get(target, key) {
      if (key === 'newCDPSession') return async () => {
        assert.equal(engine, 'chromium', 'Somente Chromium pode usar CDP');
        trace.sessions++;
        const session = await target.newCDPSession(page);
        return new Proxy(session, {
          get(sessionTarget, sessionKey) {
            if (sessionKey === 'send') return async (method, params) => {
              if (method === 'Input.dispatchMouseEvent') trace.cdp.push({ ...params });
              const result = await sessionTarget.send(method, params);
              if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1) await inject();
              return result;
            };
            const value = Reflect.get(sessionTarget, sessionKey);
            return typeof value === 'function' ? value.bind(sessionTarget) : value;
          }
        });
      };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return {
    trace,
    page: new Proxy(page, {
      get(target, key) {
        if (key === 'context') return () => context;
        if (key === 'mouse') return mouse;
        if (key === 'waitForResponse') return undefined;
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    })
  };
}

async function withFixture(engine, scale, mode, run, fault) {
  const type = { chromium, firefox, webkit }[engine];
  assert.ok(type, `Engine inválido em TSE_TEST_ENGINES: ${engine}`);
  const browser = await type.launch({ ...(engine === 'chromium' ? { channel: process.env.TSE_BROWSER_CHANNEL || 'chrome' } : {}), headless: true });
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 20000);
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: scale, serviceWorkers: 'block' });
    const page = await context.newPage();
    const requests = [];
    const blocked = [];
    await context.route('**/*', route => {
      const url = route.request().url();
      requests.push(url);
      if (url === fixtureUrl.split('#')[0]) return route.fulfill({ contentType: 'text/html', body: fixtureHtml(mode) });
      blocked.push(url);
      return route.abort('blockedbyclient');
    });
    await page.exposeFunction('fixtureSubmitted', () => controller.abort());
    await page.setContent(`<style>body{margin:0;height:2300px}iframe{position:absolute;left:137px;top:1100px;width:560px;height:560px;border:0}</style><iframe src="${fixtureUrl}"></iframe>`);
    await page.frameLocator('iframe').locator('canvas').waitFor({ state: 'visible' });
    const frame = page.frames().find(candidate => candidate.url() === fixtureUrl);
    assert.ok(frame);
    await page.evaluate(() => window.scrollTo(0, 900));
    await frame.evaluate(() => window.scrollTo(0, 83));
    assert.equal(await page.evaluate(() => scrollY), 900);
    assert.equal(await frame.evaluate(() => scrollY), 83);
    const canvas = frame.locator('canvas');
    const initial = await canvas.screenshot({ type: 'png', scale: 'css' });
    const observed = observeTransport(page, engine, controller, fault);
    await run({ page: observed.page, realPage: page, frame, canvas, controller, trace: observed.trace, initial });
    assert.equal(timedOut, false, 'Solver não terminou antes do limite de segurança');
    assert.deepEqual(blocked, [], 'Fixture tentou acessar recurso externo');
    assert.deepEqual(requests, [fixtureUrl.split('#')[0]], 'Somente o HTML sintético local pode ser solicitado');
  } finally {
    clearTimeout(timer);
    await browser.close();
  }
}

function injectedOptions(controller, action, inference) {
  return {
    signal: controller.signal,
    locateAction: async (image, options) => {
      inference.calls++;
      assert.equal(options.signal, controller.signal);
      assert.equal(image.subarray(1, 4).toString(), 'PNG');
      assert.equal(image.readUInt32BE(16), 400);
      assert.equal(image.readUInt32BE(20), 300);
      return structuredClone(action);
    },
    locateTiles: async () => assert.fail('Canvas não pode chamar locateTiles/provedor')
  };
}

function assertTransport(trace, engine, action) {
  if (engine === 'chromium') {
    assert.equal(trace.sessions, 1);
    assert.equal(trace.mouse.length, 0, 'Chromium deve executar a ação via CDP');
    const press = trace.cdp.findIndex(event => event.type === 'mousePressed');
    const release = trace.cdp.findLastIndex(event => event.type === 'mouseReleased');
    assert.ok(press >= 0 && release > press);
    if (action === 'drag') assert.ok(trace.cdp.slice(press + 1, release).some(event => event.type === 'mouseMoved' && event.buttons === 1));
  } else {
    assert.equal(trace.sessions, 0);
    assert.ok(trace.mouse.length > 0, 'Firefox/WebKit devem usar page.mouse');
    if (action === 'drag') {
      const down = trace.mouse.findIndex(event => event.method === 'down');
      const up = trace.mouse.findLastIndex(event => event.method === 'up');
      assert.ok(down >= 0 && up > down);
      assert.ok(trace.mouse.slice(down + 1, up).some(event => event.method === 'move'));
    }
  }
}

for (const engine of engines) {
  for (const scale of [1, 2]) {
    for (const action of [clicks, drag]) {
      test(`ações locais ${engine} escala ${scale}: ${action.action}, iframe e scroll`, { timeout: 30000 }, async () => {
        await withFixture(engine, scale, action.action, async ({ page, frame, canvas, controller, trace, initial }) => {
          const inference = { calls: 0 };
          const result = await solveBrowserChallenge(page, injectedOptions(controller, action, inference));
          assert.equal(inference.calls, 1, JSON.stringify(result));
          const state = await frame.evaluate(() => window.fixtureState);
          assert.equal(state.completed, true, JSON.stringify(state));
          assert.equal(state.held, false);
          assert.deepEqual(state.violations, []);
          assert.deepEqual(state.selected, action.action === 'click' ? [{ x: 100, y: 120 }, { x: 272, y: 225 }] : [{ x: 80, y: 90 }, { x: 320, y: 210 }]);
          assert.equal(state.submissions.length, 1);
          assert.equal(state.submissions[0].completed, true);
          assert.equal(state.submissions[0].trusted, true);
          assert.deepEqual(state.submissions[0].selected, state.selected);
          const events = state.events.slice(0, state.submissions[0].eventCount);
          assert.ok(events.every(event => event.trusted));
          if (action.action === 'click') assert.equal(events.filter(event => event.type === 'click').length, 2);
          else {
            const press = events.findIndex(event => event.type === 'mousedown' && event.buttons === 1 && Math.abs(event.x - 80) <= 2 && Math.abs(event.y - 90) <= 2);
            const move = events.findIndex((event, index) => index > press && event.type === 'mousemove' && event.buttons === 1 && Math.abs(event.x - 320) <= 2 && Math.abs(event.y - 210) <= 2);
            const release = events.findIndex((event, index) => index > move && event.type === 'mouseup' && event.buttons === 0 && Math.abs(event.x - 320) <= 2 && Math.abs(event.y - 210) <= 2);
            assert.ok(press >= 0 && move > press && release > move, JSON.stringify(events));
          }
          assertTransport(trace, engine, action.action);
          const after = await canvas.screenshot({ type: 'png', scale: 'css' });
          assert.notDeepEqual(after, initial, 'Listener deve alterar pixels do canvas após reconhecer a ação');
          await mkdir(evidenceDirectory, { recursive: true });
          const stem = `${engine}-scale${scale}-${action.action}`;
          await writeFile(join(evidenceDirectory, `${stem}.png`), after);
          await writeFile(join(evidenceDirectory, `${stem}.json`), JSON.stringify({ engine, scale, result, state, transport: trace }, null, 2));
        });
      });
    }
  }

  test(`ações locais ${engine}: unsupported não interage nem submete`, { timeout: 30000 }, async () => {
    await withFixture(engine, 1, 'click', async ({ page, frame, controller, trace }) => {
      const inference = { calls: 0 };
      const result = await solveBrowserChallenge(page, injectedOptions(controller, { action: 'unsupported' }, inference));
      assert.equal(inference.calls, 1, JSON.stringify(result));
      assert.equal(result.status, 'manual');
      const state = await frame.evaluate(() => window.fixtureState);
      assert.deepEqual(state.events, []);
      assert.deepEqual(state.selected, []);
      assert.deepEqual(state.submissions, []);
      assert.deepEqual(trace.cdp, []);
      assert.deepEqual(trace.mouse, []);
    });
  });

  test(`ações locais ${engine}: coordenadas inválidas são recusadas antes de qualquer ação`, { timeout: 30000 }, async () => {
    await withFixture(engine, 1, 'click', async ({ page, frame, controller, trace }) => {
      for (const action of [
        { action: 'click', points: [{ x: 0, y: 500 }] },
        { action: 'click', points: [{ x: 500, y: 1000 }] },
        { action: 'click', points: [{ x: 250, y: 400 }, { x: 1001, y: 500 }] },
        { action: 'drag', from: { x: -1, y: 300 }, to: { x: 800, y: 700 } },
        { action: 'drag', from: { x: 200, y: 300 }, to: { x: 800, y: NaN } }
      ]) {
        const inference = { calls: 0 };
        const result = await solveBrowserChallenge(page, injectedOptions(controller, action, inference));
        assert.equal(inference.calls, 1, JSON.stringify(result));
        assert.equal(result.status, 'manual');
        const state = await frame.evaluate(() => window.fixtureState);
        assert.deepEqual(state.events, [], JSON.stringify(action));
        assert.deepEqual(state.submissions, []);
        assert.deepEqual(trace.cdp, []);
        assert.deepEqual(trace.mouse, []);
      }
    });
  });

  for (const fault of ['abort', 'failure']) {
    test(`ações locais ${engine}: ${fault} durante arrasto libera botão e não submete`, { timeout: 30000 }, async () => {
      await withFixture(engine, 1, 'drag', async ({ page, frame, controller, trace }) => {
        const inference = { calls: 0 };
        const result = await solveBrowserChallenge(page, injectedOptions(controller, drag, inference));
        assert.equal(inference.calls, 1, JSON.stringify(result));
        assert.equal(trace.injected, true, 'Falha deve ocorrer após movimento real com botão pressionado');
        assert.equal(result.status, fault === 'abort' ? 'interrompido' : 'manual');
        const state = await frame.evaluate(() => window.fixtureState);
        const press = state.events.findIndex(event => event.type === 'mousedown' && event.buttons === 1);
        const release = state.events.findLastIndex(event => event.type === 'mouseup' && event.buttons === 0);
        assert.ok(press >= 0 && release > press, JSON.stringify(state));
        assert.equal(state.held, false, 'Listener real precisa reconhecer a liberação');
        assert.deepEqual(state.submissions, []);
        assertTransport(trace, engine, 'drag');
      }, fault);
    });
  }
}
