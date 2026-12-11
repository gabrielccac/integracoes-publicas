import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { solveBrowserChallenge } from '../src/challenge.js';
import { locateSceneAction } from '../src/scene-vision.js';

const engines = (process.env.TSE_TEST_ENGINES || 'chromium').split(',').map(value => value.trim()).filter(Boolean);
const origin = 'https://newassets.hcaptcha.com';
const fixtureUrl = `${origin}/scene-fixture#frame=challenge`;
const repository = fileURLToPath(new URL('..', import.meta.url));
const output = process.env.TSE_SCENE_TEST_OUTPUT
  ? resolve(process.env.TSE_SCENE_TEST_OUTPUT)
  : await mkdtemp(join(tmpdir(), 'tse-scene-browser-'));
const outputRelative = relative(repository, output);
assert.ok(outputRelative === '..' || outputRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(outputRelative), 'TSE_SCENE_TEST_OUTPUT deve ficar fora do repositório');
await mkdir(output, { recursive: true });

const boxes = [
  { left: 120, top: 300, right: 280, bottom: 500 },
  { left: 420, top: 400, right: 580, bottom: 600 },
  { left: 720, top: 600, right: 880, bottom: 800 }
];
const clickScene = { mode: 'click', objects: boxes.map(box => ({ role: 'candidate', box })) };
const dragScene = { mode: 'drag', objects: [
  { role: 'source', box: boxes[0] },
  { role: 'destination', box: boxes[2] }
] };
const selected = { action: 'click', targets: [{ id: 1, count: 1 }, { id: 3, count: 1 }] };
const counted = { action: 'click', targets: [{ id: 1, count: 2 }, { id: 3, count: 3 }] };
const dragging = { action: 'drag', from_id: 1, to_id: 2 };

