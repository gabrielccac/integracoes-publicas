import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureGridChallenge } from '../src/grid.js';

const publicMessage = 'Não foi possível capturar uma grade estável de nove imagens';
const privateDetails = 'private browser URL token and response details';

function fixture(options = {}) {
  const disposed = [];
  const image = Buffer.from('synthetic grid');
  let containerChecks = 0;
  let containerShots = 0;
  const handles = Array.from({ length: options.handleCount ?? 9 }, (_, index) => {
    let checks = 0;
    let boxes = 0;
    return {
      isConnected: true,
      isVisible: async () => {
        checks++;
        return !(index === 0 && (options.tileHidden || options.tileHiddenAfter && checks > 1));
      },
      boundingBox: async () => {
        boxes++;
        if (index === 0 && (options.badBox || options.badBoxAfter && boxes > 1)) return null;
        return { x: index * 20 + (options.moved && boxes > 1 ? 1 : 0), y: 0, width: 20, height: 20 };
      },
      screenshot: async () => {
        if (index === 0 && options.tileError) throw options.tileError;
        return options.invalidTile && index === 0 ? 'not a buffer' : Buffer.from(`synthetic tile ${index}`);
      },
      dispose: () => {
        disposed.push(index);
        if (options.disposeThrow && index === 0) throw new Error(privateDetails);
        return options.disposeReject && index === 1 ? Promise.reject(new Error(privateDetails)) : Promise.resolve();
      }
    };
  });
  const container = {
    isVisible: async () => {
      containerChecks++;
      return !(options.containerHidden || options.containerHiddenAfter && containerChecks > 1);
    },
    screenshot: async () => {
      containerShots++;
      if (options.containerError && containerShots === (options.errorShot ?? 1)) throw options.containerError;
      if (options.invalidImage) return null;
      return options.changed && containerShots > 1 ? Buffer.from('synthetic changed grid') : image;
    }
  };
  const grid = {
    count: async () => {
      if (options.countError) throw options.countError;
      return options.count ?? 9;
    },
    elementHandles: async () => handles,
    evaluateAll: async (fn, originals) => fn(options.replaced ? [...handles.slice(0, 8), { isConnected: true }] : handles, originals)
  };
  return {
    disposed, handles,
    frame: { locator: selector => selector === '.task-grid .task' ? grid : { first: () => container } }
  };
}

async function rejectsWithCode(options, code, handleCount = 9) {
  const f = fixture(options);
  await assert.rejects(captureGridChallenge(f.frame), error => {
    assert.equal(error.message, publicMessage);
    assert.equal(error.cause, undefined);
    assert.equal(error.code, code);
    assert.equal(error.stack.includes(privateDetails), false);
    assert.deepEqual(Object.keys(error), ['code']);
    return true;
  });
  assert.deepEqual(f.disposed, Array.from({ length: handleCount }, (_, index) => index));
}

test('classifica cada condição de estabilidade sem perder a liberação dos handles', async t => {
  const cases = [
    ['capture_grid_count', { count: 8 }, 0],
    ['capture_grid_hidden', { containerHidden: true }, 0],
    ['capture_grid_handles', { handleCount: 8 }, 8],
    ['capture_tile_hidden', { tileHidden: true }, 9],
    ['capture_tile_box', { badBox: true }, 9],
    ['capture_tile_moved', { moved: true }, 9],
    ['capture_grid_changed', { changed: true }, 9],
    ['capture_grid_replaced', { replaced: true }, 9]
  ];
  for (const [code, options, handleCount] of cases) {
    await t.test(code, () => rejectsWithCode(options, code, handleCount));
  }
});

test('classifica timeout de screenshot, frame removido, browser fechado e falha desconhecida', async t => {
  const timeout = new Error(`locator.screenshot: Timeout 10000ms exceeded. ${privateDetails}`);
  timeout.name = 'TimeoutError';
  const cases = [
    ['capture_screenshot_timeout', { tileError: timeout }],
    ['capture_screenshot_timeout', { containerError: timeout, errorShot: 2 }],
    ['capture_frame_detached', { containerError: new Error(`Frame was detached: ${privateDetails}`) }],
    ['capture_frame_detached', { tileError: new Error(`Execution context was destroyed because frame has been detached: ${privateDetails}`) }],
    ['capture_grid_replaced', { tileError: new Error(`ElementHandle.screenshot: Element is not attached to the DOM: ${privateDetails}`) }],
    ['capture_browser_closed', { tileError: new Error(`Target page, context or browser has been closed: ${privateDetails}`) }],
    ['capture_browser_closed', { containerError: new Error(`Target closed: ${privateDetails}`) }],
    ['capture_other', { tileError: new Error(privateDetails) }],
    ['capture_other', { invalidImage: true }],
    ['capture_other', { invalidTile: true }]
  ];
  for (const [code, options] of cases) await t.test(code, () => rejectsWithCode(options, code));
});

test('timeout fora de screenshot não é classificado como timeout de screenshot', async () => {
  const error = new Error(privateDetails);
  error.name = 'TimeoutError';
  await rejectsWithCode({ countError: error }, 'capture_other', 0);
});

test('mantém checks posteriores à captura para visibilidade e bbox', async () => {
  await rejectsWithCode({ tileHiddenAfter: true }, 'capture_tile_hidden');
  await rejectsWithCode({ containerHiddenAfter: true }, 'capture_grid_hidden');
  await rejectsWithCode({ badBoxAfter: true }, 'capture_tile_box');
});

test('falha síncrona ou assíncrona em dispose não impede liberar os outros handles', async () => {
  const f = fixture({ disposeThrow: true, disposeReject: true });
  assert.equal((await captureGridChallenge(f.frame)).tiles.length, 9);
  assert.deepEqual(f.disposed, Array.from({ length: 9 }, (_, index) => index));
  await rejectsWithCode({ tileHidden: true, disposeThrow: true, disposeReject: true }, 'capture_tile_hidden');
});

test('código arbitrário de exceção externa não atravessa a fronteira de privacidade', async () => {
  const error = new Error(privateDetails);
  error.code = privateDetails;
  await rejectsWithCode({ tileError: error }, 'capture_other');
});
