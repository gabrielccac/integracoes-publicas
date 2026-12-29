import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapPointsToViewport } from '../src/coordinates.js';

const clip = { x: 0, y: 0, width: 1000, height: 1000 };

test('mapeia geometrias sintéticas preservando a ordem dos pontos', () => {
  assert.deepEqual(mapPointsToViewport([
    { x: 250, y: 750 }, { x: 500, y: 500 }, { x: 750, y: 250 }
  ], { x: 0, y: 0, width: 800, height: 400 }), [
    { x: 200, y: 300 }, { x: 400, y: 200 }, { x: 600, y: 100 }
  ]);
});

test('aplica o deslocamento do recorte em pixels CSS', () => {
  assert.deepEqual(mapPointsToViewport([{ x: 250, y: 750 }], {
    x: 120, y: 80, width: 800, height: 400
  }), [{ x: 320, y: 380 }]);
});

test('representa zoom e escalas apenas pelo bbox CSS', () => {
  for (const scale of [0.5, 1, 1.25, 2]) {
    assert.deepEqual(mapPointsToViewport([{ x: 250, y: 750 }], {
      x: 10, y: 20, width: 800 * scale, height: 400 * scale
    }), [{ x: 10 + 200 * scale, y: 20 + 300 * scale }]);
  }
});

test('preserva coordenadas fracionárias sem arredondar nem alterar entradas', () => {
  const points = Object.freeze([Object.freeze({ x: 123.5, y: 456.25 })]);
  const bounds = Object.freeze({ x: 0.25, y: 1.5, width: 250, height: 80 });
  assert.deepEqual(mapPointsToViewport(points, bounds), [{ x: 31.125, y: 38 }]);
});

test('aceita pontos próximos das bordas, mas estritamente internos', () => {
  const points = [{ x: 0.001, y: 0.001 }, { x: 999.999, y: 999.999 }];
  assert.deepEqual(mapPointsToViewport(points, clip), points);
});

test('exige um array com 1 a 12 pontos e rejeita posições vazias', () => {
  for (const points of [undefined, null, {}, 'points', [], new Array(1),
    Array.from({ length: 13 }, (_, i) => ({ x: 10 + i * 10, y: 500 }))]) {
    assert.throws(() => mapPointsToViewport(points, clip), TypeError);
  }
  const points = Array.from({ length: 12 }, (_, i) => ({ x: 10 + i * 10, y: 500 }));
  assert.deepEqual(mapPointsToViewport(points, clip), points);
});

test('rejeita pontos não finitos, não numéricos e fora dos limites abertos', () => {
  for (const value of [NaN, Infinity, -Infinity, '500', null, undefined, -1, 0, 1000, 1001]) {
    for (const axis of ['x', 'y']) {
      assert.throws(() => mapPointsToViewport([{ x: 500, y: 500, [axis]: value }], clip), TypeError);
    }
  }
  for (const point of [null, undefined, {}, 500]) {
    assert.throws(() => mapPointsToViewport([point], clip), TypeError);
  }
});

test('rejeita recortes ausentes e campos não finitos ou não numéricos', () => {
  for (const bounds of [null, undefined, {}]) {
    assert.throws(() => mapPointsToViewport([{ x: 500, y: 500 }], bounds), TypeError);
  }
  for (const field of ['x', 'y', 'width', 'height']) {
    for (const value of [NaN, Infinity, -Infinity, '100', null, undefined]) {
      assert.throws(() => mapPointsToViewport([{ x: 500, y: 500 }], {
        ...clip, [field]: value
      }), TypeError);
    }
  }
});

test('exige origem não negativa e dimensões estritamente positivas', () => {
  for (const field of ['x', 'y', 'width', 'height']) {
    assert.throws(() => mapPointsToViewport([{ x: 500, y: 500 }], {
      ...clip, [field]: -1
    }), TypeError);
  }
  for (const field of ['width', 'height']) {
    assert.throws(() => mapPointsToViewport([{ x: 500, y: 500 }], {
      ...clip, [field]: 0
    }), TypeError);
  }
});

test('rejeita duplicatas exatas e distâncias euclidianas menores ou iguais a 4', () => {
  for (const point of [{ x: 100, y: 100 }, { x: 104, y: 100 },
    { x: 100, y: 104 }, { x: 102, y: 103 }]) {
    assert.throws(() => mapPointsToViewport([
      { x: 100, y: 100 }, { x: 800, y: 800 }, point
    ], clip), RangeError);
  }
});

test('aceita distância maior que 4 mesmo se a escala CSS aproximar os pontos', () => {
  assert.deepEqual(mapPointsToViewport([
    { x: 100, y: 100 }, { x: 103, y: 103 }, { x: 200, y: 204.001 }
  ], { x: 0, y: 0, width: 1, height: 1 }), [
    { x: 0.1, y: 0.1 }, { x: 0.103, y: 0.103 }, { x: 0.2, y: 204.001 / 1000 }
  ]);
});
