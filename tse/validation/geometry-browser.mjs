import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { solveBrowserChallenge } from '../src/challenge.js';
import { createChallengeRecorder } from '../src/diagnostics.js';

const output = process.env.TSE_ACTIONS_GEOMETRY_OUTPUT || join(tmpdir(), `tse-geometry-${randomUUID()}`);
const targets = [{ x: 100, y: 180 }, { x: 250, y: 260 }, { x: 400, y: 380 }];
const distractors = [{ x: 100, y: 380 }, { x: 250, y: 180 }, { x: 400, y: 260 }];

for (const scale of [1, 2]) for (const mode of ['correct', 'displaced', 'wrong-target']) {
  test(`geometria independente da percepção: ${mode}, DPR ${scale}`, async () => {
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    const controller = new AbortController();
    const safety = setTimeout(() => controller.abort(), 20000);
    const directory = `${output}/${mode}-scale${scale}`;
    try {
      const context = await browser.newContext({ deviceScaleFactor: scale, viewport: { width: 1200, height: 900 } });
      const page = await context.newPage();
      const html = `<!doctype html><style>body{margin:0}canvas{position:absolute;left:20.5px;top:30.25px;width:500px;height:470px}.button-submit{position:absolute;top:520px}</style><div class="challenge-container"><canvas width="500" height="470"></canvas></div><div class="button-submit" role="button" aria-label="Verify">Verify</div><script>
const targets=${JSON.stringify(targets)},distractors=${JSON.stringify(distractors)},canvas=document.querySelector('canvas'),c=canvas.getContext('2d');
window.clicks=[];window.submissions=0;c.fillStyle='white';c.fillRect(0,0,500,470);c.fillStyle='black';c.fillText('Fixture: select the three squares',10,20);
for(const p of targets){c.fillStyle='blue';c.fillRect(p.x-20,p.y-20,40,40)}
for(const p of distractors){c.fillStyle='orange';c.beginPath();c.moveTo(p.x,p.y-20);c.lineTo(p.x-20,p.y+20);c.lineTo(p.x+20,p.y+20);c.closePath();c.fill()}
canvas.addEventListener('mouseup',e=>{const b=canvas.getBoundingClientRect(),p={x:e.clientX-b.left,y:e.clientY-b.top,trusted:e.isTrusted,buttons:e.buttons};window.clicks.push(p);c.strokeStyle='red';c.beginPath();c.arc(p.x,p.y,5,0,Math.PI*2);c.stroke()});
document.querySelector('.button-submit').onclick=()=>{window.submissions++;parent.postMessage('geometry-done','*')};
</script>`;
      let unexpectedRequests = 0;
      await page.route('**/*', route => {
        if (route.request().url().startsWith('https://newassets.hcaptcha.com/geometry-fixture')) return route.fulfill({ contentType: 'text/html', body: html });
        unexpectedRequests++;
        return route.abort();
      });
      await page.exposeFunction('geometryDone', () => controller.abort());
      await page.setContent('<iframe src="https://newassets.hcaptcha.com/geometry-fixture#frame=challenge" style="position:absolute;left:137.5px;top:99.25px;width:600px;height:600px;border:0"></iframe><script>addEventListener("message",e=>{if(e.data==="geometry-done")window.geometryDone()})</script>');
      const canvas = page.frameLocator('iframe').locator('canvas');
      await canvas.waitFor({ state: 'visible' });
      const actualFrame = page.frames().find(item => item.url().includes('geometry-fixture'));
      assert.ok(actualFrame);
      const box = await canvas.boundingBox();
      assert.equal(box.width, 500);
      assert.equal(box.height, 470);
      const supplied = mode === 'wrong-target' ? distractors : targets.map(point => ({ x: point.x, y: point.y + (mode === 'displaced' ? -35 : 0) }));
      await mkdir(directory, { recursive: true });
      const recorder = await createChallengeRecorder(`${directory}/diagnostics`);
      let calls = 0;
      await solveBrowserChallenge(page, {
        signal: controller.signal, record: recorder.record,
        locateAction: async () => { calls++; return { action: 'click', points: supplied.map(point => ({ x: point.x / 500 * 1000, y: point.y / 470 * 1000 })) }; }
      });
      const state = await actualFrame.evaluate(() => ({ clicks: window.clicks, submissions: window.submissions }));
      assert.equal(calls, 1);
      assert.equal(state.submissions, 1);
      assert.equal(state.clicks.length, 3);
      assert.equal(unexpectedRequests, 0);
      for (const [index, click] of state.clicks.entries()) {
        assert.equal(click.trusted, true);
        assert.equal(click.buttons, 0);
        assert.ok(Math.hypot(click.x - supplied[index].x, click.y - supplied[index].y) < 1.5);
      }
      const recognized = targets.every(target => state.clicks.some(click => Math.hypot(click.x - target.x, click.y - target.y) < 12));
      assert.equal(recognized, mode === 'correct');
      await canvas.screenshot({ path: `${directory}/result.png`, scale: 'css' });
      await writeFile(`${directory}/result.json`, JSON.stringify({ mode, scale, box, supplied, ...state, recognized, unexpectedRequests }, null, 2));
    } finally {
      clearTimeout(safety);
      await browser.close();
    }
  });
}
