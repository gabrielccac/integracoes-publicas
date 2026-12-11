import sharp from 'sharp';

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalid = () => Object.assign(new Error('Resposta inválida do serviço visual.'), {
  code: 'vision_invalid', detailCode: 'vision_invalid_schema'
});
const checkAbort = signal => {
  if (signal?.aborted) throw Object.assign(new Error('Consulta visual cancelada.'), { code: 'vision_cancelled' });
};

export async function cropSceneObjects(image, objects, { signal } = {}) {
  checkAbort(signal);
  try {
    if (!Buffer.isBuffer(image) || image.length > 10 * 1024 * 1024 ||
        !image.subarray(0, 8).equals(pngSignature) || !Array.isArray(objects) ||
        objects.length < 1 || objects.length > 12) throw invalid();
    const input = sharp(image, { limitInputPixels: 16 * 1024 * 1024, failOn: 'warning' });
    const { format, width, height, pages } = await input.metadata();
    checkAbort(signal);
    if (format !== 'png' || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width <= 0 || height <= 0 || (pages !== undefined && pages !== 1)) throw invalid();
    const crops = [];
    for (const object of objects) {
      checkAbort(signal);
      const box = object?.box;
      if (!box || !['left', 'top', 'right', 'bottom'].every(key =>
        Number.isFinite(box[key]) && box[key] > 0 && box[key] < 1000) ||
        box.left >= box.right || box.top >= box.bottom) throw invalid();
      const left = Math.max(0, Math.min(width - 1, Math.floor(box.left * width / 1000)));
      const top = Math.max(0, Math.min(height - 1, Math.floor(box.top * height / 1000)));
      const right = Math.max(left + 1, Math.min(width, Math.ceil(box.right * width / 1000)));
      const bottom = Math.max(top + 1, Math.min(height, Math.ceil(box.bottom * height / 1000)));
      crops.push(await input.clone().extract({ left, top, width: right - left, height: bottom - top })
        .resize({ width: 256, height: 256, fit: 'inside' }).png().toBuffer());
    }
    checkAbort(signal);
    return crops;
  } catch {
    checkAbort(signal);
    throw invalid();
  }
}
