import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { solveBrowserChallenge } from '../src/challenge.js';

const frameHtml = `<!doctype html><html><body style="margin:0">
<div class="challenge-container"><canvas width="400" height="300" style="width:400px;height:300px"></canvas></div>
<div class="button-submit" role="button" aria-label="Verificar seleção">Verificar</div>
<script>
window.clicks=[];
const canvas=document.querySelector('canvas');
const ctx=canvas.getContext('2d');
ctx.fillStyle='#eee';ctx.fillRect(0,0,400,300);
ctx.fillStyle='#111';ctx.fillRect(95,115,10,10);ctx.fillRect(267,220,10,10);
canvas.addEventListener('click',e=>{const r=canvas.getBoundingClientRect();window.clicks.push({x:e.clientX-r.x,y:e.clientY-r.y});});
document.querySelector('.button-submit').onclick=()=>parent.postMessage('fixture-submitted','*');
</script></body></html>`;

for (const scale of [1, 2]) {
  test(`CDP em Chrome real: recorte, iframe e escala ${scale}, sem tráfego ao provedor`, async () => {
    const browser = await chromium.launch({ channel: process.env.TSE_BROWSER_CHANNEL || 'chrome', headless: true });
    const controller = new AbortController();
    const safetyTimer = setTimeout(() => controller.abort(), 15000);
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: scale });
      await page.route('https://newassets.hcaptcha.com/fixture**', route => route.fulfill({ contentType: 'text/html', body: frameHtml }));
      await page.exposeFunction('fixtureSubmitted', () => controller.abort());
      await page.setContent(`<iframe src="https://newassets.hcaptcha.com/fixture#frame=challenge" style="position:absolute;left:113px;top:87px;width:430px;height:420px;border:0"></iframe><script>addEventListener('message',e=>{if(e.data==='fixture-submitted')window.fixtureSubmitted();});</script>`);
      const frame = await page.waitForEvent('framenavigated', { predicate: frame => frame.url().includes('/fixture#'), timeout: 5000 }).catch(() => page.frames().find(frame => frame.url().includes('/fixture#')));
      await frame.locator('canvas').waitFor({ state: 'visible' });
      let calls = 0;
      await solveBrowserChallenge(page, {
        signal: controller.signal,
        locatePoints: async image => {
          calls++;
          assert.equal(image.subarray(1, 4).toString(), 'PNG');
          assert.equal(image.readUInt32BE(16), 400);
          assert.equal(image.readUInt32BE(20), 300);
          return { points: [{ x: 250, y: 400 }, { x: 680, y: 750 }] };
        }
      });
      assert.equal(calls, 1);
      const clicks = await frame.evaluate(() => window.clicks);
      assert.equal(clicks.length, 2);
      assert.ok(Math.abs(clicks[0].x - 100) <= 1);
      assert.ok(Math.abs(clicks[0].y - 120) <= 1);
      assert.ok(Math.abs(clicks[1].x - 272) <= 1);
      assert.ok(Math.abs(clicks[1].y - 225) <= 1);
    } finally {
      clearTimeout(safetyTimer);
      await browser.close();
    }
  });
}
