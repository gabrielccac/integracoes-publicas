import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureGridChallenge } from '../src/grid.js';

function fixture({ count = 9, hidden = -1, badBox, failTile = -1,
  changed = false, detached = false, moved = false, containerHidden = false } = {}) {
  const calls = [];
  const image = Buffer.from('complete instructions reference and grid');
  const tiles = Array.from({ length: 9 }, (_, index) => Buffer.from(`tile-${index}`));
  const boxes = Array.from({ length: 9 }, (_, index) => ({
    x: 120.5 + (index % 3) * 80.25,
    y: 220.25 + Math.floor(index / 3) * 60.5,
    width: 80.25, height: 60.5
  }));
  const handles = tiles.map((tile, index) => {
    let reads = 0;
    return {
      isConnected: true,
      isVisible: async () => index !== hidden,
      boundingBox: async () => {
        reads++;
        if (index === 0 && badBox !== undefined) return badBox;
        return { ...boxes[index], x: boxes[index].x + (moved && reads > 1 ? 1 : 0), extra: 'ignored' };
      },
      screenshot: async options => {
        calls.push({ index, options });
        if (index === failTile) throw new Error('secret browser details');
        return tile;
      },
      dispose: async () => { calls.push({ disposed: index }); }
    };
  });
  let captures = 0;
  const container = {
    isVisible: async () => !containerHidden,
    screenshot: async options => {
      calls.push({ container: true, options });
      return changed && captures++ > 0 ? Buffer.from('changed') : image;
    }
  };
  const grid = {
    count: async () => count,
    elementHandles: async () => handles,
    evaluateAll: async (fn, originals) => fn(detached ? [...handles.slice(0, 8), {}] : handles, originals)
  };
  const frame = {
    locator: selector => {
      calls.push({ selector });
      if (selector === '.task-grid .task') return grid;
      assert.equal(selector, '.challenge-container');
      return { first: () => container };
    }
  };
  return { frame, calls, image, tiles, boxes };
}

test('captura imagem completa, nove tiles na ordem e bbox CSS sem campos extras', async () => {
  const f = fixture();
  assert.deepEqual(await captureGridChallenge(f.frame), {
    image: f.image, tiles: f.tiles, boxes: f.boxes
  });
  const screenshots = f.calls.filter(call => call.options);
  assert.deepEqual(screenshots.map(call => call.index ?? 'container'), [
    'container', 0, 1, 2, 3, 4, 5, 6, 7, 8, 'container'
  ]);
  for (const call of screenshots) {
    assert.deepEqual(call.options, { type: 'png', scale: 'css', timeout: 10000 });
  }
  assert.equal(f.calls.filter(call => 'disposed' in call).length, 9);
});

test('exige exatamente nove tiles visíveis e um container visível', async () => {
  for (const options of [{ count: 0 }, { count: 8 }, { count: 10 }, { hidden: 5 }, { containerHidden: true }]) {
    await assert.rejects(captureGridChallenge(fixture(options).frame), /grade estável de nove imagens/);
  }
});

test('rejeita bbox ausente, não finito, negativo ou sem área', async () => {
  const invalid = [null];
  for (const key of ['x', 'y', 'width', 'height']) {
    for (const value of [NaN, Infinity, -Infinity, undefined, '20', -1]) {
      invalid.push({ x: 0, y: 0, width: 20, height: 20, [key]: value });
    }
  }
  invalid.push({ x: 0, y: 0, width: 0, height: 20 }, { x: 0, y: 0, width: 20, height: 0 });
  for (const badBox of invalid) {
    await assert.rejects(captureGridChallenge(fixture({ badBox }).frame), /grade estável de nove imagens/);
  }
});

test('rejeita conteúdo alterado, tiles substituídos e geometria em movimento', async () => {
  for (const options of [{ changed: true }, { detached: true }, { moved: true }]) {
    await assert.rejects(captureGridChallenge(fixture(options).frame), /grade estável de nove imagens/);
  }
});

test('sanitiza falhas do browser e libera todos os handles', async () => {
  const f = fixture({ failTile: 4 });
  await assert.rejects(captureGridChallenge(f.frame), error => {
    assert.equal(error.message, 'Não foi possível capturar uma grade estável de nove imagens');
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(f.calls.filter(call => 'disposed' in call).length, 9);
});