function fixtureHtml({ mode = 'click', expected = [1, 0, 1], repeat = false }) {
  return `<!doctype html><html><head><style>
body{margin:0;min-height:1500px;background:white}
.challenge-container{position:absolute;left:43px;top:171px;width:500px;height:470px}
canvas{display:block;width:500px;height:470px;touch-action:none}
.button-submit{position:absolute;left:43px;top:674px;padding:12px;background:#ddd}
</style></head><body><div class="challenge-container"><canvas width="500" height="470"></canvas></div>
<div class="button-submit" role="button" aria-label="Pular">Verificar fixture sintética</div><script>
const mode=${JSON.stringify(mode)},expected=${JSON.stringify(expected)},repeat=${JSON.stringify(repeat)};
const canvas=document.querySelector('canvas'),ctx=canvas.getContext('2d'),submit=document.querySelector('.button-submit');
const centers=[{x:100,y:188},{x:250,y:235},{x:400,y:329}];
const state=window.fixtureState={events:[],counts:[0,0,0],held:false,source:false,moved:false,arrived:false,recognized:false,submissions:[],providerPass:null,violations:[],round:0};
function draw(){ctx.fillStyle=state.round%2?'#e3eaf6':'#f4f4e9';ctx.fillRect(0,0,500,470);ctx.fillStyle='#222';ctx.font='16px sans-serif';ctx.fillText(mode==='drag'?'Arraste a forma até o destino':'Selecione as formas indicadas: '+expected.join(', '),18,36);ctx.fillText('Fixture local, rodada '+state.round,18,62);for(let i=0;i<centers.length;i++){const p=centers[i];ctx.fillStyle=['#2563eb','#c2410c','#2563eb'][i];ctx.beginPath();if(i===1){ctx.moveTo(p.x,p.y-28);ctx.lineTo(p.x+32,p.y+28);ctx.lineTo(p.x-32,p.y+28);ctx.closePath()}else ctx.rect(p.x-25,p.y-30,50,60);ctx.fill()}}
function local(e){const r=canvas.getBoundingClientRect();return {x:e.clientX-r.left,y:e.clientY-r.top}}
function near(p,q){return Math.hypot(p.x-q.x,p.y-q.y)<=2}
function log(e){const p=local(e);state.events.push({type:e.type,...p,button:e.button,buttons:e.buttons,trusted:e.isTrusted,detail:e.detail});return p}
function complete(){state.recognized=true;submit.setAttribute('aria-label','Verificar');ctx.fillStyle='#15803d';ctx.fillRect(0,0,12,12)}
canvas.addEventListener('mousedown',e=>{const p=log(e);state.held=e.isTrusted&&e.button===0&&e.buttons===1;state.source=state.held&&near(p,centers[0]);state.moved=false;state.arrived=false});
canvas.addEventListener('mousemove',e=>{const p=log(e);if(mode==='drag'&&state.held&&state.source&&e.isTrusted&&e.buttons===1){state.moved=true;if(near(p,centers[2]))state.arrived=true}});
window.addEventListener('mouseup',e=>{if(e.target!==canvas&&!state.held)return;const p=log(e);if(mode==='drag'&&state.held&&state.source&&state.moved&&state.arrived&&e.isTrusted&&e.buttons===0&&near(p,centers[2]))complete();state.held=false});
canvas.addEventListener('click',e=>{const p=log(e);if(mode!=='click'||!e.isTrusted||e.buttons!==0)return;const id=centers.findIndex(q=>near(p,q));if(id<0){state.violations.push('click-outside-object');return}state.counts[id]++;ctx.fillStyle='#15803d';ctx.fillRect(p.x-5,p.y-5,10,10);if(state.counts.every((count,i)=>count===expected[i]))complete()});
submit.addEventListener('click',async e=>{const snapshot={recognized:state.recognized,counts:state.counts.slice(),held:state.held,trusted:e.isTrusted};state.submissions.push(snapshot);if(!snapshot.recognized||!snapshot.trusted||snapshot.held)state.violations.push('invalid-submission');const response=await fetch('/checkcaptcha/scene-fixture',{method:'POST'}).then(r=>r.json());state.providerPass=response.pass;if(repeat){state.round++;state.counts=[0,0,0];state.recognized=false;submit.setAttribute('aria-label','Pular');draw()}});
draw();
</script></body></html>`;
}

function mockVision(responses, controller, { abortBeforeSelection = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    const images = body.messages[0].content.filter(item => item.type === 'image_url').map(item => {
      assert.match(item.image_url.url, /^data:image\/png;base64,/);
      const png = Buffer.from(item.image_url.url.split(',')[1], 'base64');
      assert.equal(png.subarray(1, 4).toString(), 'PNG');
      return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
    });
    calls.push({ url, images, signalAborted: options.signal.aborted });
    assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer fixture');
    assert.equal(options.signal.aborted, false);
    assert.ok(images.length > 0);
    const index = calls.length - 1;
    assert.ok(index < responses.length, 'Pipeline excedeu as respostas mock permitidas');
    assert.deepEqual(images[0], { width: 500, height: 470 });
    if (responses[index].mode) assert.equal(images.length, 1, 'Localização recebe somente a captura completa');
    else assert.equal(images.length, 1 + responses[index - 1].objects.length, 'Seleção recebe o original e um recorte por ID');
    const content = JSON.stringify(responses[index]);
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: {
      get content() {
        if (abortBeforeSelection && index === 0) controller.abort();
        return content;
      }
    } }] }) };
  };
  return { calls, fetchImpl };
}

function abortDuringDrag(page, engine, controller) {
  const context = page.context();
  if (engine === 'chromium') {
    const original = context.newCDPSession.bind(context);
    context.newCDPSession = async target => {
      const session = await original(target);
      const send = session.send.bind(session);
      session.send = async (method, params) => {
        const result = await send(method, params);
        if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1) controller.abort();
        return result;
      };
      return session;
    };
  } else {
    const original = page.mouse.move.bind(page.mouse);
    let moves = 0;
    page.mouse.move = async (...args) => {
      const result = await original(...args);
      if (++moves === 2) controller.abort();
      return result;
    };
  }
}

