import { mapPointsToViewport } from './coordinates.js';
import { unsupportedReasons } from './action-reasons.js';

const failure = code => Object.assign(new Error(code), { code });
const fields = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const point = value => fields(value, ['x', 'y']) && Number.isFinite(value.x) && Number.isFinite(value.y);

export function snapshotChallengeBox(box) {
  if (!box || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(box[key]))
    || box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0
    || box.x + box.width > 100000 || box.y + box.height > 100000) {
    throw failure('capture_geometry_changed');
  }
  return Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, box[key]]));
}

export function sameChallengeBox(before, after) {
  try {
    const current = snapshotChallengeBox(after);
    return ['x', 'y', 'width', 'height'].every(key => before[key] === current[key]);
  } catch {
    return false;
  }
}

export function validateChallengeAction(value) {
  try {
    if (value?.action === 'unsupported') {
      const hasReason = Object.hasOwn(value, 'unsupported_reason');
      if (!fields(value, hasReason ? ['action', 'unsupported_reason'] : ['action'])
        || hasReason && !unsupportedReasons.includes(value.unsupported_reason)) throw new Error();
      return { action: 'unsupported', ...(hasReason ? { unsupported_reason: value.unsupported_reason } : {}) };
    }
    if (value?.action === 'drag' && fields(value, ['action', 'from', 'to']) && point(value.from) && point(value.to)) {
      const [from] = mapPointsToViewport([value.from], { x: 0, y: 0, width: 1000, height: 1000 });
      const [to] = mapPointsToViewport([value.to], { x: 0, y: 0, width: 1000, height: 1000 });
      if (from.x === to.x && from.y === to.y) throw new Error();
      return { action: 'drag', from, to };
    }
    const hasCounts = value && Object.hasOwn(value, 'counts');
    const points = value?.action === 'click' && fields(value, hasCounts ? ['action', 'points', 'counts'] : ['action', 'points']) ? value.points : undefined;
    if (!Array.isArray(points) || !points.every(point)) throw new Error();
    if (hasCounts && (!Array.isArray(value.counts) || value.counts.length !== points.length
      || !Array.from(value.counts).every(count => Number.isInteger(count) && count >= 1 && count <= 3)
      || value.counts.reduce((sum, count) => sum + count, 0) > 24)) throw new Error();
    const normalized = mapPointsToViewport(points, { x: 0, y: 0, width: 1000, height: 1000 });
    return { action: 'click', points: normalized, ...(hasCounts ? { counts: [...value.counts] } : {}) };
  } catch {
    throw failure('captcha_action_invalid');
  }
}

export function mapChallengeAction(value, box) {
  const action = validateChallengeAction(value);
  const snapshot = snapshotChallengeBox(box);
  if (action.action === 'unsupported') return action;
  if (action.action === 'click') return { ...action, points: mapPointsToViewport(action.points, snapshot) };
  const [from] = mapPointsToViewport([action.from], snapshot);
  const [to] = mapPointsToViewport([action.to], snapshot);
  return { action: 'drag', from, to };
}

export async function dragPointer(page, drag, { cdp, signal } = {}) {
  if (!fields(drag, ['from', 'to']) || ![drag.from, drag.to].every(value => point(value)
    && value.x >= 0 && value.y >= 0 && value.x <= 100000 && value.y <= 100000)
    || drag.from.x === drag.to.x && drag.from.y === drag.to.y) throw failure('captcha_action_invalid');
  const from = { ...drag.from };
  const to = { ...drag.to };
  let position = from;
  let pressed = false;
  let firstError;
  const check = () => { if (signal?.aborted) throw failure('captcha_action_aborted'); };
  try {
    check();
    if (cdp) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...from, buttons: 0 });
    else await page.mouse.move(from.x, from.y);
    check();
    pressed = true;
    if (cdp) await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', buttons: 1, clickCount: 1 });
    else await page.mouse.down({ button: 'left' });
    for (let step = 1; step <= 12; step++) {
      check();
      position = { x: from.x + (to.x - from.x) * step / 12, y: from.y + (to.y - from.y) * step / 12 };
      if (cdp) {
        // O Chrome só responde um evento de mouse depois do ack do renderer,
        // que custa um frame (16,6 ms medidos). Esperar cada passo custava a
        // soma de doze frames por arrasto; aqui o evento é o mesmo, a única
        // espera é a do último, e o ritmo humano vem do timeout abaixo. Uma
        // falha de envio não é engolida: ela é guardada e relançada no fim.
        const sent = cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...position, button: 'left', buttons: 1 })
          .catch(error => { firstError ??= error; });
        if (step === 12) await sent;
      } else await page.mouse.move(position.x, position.y);
      check();
      await page.waitForTimeout(20);
    }
    if (firstError) throw firstError;
    check();
  } finally {
    if (pressed) {
      if (cdp) await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...position, button: 'left', buttons: 0, clickCount: 1 });
      else await page.mouse.up({ button: 'left' });
    }
  }
}
