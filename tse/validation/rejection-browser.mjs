import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { solveBrowserChallenge } from '../src/challenge.js';

const origin = 'https://newassets.hcaptcha.com';
const fixtureUrl = `${origin}/rejection-fixture#frame=challenge`;
const html = `<!doctype html><style>body{margin:0}canvas{display:block;width:300px;height:300px}</style>
<div class="challenge-container"><canvas width="300" height="300"></canvas></div>
<div class="button-submit" role="button" aria-label="Verificar">Verificar</div><script>
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d');
const state=window.fixtureState={phase:'A',trace:['A'],clicks:[],submissions:0,pass:null,getB:false};
function draw(color){ctx.fillStyle=color;ctx.fillRect(0,0,300,300)}
function phase(value){state.phase=value;state.trace.push(value)}
draw('#eee');
canvas.onclick=e=>{state.clicks.push({phase:state.phase,trusted:e.isTrusted});ctx.fillStyle='#234';ctx.fillRect(140,140,20,20);phase('A-marked')};
document.querySelector('.button-submit').onclick=async()=>{
  state.submissions++;phase('submitted');
  const checked=await fetch('/checkcaptcha/rejection-fixture',{method:'POST'}).then(r=>r.json());
  state.pass=checked.pass;phase('rejected');
  ctx.fillStyle='#a23';ctx.fillRect(130,130,40,40);phase('A-marked-changed');
  await fetch('/getcaptcha/rejection-fixture').then(r=>r.json());state.getB=true;phase('getB-with-A');
};
window.renderNext=()=>{if(!state.getB)throw new Error('B not received');draw('#2a6');phase('B')};
</script>`;

test('Chromium: rejeição encerra antes de A marcada mudar, getB chegar e B renderizar', { timeout: 30000 }, async () => {
  const browser = await chromium.launch({ channel: process.env.TSE_BROWSER_CHANNEL || 'chrome', headless: true });
  const controller = new AbortController();
  const safety = setTimeout(() => controller.abort(), 20000);
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const requests = [];
    const unexpected = [];
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      requests.push(url.pathname);
      if (url.origin === origin && url.pathname === '/rejection-fixture') return route.fulfill({ contentType: 'text/html', body: html });
      if (url.origin === origin && url.pathname === '/checkcaptcha/rejection-fixture') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ pass: false }) });
      if (url.origin === origin && url.pathname === '/getcaptcha/rejection-fixture') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ challenge: 'B' }) });
      unexpected.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage({ viewport: { width: 1000, height: 800 } });
    await page.setContent(`<iframe src="${fixtureUrl}" style="position:absolute;left:137px;top:99px;width:400px;height:400px;border:0"></iframe>`);
    await page.frameLocator('iframe').locator('canvas').waitFor({ state: 'visible' });
    const frame = page.frames().find(frame => frame.url() === fixtureUrl);
    const canvas = frame.locator('canvas');
    const initial = await canvas.screenshot();
    const calls = [];
    const events = [];
    const result = await solveBrowserChallenge(page, {
      signal: controller.signal,
      telemetry: { event: (event, fields) => events.push({ event, ...fields }) },
      locateAction: async image => {
        calls.push({ phase: await frame.evaluate(() => window.fixtureState.phase), image });
        return { action: 'click', points: [{ x: 500, y: 500 }] };
      }
    });
    assert.deepEqual(result, { status: 'manual', motivo: 'provider_rejected', rodadas: 1 });
    await frame.waitForFunction(() => window.fixtureState.getB);
    const old = await canvas.screenshot();
    assert.notDeepEqual(old, initial);
    assert.equal(await frame.evaluate(() => window.fixtureState.phase), 'getB-with-A');
    await frame.evaluate(() => window.renderNext());
    const next = await canvas.screenshot();
    assert.notDeepEqual(next, old);
    const state = await frame.evaluate(() => window.fixtureState);
    assert.deepEqual(state.trace, ['A', 'A-marked', 'submitted', 'rejected', 'A-marked-changed', 'getB-with-A', 'B']);
    assert.equal(state.pass, false);
    assert.equal(state.submissions, 1);
    assert.deepEqual(state.clicks, [{ phase: 'A', trusted: true }]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].phase, 'A');
    assert.deepEqual(calls[0].image, initial);
    assert.equal(requests.filter(path => path.startsWith('/checkcaptcha/')).length, 1);
    assert.equal(requests.filter(path => path.startsWith('/getcaptcha/')).length, 1);
    assert.deepEqual(unexpected, []);
    assert.ok(events.some(event => event.event === 'captcha.verification' && event.provider_pass === false));
    assert.ok(events.some(event => event.event === 'captcha.manual' && event.error_code === 'provider_rejected' && event.model_calls === 1));
  } finally {
    clearTimeout(safety);
    await browser.close();
  }
});