async function runFixture(engine, scale, name, config = {}) {
  const type = { chromium, firefox, webkit }[engine];
  assert.ok(type, `Engine inválido: ${engine}`);
  const browser = await type.launch({ ...(engine === 'chromium' ? { channel: process.env.TSE_BROWSER_CHANNEL || 'chrome' } : {}), headless: true });
  const controller = new AbortController();
  let timedOut = false;
  const safety = setTimeout(() => { timedOut = true; controller.abort(); }, 22000);
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 1000 }, deviceScaleFactor: scale, serviceWorkers: 'block' });
    const requests = [], blocked = [], events = [];
    await context.route('**/*', route => {
      const url = route.request().url();
      requests.push(url);
      if (url === fixtureUrl.split('#')[0]) return route.fulfill({ contentType: 'text/html', body: fixtureHtml(config) });
      if (url === `${origin}/checkcaptcha/scene-fixture` && route.request().method() === 'POST') {
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ pass: config.providerPass ?? true }) });
      }
      blocked.push(url);
      return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    await page.setContent(`<style>body{margin:0;height:2500px}iframe{position:absolute;left:137px;top:1100px;width:620px;height:820px;border:0}</style><iframe src="${fixtureUrl}"></iframe>`);
    await page.frameLocator('iframe').locator('canvas').waitFor({ state: 'visible' });
    const frame = page.frames().find(candidate => candidate.url() === fixtureUrl);
    assert.ok(frame);
    await page.evaluate(() => scrollTo(0, 900));
    await frame.evaluate(() => scrollTo(0, 83));
    assert.equal(await page.evaluate(() => scrollY), 900);
    assert.equal(await frame.evaluate(() => scrollY), 83);
    const canvas = frame.locator('canvas');
    const initial = await canvas.screenshot({ type: 'png', scale: 'css' });
    assert.equal(initial.readUInt32BE(16), 500);
    assert.equal(initial.readUInt32BE(20), 470);
    const mock = mockVision(config.responses || [clickScene, selected], controller, config);
    if (config.abortDrag) abortDuringDrag(page, engine, controller);
    let pipelines = 0;
    const result = await solveBrowserChallenge(page, {
      signal: controller.signal,
      locateSceneAction: (image, options) => {
        pipelines++;
        assert.equal(options.signal, controller.signal);
        assert.equal(image.readUInt32BE(16), 500);
        assert.equal(image.readUInt32BE(20), 470);
        return locateSceneAction(image, { ...options, apiKey: 'fixture', fetchImpl: mock.fetchImpl });
      },
      locateTiles: async () => assert.fail('Canvas não pode consultar seleção de grade'),
      telemetry: { event: (event, fields) => {
        events.push({ event, ...fields });
        if (!config.repeat && event === 'captcha.verification' && fields.provider_pass === true) controller.abort();
      } }
    });
    if (requests.includes(`${origin}/checkcaptcha/scene-fixture`)) await frame.waitForFunction(() => window.fixtureState.providerPass !== null);
    const state = await frame.evaluate(() => window.fixtureState);
    const after = await canvas.screenshot({ type: 'png', scale: 'css' });
    const evidence = { engine, scale, name, result, pipelines, calls: mock.calls, events, state, requests, blocked };
    const stem = `${engine}-dpr${scale}-${name}`;
    await writeFile(join(output, `${stem}.json`), JSON.stringify(evidence, null, 2));
    await writeFile(join(output, `${stem}.png`), after);
    assert.equal(timedOut, false, 'Solver só encerrou pelo timeout de segurança');
    assert.equal(result.rodadas, mock.calls.length, 'Rodadas devem contabilizar requests, não pipelines');
    assert.equal(events.filter(event => event.event === 'vision.started').length, mock.calls.length);
    assert.deepEqual(blocked, [], 'Toda rede deve permanecer interceptada e local');
    assert.ok(requests.every(url => [fixtureUrl.split('#')[0], `${origin}/checkcaptcha/scene-fixture`].includes(url)));
    assert.deepEqual(state.violations, []);
    assert.equal(state.held, false, 'O botão precisa terminar liberado');
    assert.ok(state.events.every(event => event.trusted), 'Gestos devem gerar eventos reais confiáveis');
    return { ...evidence, initial, after };
  } finally {
    clearTimeout(safety);
    await browser.close();
  }
}

