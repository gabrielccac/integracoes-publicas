import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium, firefox, webkit } from 'playwright';
import { solveBrowserChallenge } from '../src/challenge.js';

const engines = process.env.TSE_TEST_ENGINES?.split(',') || ['chromium'];
const html = `<!doctype html><html><head><style>
body{margin:0}.challenge-container{width:300px}.instruction{height:60px;background:#eee}
.task-grid{display:grid;grid-template-columns:repeat(3,90px);gap:10px}.task{height:90px;background:#aaa;display:flex;align-items:center;justify-content:center}
</style></head><body><div class="challenge-container"><div class="instruction">Fixture de controle</div><div class="task-grid">${Array.from({ length: 9 }, (_, i) => `<div class="task" data-index="${i + 1}">${i + 1}</div>`).join('')}</div></div>
<div class="button-submit" role="button" aria-label="Verificar">Verificar</div><script>
window.selected=[];for(const tile of document.querySelectorAll('.task'))tile.onclick=()=>{window.selected.push(Number(tile.dataset.index));};
document.querySelector('.button-submit').onclick=()=>parent.postMessage('grid-submitted','*');
</script></body></html>`;

for (const engine of engines) {
  for (const scale of [1, 2]) {
    test(`grade3x3 em ${engine} real: células selecionadas nas posições corretas, escala ${scale}`, async () => {
      const type = { chromium, firefox, webkit }[engine];
      assert.ok(type);
      const browser = await type.launch({ ...(engine === 'chromium' ? { channel: 'chrome' } : {}), headless: true });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45000);
      try {
        const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: scale });
        await page.route('https://newassets.hcaptcha.com/grid-fixture**', route => route.fulfill({ contentType: 'text/html', body: html }));
        await page.exposeFunction('gridSubmitted', () => controller.abort());
        await page.setContent('<iframe src="https://newassets.hcaptcha.com/grid-fixture#frame=challenge" style="position:absolute;left:137px;top:99px;width:410px;height:430px;border:0"></iframe><script>addEventListener("message",e=>{if(e.data==="grid-submitted")window.gridSubmitted();});</script>');
        const locator = page.frameLocator('iframe').locator('.task-grid');
        await locator.waitFor({ state: 'visible' });
        const frame = page.frames().find(frame => frame.url().includes('/grid-fixture#'));
        let calls = 0;
        const result = await solveBrowserChallenge(page, {
          signal: controller.signal,
          locatePoints: async () => assert.fail('Grade não pode usar o contrato de pontos'),
          locateTiles: async ({ image, tiles, boxes }) => {
            calls++;
            assert.equal(tiles.length, 9);
            assert.equal(boxes.length, 9);
            assert.equal(image.subarray(1, 4).toString(), 'PNG');
            for (const tile of tiles) {
              assert.equal(tile.readUInt32BE(16), 90);
              assert.equal(tile.readUInt32BE(20), 90);
            }
            return { tiles: [2, 7] };
          }
        });
        assert.equal(calls, 1, JSON.stringify(result));
        assert.deepEqual(await frame.evaluate(() => window.selected), [2, 7]);
      } finally {
        clearTimeout(timer);
        await browser.close();
      }
    });
  }
}
