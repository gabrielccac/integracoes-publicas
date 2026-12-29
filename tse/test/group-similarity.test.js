import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { closestGroup, groupSizeFromInstruction } from '../src/scene-vision.js';

const crop = (background, mark) => sharp({ create: { width: 120, height: 120, channels: 3, background } })
  .composite([{ input: Buffer.from(`<svg width="120" height="120"><rect x="20" y="20" width="80" height="80" fill="${mark}"/></svg>`), top: 0, left: 0 }])
  .png().toBuffer();

test('o tamanho do grupo sai da instrução, em português e em número', () => {
  assert.equal(groupSizeFromInstruction('Clique nas TRÊS formas iguais'), 3);
  assert.equal(groupSizeFromInstruction('Selecione as 3 imagens'), 3);
  assert.equal(groupSizeFromInstruction('Selecione as duas formas iguais'), 2);
  assert.equal(groupSizeFromInstruction('Clique nas quatro formas'), 4);
  assert.equal(groupSizeFromInstruction('Resolva o desafio'), undefined);
  assert.equal(groupSizeFromInstruction(undefined), undefined);
});

test('a similaridade escolhe o grupo de imagens iguais, ignorando as diferentes', async () => {
  const crops = [
    await crop('#557755', '#ffffff'),
    await crop('#775555', '#000000'),
    await crop('#557755', '#ffffff'),
    await crop('#555577', '#aaaaaa'),
    await crop('#557755', '#ffffff'),
  ];
  assert.deepEqual(await closestGroup(crops, 3), [0, 2, 4]);
  assert.deepEqual(await closestGroup(crops, 2), [0, 2]);
});
