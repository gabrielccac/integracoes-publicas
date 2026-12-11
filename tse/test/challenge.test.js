import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveBrowserChallenge } from '../src/challenge.js';

function fixture({ stale = false, skip = false, loading = false } = {}) {
  const controller = new AbortController();
  const events = [];
  let shots = 0;
  const canvas = {
    first() { return this; },
    isVisible: async () => true,
    screenshot: async () => { shots++; return Buffer.from(loading && shots === 1 ? 'loading' : stale && shots % 2 === 0 ? 'changed' : 'static'); },
    boundingBox: async () => ({ x: 100, y: 200, width: 500, height: 400 })
  };
  const submit = {
    getAttribute: async () => skip ? 'Desafio de Pular' : 'Verificar',
    click: async () => { events.push('submit'); controller.abort(); }
  };
  const frame = {
    url: () => 'https://newassets.hcaptcha.com/static#frame=challenge',
    frameElement: async () => ({ isVisible: async () => true }),
    locator: selector => selector === '.task-grid' ? { first: () => ({ isVisible: async () => false }) } : selector.includes('canvas') ? canvas : submit
  };
  const page = {
    isClosed: () => false,
    frames: () => [frame],
    waitForTimeout: async () => {},
    context: () => ({ newCDPSession: async () => ({
      send: async (method, value) => { events.push({ method, ...value }); },
      detach: async () => { events.push('detach'); }
    }) })
  };
  return { page, events, controller };
}

test('converte pontos em eventos CDP e submete seleção somente após cliques', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, {
    signal: f.controller.signal,
    locatePoints: async () => ({ points: [{ x: 500, y: 500 }] })
  });
  assert.equal(result.rodadas, 1);
  const down = f.events.find(event => event.type === 'mousePressed');
  assert.deepEqual(down, { method: 'Input.dispatchMouseEvent', type: 'mousePressed', x: 350, y: 400, button: 'left', clickCount: 1 });
  assert.ok(f.events.indexOf('submit') > f.events.findIndex(event => event.type === 'mouseReleased'));
  assert.equal(f.events.at(-1), 'detach');
});

test('imagem mudou durante inferência: não clica com coordenadas antigas e limita custos', async () => {
  const f = fixture({ stale: true });
  let calls = 0;
  const result = await solveBrowserChallenge(f.page, {
    signal: f.controller.signal, maxRounds: 2,
    locatePoints: async () => { calls++; return { points: [{ x: 500, y: 500 }] }; }
  });
  assert.equal(calls, 2);
  assert.equal(result.motivo, 'limite_de_rodadas');
  assert.deepEqual(f.events, []);
});

test('botão ainda indica pular: não submete seleção não confirmada', async () => {
  const f = fixture({ skip: true });
  const result = await solveBrowserChallenge(f.page, {
    signal: f.controller.signal,
    locatePoints: async () => ({ points: [{ x: 500, y: 500 }] })
  });
  assert.equal(result.motivo, 'selecao_nao_confirmada');
  assert.equal(f.events.includes('submit'), false);
});

test('falhas do modelo são sanitizadas e permitem resolução manual', async () => {
  const f = fixture();
  const result = await solveBrowserChallenge(f.page, {
    signal: f.controller.signal,
    locatePoints: async () => { throw new Error('credencial-ficticia-sensivel'); }
  });
  assert.equal(result.status, 'manual');
  assert.equal(result.motivo, 'solver_indisponivel');
  assert.equal(JSON.stringify(result).includes('sensivel'), false);
  assert.equal(f.events.length, 0);
});

test('imagem termina de carregar durante inferência inválida: captura novamente sem clicar na imagem antiga', async () => {
  const f = fixture({ loading: true });
  let calls = 0;
  const result = await solveBrowserChallenge(f.page, {
    signal: f.controller.signal,
    locatePoints: async image => {
      calls++;
      if (image.toString() === 'loading') throw new Error('Imagem ainda carregando');
      return { points: [{ x: 500, y: 500 }] };
    }
  });
  assert.equal(calls, 2);
  assert.equal(result.rodadas, 2);
  assert.equal(f.events.filter(event => event.type === 'mousePressed').length, 1);
  assert.equal(f.events.includes('submit'), true);
});