function assertNoInput(evidence, calls) {
  assert.equal(evidence.calls.length, calls, JSON.stringify(evidence.result));
  assert.deepEqual(evidence.state.events, []);
  assert.deepEqual(evidence.state.counts, [0, 0, 0]);
  assert.deepEqual(evidence.state.submissions, []);
  assert.equal(evidence.state.recognized, false);
  assert.equal(evidence.state.providerPass, null);
  assert.deepEqual(evidence.after, evidence.initial);
  assert.equal(evidence.requests.length, 1);
  assert.equal(evidence.events.some(event => event.event === 'captcha.verification'), false);
}

function assertRecognized(evidence, expected) {
  assert.equal(evidence.calls.length, 2, JSON.stringify(evidence.result));
  assert.equal(evidence.pipelines, 1);
  assert.equal(evidence.state.recognized, true, JSON.stringify(evidence.state));
  assert.deepEqual(evidence.state.counts, expected);
  assert.deepEqual(evidence.state.submissions, [{ recognized: true, counts: expected, held: false, trusted: true }]);
  assert.notDeepEqual(evidence.after, evidence.initial);
  assert.equal(evidence.requests.filter(url => url.includes('/checkcaptcha/')).length, 1);
  const down = evidence.state.events.filter(event => event.type === 'mousedown');
  const up = evidence.state.events.filter(event => event.type === 'mouseup');
  assert.equal(down.length, up.length);
  assert.ok(down.every(event => event.buttons === 1 && event.button === 0));
  assert.ok(up.every(event => event.buttons === 0 && event.button === 0));
}

