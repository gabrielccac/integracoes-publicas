import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { solveBrowserChallenge } from '../src/challenge.js';
import { createChallengeRecorder } from '../src/diagnostics.js';

const html = `<!doctype html><style>body{margin:0}.challenge-container{width:300px}.task-grid{display:grid;grid-template-columns:repeat(3,90px);gap:10px}.task{height:90px;background:lightgray}.task[aria-pressed=true]{background:steelblue}</style><div class="challenge-container"><p>Fixture: selecione 2 e 7</p><div class="task-grid"></div></div><div class="button-submit" role="button" aria-label="Verificar">Verificar</div><script>
window.selected=[];
function add(i){const el=document.createElement('div');el.className='task';el.textContent=i;el.setAttribute('aria-pressed','false');el.onclick=()=>{el.setAttribute('aria-pressed','true');window.selected.push(i)};document.querySelector('.task-grid').append(el)}
for(let i=1;i<=8;i++)add(i);setTimeout(()=>add(9),3000);
document.querySelector('.button-submit').onclick=()=>parent.postMessage('done','*');
</script>`;

for (const engine of process.env.TSE_TEST_ENGINES?.split(',') || ['chromium']) {
  test(`recaptura e artefatos privados em ${engine}, sem provedor externo`, async () => {
    const directory = await mkdtemp(join(tmpdir(), 'tse-transition-'));
    const browser = await { chromium, firefox, webkit }[engine].launch({ ...(engine === 'chromium' ? { channel: 'chrome' } : {}), headless: true });
    const controller = new AbortController();
    const safety = setTimeout(() => controller.abort(), 45000);
    try {
      const recorder = await createChallengeRecorder(join(directory, 'private'));
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
      await page.route('https://newassets.hcaptcha.com/transition-fixture**', route => route.fulfill({ contentType: 'text/html', body: html }));
      await page.exposeFunction('fixtureDone', () => controller.abort());
      await page.setContent('<p>PRIVATE ELECTOR FIELD OUTSIDE IFRAME</p><iframe src="https://newassets.hcaptcha.com/transition-fixture#frame=challenge" style="position:absolute;left:137px;top:99px;width:410px;height:430px;border:0"></iframe><script>addEventListener("message",e=>{if(e.data==="done")window.fixtureDone()})</script>');
      await page.frameLocator('iframe').locator('.task-grid').waitFor({ state: 'visible' });
      const events = [];
      let calls = 0;
      await solveBrowserChallenge(page, {
        signal: controller.signal, record: recorder.record, telemetry: { event: (event, fields) => events.push({ event, ...fields }) },
        locateTiles: async () => { calls++; return { tiles: [2, 7] }; }
      });
      assert.equal(calls, 1);
      assert.ok(events.some(event => event.event === 'captcha.capture_retry' && event.capture_code === 'capture_grid_count'));
      const records = (await readFile(join(directory, 'private/index.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      const capture = records.find(record => record.stage === 'capture');
      assert.equal(Object.keys(capture.images).length, 10);
      const png = await readFile(join(directory, 'private', capture.images.challenge.file));
      assert.equal(png.readUInt32BE(16), 300);
      const before = records.find(record => record.stage === 'pre_click');
      assert.deepEqual(before.selected_states, Array(9).fill(false));
      const after = records.filter(record => record.stage === 'post_click').at(-1);
      assert.deepEqual(after.selected_states, [false, true, false, false, false, false, true, false, false]);
      assert.equal(after.clicks.length, 2);
      assert.equal(JSON.stringify(records).includes('PRIVATE ELECTOR'), false);
    } finally {
      clearTimeout(safety);
      await browser.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
}

for (const engine of process.env.TSE_TEST_ENGINES?.split(',') || ['chromium']) {
  for (const initiallyGrid of [false, true]) {
    test(`política 3x3 em ${engine}: grade inicial=${initiallyGrid}, troca oficial sem inferir em canvas`, async () => {
      const directory = await mkdtemp(join(tmpdir(), 'tse-format-'));
      const browser = await { chromium, firefox, webkit }[engine].launch({ ...(engine === 'chromium' ? { channel: 'chrome' } : {}), headless: true });
      const controller = new AbortController();
      const safety = setTimeout(() => controller.abort(), 30000);
      try {
        const fixtureHtml = `<!doctype html><style>body{margin:0}.challenge-container{width:300px}.task-grid{display:grid;grid-template-columns:repeat(3,90px);gap:10px}.task{height:90px;background:lightgray}.task[aria-pressed=true]{background:steelblue}</style><div class="challenge-container"><canvas width="300" height="150"></canvas></div><div class="button-refresh" role="button" aria-label="Get a new challenge">Novo desafio</div><div class="button-submit" role="button" aria-label="Verificar">Verificar</div><script>
window.refreshes=0;
function grid(){const container=document.querySelector('.challenge-container');container.innerHTML='<p>Fixture: selecione 2 e 7</p><div class="task-grid"></div>';for(let i=1;i<=9;i++){const el=document.createElement('div');el.className='task';el.textContent=i;el.setAttribute('aria-pressed','false');el.onclick=()=>el.setAttribute('aria-pressed','true');container.querySelector('.task-grid').append(el)}}
document.querySelector('.button-refresh').onclick=()=>{window.refreshes++;setTimeout(grid,100)};
document.querySelector('.button-submit').onclick=()=>parent.postMessage('done','*');
if(${initiallyGrid})grid();
</script>`;
        const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
        await page.route('https://newassets.hcaptcha.com/retry-fixture**', route => route.fulfill({ contentType: 'text/html', body: fixtureHtml }));
        await page.exposeFunction('fixtureDone', () => controller.abort());
        await page.setContent('<p>PRIVATE OUTSIDE IFRAME</p><iframe src="https://newassets.hcaptcha.com/retry-fixture#frame=challenge" style="position:absolute;left:137px;top:99px;width:410px;height:430px;border:0"></iframe><script>addEventListener("message",e=>{if(e.data==="done")window.fixtureDone()})</script>');
        await page.frameLocator('iframe').locator('.challenge-container').waitFor({ state: 'visible' });
        const recorder = await createChallengeRecorder(join(directory, 'private'));
        let calls = 0;
        const result = await solveBrowserChallenge(page, {
          signal: controller.signal, gridOnly: true, record: recorder.record,
          locatePoints: async () => assert.fail('Não pode inferir no formato recusado'),
          locateTiles: async () => { calls++; return { tiles: [2, 7] }; }
        });
        assert.equal(calls, 1);
        assert.equal(result.rodadas, 1);
        const frame = page.frames().find(frame => frame.url().includes('retry-fixture'));
        assert.equal(await frame.evaluate(() => window.refreshes), initiallyGrid ? 0 : 1);
        const records = (await readFile(join(directory, 'private/index.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
        assert.equal(records.filter(record => record.stage === 'format_retry').length, initiallyGrid ? 0 : 1);
        assert.equal(records.filter(record => record.stage === 'capture').length, 1);
        const after = records.filter(record => record.stage === 'post_click').at(-1);
        assert.deepEqual(after.selected_states, [false, true, false, false, false, false, true, false, false]);
        assert.equal(JSON.stringify(records).includes('PRIVATE OUTSIDE'), false);
      } finally {
        clearTimeout(safety);
        await browser.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
}
