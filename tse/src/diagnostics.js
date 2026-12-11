import { constants } from 'node:fs';
import { mkdir, chmod, lstat, realpath, open, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { unsupportedReasons } from './action-reasons.js';

const stages = new Set(['capture', 'localization', 'id_selection', 'selection', 'pre_click', 'post_click', 'pre_drag', 'post_drag', 'submitted', 'provider', 'capture_failed', 'format_retry', 'error']);
const imageKeys = new Set(['challenge', 'before', 'after', 'submitted', ...Array.from({ length: 9 }, (_, i) => `tile${i + 1}`), ...Array.from({ length: 12 }, (_, i) => `object${i + 1}`)]);
const captureCodes = ['capture_grid_count', 'capture_grid_hidden', 'capture_grid_handles', 'capture_tile_hidden', 'capture_tile_box', 'capture_tile_moved', 'capture_grid_changed', 'capture_grid_replaced', 'capture_screenshot_timeout', 'capture_frame_detached', 'capture_browser_closed', 'capture_geometry_changed', 'capture_other'];
const point = maximum => z.object({ x: z.number().finite().min(0).max(maximum), y: z.number().finite().min(0).max(maximum) }).strict();
const sceneCoordinate = z.number().finite().gt(0).lt(1000);
const sceneObjects = z.array(z.object({
  id: z.number().int().min(1).max(12),
  role: z.enum(['candidate', 'source', 'destination']),
  box: z.object({ left: sceneCoordinate, top: sceneCoordinate, right: sceneCoordinate, bottom: sceneCoordinate }).strict()
    .refine(box => box.left < box.right && box.top < box.bottom)
}).strict()).min(1).max(12).refine(objects => objects.every((object, index) => object.id === index + 1));
const targetIds = z.array(z.object({ id: z.number().int().min(1).max(12), count: z.number().int().min(1).max(3) }).strict())
  .min(1).max(12).refine(targets => new Set(targets.map(target => target.id)).size === targets.length && targets.reduce((sum, target) => sum + target.count, 0) <= 24);
const fieldsSchema = z.object({
  action: z.enum(['click', 'drag', 'unsupported']).optional(),
  unsupported_reason: z.enum(unsupportedReasons).optional(),
  scene_mode: z.enum(['click', 'drag']).optional(),
  objects: sceneObjects.optional(),
  targets: targetIds.optional(),
  from_id: z.number().int().min(1).max(12).optional(),
  to_id: z.number().int().min(1).max(12).optional(),
  counts: z.array(z.number().int().min(1).max(3)).min(1).max(12).refine(counts => counts.reduce((sum, count) => sum + count, 0) <= 24).optional(),
  capture_box: z.object({ x: z.number().finite().min(0).max(100000), y: z.number().finite().min(0).max(100000), width: z.number().finite().gt(0).max(100000), height: z.number().finite().gt(0).max(100000) }).strict().optional(),
  from: point(1000).refine(p => p.x > 0 && p.x < 1000 && p.y > 0 && p.y < 1000).optional(),
  to: point(1000).refine(p => p.x > 0 && p.x < 1000 && p.y > 0 && p.y < 1000).optional(),
  drag: z.object({ from: point(100000), to: point(100000) }).strict().optional(),
  round: z.number().int().min(1).max(4).optional(),
  attempt: z.number().int().min(1).max(10).optional(),
  format: z.enum(['grade3x3', 'pontos_canvas']).optional(),
  capture_code: z.enum(captureCodes).optional(),
  provider_pass: z.boolean().optional(),
  provider_token_present: z.boolean().optional(),
  tiles: z.array(z.number().int().min(1).max(9)).min(1).max(9).refine(values => new Set(values).size === values.length).optional(),
  points: z.array(point(1000)).min(1).max(12).optional(),
  clicks: z.array(point(100000)).min(1).max(24).optional(),
  boxes: z.array(z.object({ x: z.number().finite().min(0).max(100000), y: z.number().finite().min(0).max(100000), width: z.number().finite().gt(0).max(100000), height: z.number().finite().gt(0).max(100000) }).strict()).min(1).max(9).optional(),
  selected_states: z.array(z.boolean().nullable()).length(9).optional(),
  instrucao: z.string().max(400).optional()
}).strict().refine(fields => fields.unsupported_reason === undefined || fields.action === 'unsupported')
  .refine(fields => fields.counts === undefined || fields.action === 'click' && fields.points?.length === fields.counts.length);
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const maximumBytes = 50 * 1024 * 1024;
const repository = fileURLToPath(new URL('../', import.meta.url));
const outside = (root, target) => {
  const relative = path.relative(root, target);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
};
const failure = code => Object.assign(new Error(code), { code });

export async function createChallengeRecorder(directory) {
  const started = performance.now();
  let indexPath;
  try {
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || !outside(repository, path.resolve(directory))) throw new Error();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if ((await lstat(directory)).isSymbolicLink() || !outside(await realpath(repository), await realpath(directory))) throw new Error();
    await chmod(directory, 0o700);
    indexPath = path.join(directory, 'index.jsonl');
    const handle = await open(indexPath, 'wx', 0o600);
    await handle.close();
  } catch {
    throw failure('diagnostic_write_failed');
  }

  let queue = Promise.resolve();
  let reservedRecords = 0;
  let reservedImages = 0;
  let reservedBytes = 0;
  let records = 0;
  let bytes = 0;
  let context = {};
  let failed;
  return {
    async record(stage, fields = {}, images = {}) {
      let safe;
      let entries;
      try {
        if (!stages.has(stage) || !images || typeof images !== 'object' || Array.isArray(images)) throw new Error();
        safe = fieldsSchema.parse(fields);
        if (stage === 'localization') {
          if (!safe.scene_mode || !safe.objects || (safe.scene_mode === 'click'
            ? !safe.objects.every(object => object.role === 'candidate')
            : safe.objects.filter(object => object.role === 'source').length !== 1 || !safe.objects.some(object => object.role === 'destination') || safe.objects.some(object => object.role === 'candidate'))) throw new Error();
        } else if (safe.scene_mode !== undefined || safe.objects !== undefined) throw new Error();
        if (stage === 'id_selection') {
          if (safe.action === 'click' ? !safe.targets || safe.from_id !== undefined || safe.to_id !== undefined
            : safe.action === 'drag' ? safe.from_id === undefined || safe.to_id === undefined || safe.from_id === safe.to_id || safe.targets !== undefined
            : safe.action !== 'unsupported' || safe.targets !== undefined || safe.from_id !== undefined || safe.to_id !== undefined) throw new Error();
        } else if (safe.targets !== undefined || safe.from_id !== undefined || safe.to_id !== undefined) throw new Error();
        if (stage === 'selection' && safe.action === 'drag' && (!safe.from || !safe.to)) throw new Error();
        if (['pre_drag', 'post_drag'].includes(stage) && (safe.action !== 'drag' || !safe.drag)) throw new Error();
        entries = Object.entries(images);
        if (entries.some(([key]) => key.startsWith('object') && stage !== 'localization') || stage === 'localization' &&
          (entries.length !== safe.objects.length || safe.objects.some(object => !Object.hasOwn(images, `object${object.id}`)))) throw new Error();
        if (entries.some(([key, image]) => !imageKeys.has(key) || !Buffer.isBuffer(image) || image.length > 10 * 1024 * 1024 || !image.subarray(0, 8).equals(pngSignature))) throw new Error();
      } catch {
        throw failure('diagnostic_write_failed');
      }
      const imageBytes = entries.reduce((sum, [, image]) => sum + image.length, 0);
      if (reservedRecords >= 256 || reservedImages + entries.length > 80 || reservedBytes + imageBytes > maximumBytes) throw failure('diagnostic_limit');
      reservedRecords++;
      reservedImages += entries.length;
      reservedBytes += imageBytes;
      entries = entries.map(([key, image]) => [key, Buffer.from(image)]);
      const task = queue.then(async () => {
        if (failed) throw failure(failed);
        const seq = records + 1;
        const metadata = stage === 'provider' ? { ...safe, ...context } : safe;
        const stored = {};
        for (const [key, image] of entries) {
          const dimensions = image.length >= 24 && image.subarray(12, 16).toString() === 'IHDR'
            ? { width: image.readUInt32BE(16), height: image.readUInt32BE(20) } : {};
          stored[key] = { file: `${String(seq).padStart(3, '0')}-${stage}-r${metadata.round || 0}-${key}.png`, bytes: image.length, sha256: createHash('sha256').update(image).digest('hex'), ...dimensions };
        }
        const line = JSON.stringify({ schema_version: 1, seq, timestamp: new Date().toISOString(), duration_ms: Math.round(performance.now() - started), stage, ...metadata, images: stored }) + '\n';
        const size = imageBytes + Buffer.byteLength(line);
        if (bytes + size > maximumBytes) throw failure('diagnostic_limit');
        const written = [];
        try {
          for (const [key, image] of entries) {
            const file = path.join(directory, stored[key].file);
            const handle = await open(file, 'wx', 0o600);
            written.push(file);
            try { await handle.writeFile(image); } finally { await handle.close(); }
          }
          const handle = await open(indexPath, constants.O_WRONLY | constants.O_APPEND | (constants.O_NOFOLLOW || 0));
          try { await handle.writeFile(line); } finally { await handle.close(); }
        } catch {
          failed = 'diagnostic_write_failed';
          await Promise.allSettled(written.map(file => unlink(file)));
          throw failure(failed);
        }
        bytes += size;
        records++;
        if (stage !== 'provider') {
          if (safe.round !== undefined) context.round = safe.round;
          if (safe.format !== undefined) context.format = safe.format;
        }
      });
      queue = task.catch(() => {});
      return task;
    }
  };
}