for (const engine of engines) {
  for (const scale of [1, 2]) {
    for (const [name, action, expected] of [
      ['selected-ids', selected, [1, 0, 1]],
      ['three-shapes', { action: 'click', targets: [1, 2, 3].map(id => ({ id, count: 1 })) }, [1, 1, 1]],
      ['counted-2x-3x', counted, [2, 0, 3]]
    ]) {
      test(`scene ${engine} DPR ${scale}: ${name}`, { timeout: 30000, concurrency: false }, async () => {
        const evidence = await runFixture(engine, scale, name, { expected, responses: [clickScene, action] });
        assertRecognized(evidence, expected);
        assert.equal(evidence.state.events.filter(event => event.type === 'click').length, expected.reduce((a, b) => a + b));
        assert.equal(evidence.state.providerPass, true);
        assert.ok(evidence.events.some(event => event.event === 'captcha.verification' && event.provider_pass === true));
      });
    }
    test(`scene ${engine} DPR ${scale}: drag por IDs source até destination`, { timeout: 30000, concurrency: false }, async () => {
      const evidence = await runFixture(engine, scale, 'drag', { mode: 'drag', responses: [dragScene, dragging] });
      assertRecognized(evidence, [0, 0, 0]);
      const down = evidence.state.events.find(event => event.type === 'mousedown');
      const up = evidence.state.events.findLast(event => event.type === 'mouseup');
      assert.ok(Math.hypot(down.x - 100, down.y - 188) <= 2);
      assert.ok(Math.hypot(up.x - 400, up.y - 329) <= 2);
      assert.ok(evidence.state.events.filter(event => event.type === 'mousemove' && event.buttons === 1).length >= 2);
      assert.equal(evidence.state.providerPass, true);
    });
    test(`scene ${engine} DPR ${scale}: abort durante drag libera botão sem submeter`, { timeout: 30000, concurrency: false }, async () => {
      const evidence = await runFixture(engine, scale, 'drag-aborted', { mode: 'drag', responses: [dragScene, dragging], abortDrag: true });
      assert.equal(evidence.calls.length, 2);
      assert.equal(evidence.result.status, 'interrompido');
      const down = evidence.state.events.findIndex(event => event.type === 'mousedown');
      const up = evidence.state.events.findLastIndex(event => event.type === 'mouseup');
      assert.ok(down >= 0 && up > down);
      assert.equal(evidence.state.events[up].buttons, 0);
      assert.equal(evidence.state.recognized, false);
      assert.deepEqual(evidence.state.submissions, []);
    });
  }

  for (const phase of [1, 2]) {
    for (const withReason of [false, true]) {
      test(`scene ${engine}: unsupported fase ${phase}, motivo=${withReason}, sem input`, { timeout: 30000, concurrency: false }, async () => {
        const unsupported = { [phase === 1 ? 'mode' : 'action']: 'unsupported', ...(withReason ? { unsupported_reason: 'targets_uncertain' } : {}) };
        const evidence = await runFixture(engine, 1, `unsupported-phase${phase}-reason${withReason}`, { responses: phase === 1 ? [unsupported] : [clickScene, unsupported] });
        assertNoInput(evidence, phase);
        assert.equal(evidence.result.status, 'manual');
        assert.equal(evidence.result.motivo, 'captcha_action_unsupported');
      });
    }
  }

  test(`scene ${engine}: ID inexistente invalida toda seleção antes do input`, { timeout: 30000, concurrency: false }, async () => {
    const evidence = await runFixture(engine, 1, 'unknown-id', { responses: [clickScene, { action: 'click', targets: [{ id: 1, count: 1 }, { id: 4, count: 1 }] }] });
    assertNoInput(evidence, 2);
    assert.equal(evidence.result.status, 'manual');
  });

  test(`scene ${engine}: abort após fase 1 impede request da fase 2 e input`, { timeout: 30000, concurrency: false }, async () => {
    const evidence = await runFixture(engine, 1, 'abort-before-phase2', { responses: [clickScene], abortBeforeSelection: true });
    assertNoInput(evidence, 1);
    assert.equal(evidence.result.status, 'interrompido');
  });

  test(`scene ${engine}: limite global de quatro requests permite somente dois pipelines`, { timeout: 30000, concurrency: false }, async () => {
    const evidence = await runFixture(engine, 1, 'global-budget-four', { repeat: true, responses: [clickScene, selected, clickScene, selected] });
    assert.equal(evidence.calls.length, 4, JSON.stringify(evidence.result));
    assert.equal(evidence.pipelines, 2);
    assert.equal(evidence.result.status, 'manual');
    assert.equal(evidence.result.motivo, 'limite_de_rodadas');
    assert.equal(evidence.state.submissions.length, 2);
    assert.ok(evidence.state.submissions.every(item => item.recognized && item.trusted && !item.held));
    assert.deepEqual(evidence.state.submissions.map(item => item.counts), [[1, 0, 1], [1, 0, 1]]);
    assert.equal(evidence.requests.filter(url => url.includes('/checkcaptcha/')).length, 2);
  });

  test(`scene ${engine}: reconhecimento local não implica aprovação do provider sintético`, { timeout: 30000, concurrency: false }, async () => {
    const evidence = await runFixture(engine, 1, 'recognized-provider-rejected', { providerPass: false });
    assertRecognized(evidence, [1, 0, 1]);
    assert.equal(evidence.state.providerPass, false);
    assert.equal(evidence.result.status, 'manual');
    assert.equal(evidence.result.motivo, 'provider_rejected');
    assert.ok(evidence.events.some(event => event.event === 'captcha.verification' && event.provider_pass === false));
  });
}
