import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { cropSceneObjects } from '../src/scene-images.js';

const png = (width = 100, height = 50) => sharp({
  create: { width, height, channels: 3, background: '#2468ac' }
}).png().toBuffer();
const object = (left = 0.001, top = 0.001, right = 999.999, bottom = 999.999) => ({
  box: { left, top, right, bottom }
});
const invalid = { code: 'vision_invalid', detailCode: 'vision_invalid_schema' };

test('recorta limites abertos do PNG original e amplia até 256 preservando aspecto', async () => {
  const image = await png();
  const original = Buffer.from(image);
  const crops = await cropSceneObjects(image, [object(), object(1, 1, 490, 999), object(999.9, 999.9, 999.99, 999.99)]);
  assert.deepEqual(image, original);
  assert.equal(crops.length, 3);
  const metadata = await Promise.all(crops.map(crop => sharp(crop).metadata()));
  assert.deepEqual(metadata.map(({ format, width, height }) => ({ format, width, height })), [
    { format: 'png', width: 256, height: 128 },
    { format: 'png', width: 251, height: 256 },
    { format: 'png', width: 256, height: 256 }
  ]);
  const { data } = await sharp(crops[0]).raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([...data.subarray(0, 3)], [36, 104, 172]);
});

test('mantém ordem dos recortes e usa pixels das caixas correspondentes', async () => {
  const image = await sharp({ create: { width: 20, height: 10, channels: 3, background: 'red' } })
    .composite([{ input: await sharp({ create: { width: 10, height: 10, channels: 3, background: 'blue' } }).png().toBuffer(), left: 10, top: 0 }])
    .png().toBuffer();
  const crops = await cropSceneObjects(image, [object(510, 1, 999, 999), object(1, 1, 490, 999)]);
  assert.deepEqual(await Promise.all(crops.map(async crop => [...(await sharp(crop).removeAlpha().raw().toBuffer()).subarray(0, 3)])), [
    [0, 0, 255], [255, 0, 0]
  ]);
  assert.equal((await sharp((await cropSceneObjects(await png(1, 1), [object()]))[0]).metadata()).width, 256);
});

test('rejeita PNG inválido, truncado, tipo errado, tamanho e dimensões excessivas sem dados brutos', async () => {
  const image = await png();
  const oversizedDimensions = Buffer.from(image);
  oversizedDimensions.writeUInt32BE(100000, 16);
  const zeroDimensions = Buffer.from(image);
  zeroDimensions.writeUInt32BE(0, 20);
  const jpeg = await sharp(image).jpeg().toBuffer();
  for (const input of [null, 'private-image', new Uint8Array(image), Buffer.alloc(0), jpeg,
    image.subarray(0, 24), image.subarray(0, image.length - 20), Buffer.alloc(10 * 1024 * 1024 + 1),
    oversizedDimensions, zeroDimensions]) {
    await assert.rejects(cropSceneObjects(input, [object()]), invalid);
  }
});

test('rejeita caixas fora dos limites, sem área, não finitas e quantidade inválida', async () => {
  const image = await png();
  for (const objects of [null, [], Array(13).fill(object()), [null], [{}], [object(0)], [object(1, 0)],
    [object(1, 1, 1000)], [object(1, 1, 999, 1000)], [object(-1)], [object(500, 1, 500)],
    [object(600, 1, 500)], [object(1, 500, 999, 400)], [object(NaN)], [object(Infinity)], [object('1')]]) {
    await assert.rejects(cropSceneObjects(image, objects), invalid);
  }
  assert.equal((await cropSceneObjects(image, Array(12).fill(object()))).length, 12);
});

test('abort anterior ou durante metadados interrompe sem expor motivo', async () => {
  const controller = new AbortController();
  controller.abort(new Error('private-abort'));
  await assert.rejects(cropSceneObjects(await png(), [object()], { signal: controller.signal }), {
    code: 'vision_cancelled', message: 'Consulta visual cancelada.'
  });
  const during = new AbortController();
  const pending = cropSceneObjects(await png(), [object()], { signal: during.signal });
  during.abort(new Error('private-abort'));
  await assert.rejects(pending, { code: 'vision_cancelled', message: 'Consulta visual cancelada.' });
});

test('limite de 16M pixels é aplicado a PNG comprimido válido antes de decodificar recortes', async () => {
  const maximum = await png(4096, 4096);
  assert.ok(maximum.length < 10 * 1024 * 1024);
  const crops = await cropSceneObjects(maximum, [object()]);
  assert.equal((await sharp(crops[0]).metadata()).width, 256);
  const oversized = await png(4097, 4096);
  assert.ok(oversized.length < 10 * 1024 * 1024);
  await assert.rejects(cropSceneObjects(oversized, [object()]), invalid);
});
