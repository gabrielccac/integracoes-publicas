import sharp from 'sharp';
import { z } from 'zod';
import { requestVision } from './vision.js';
import { unsupportedReasons } from './action-reasons.js';
import { cropSceneObjects } from './scene-images.js';

const coordinate = z.number().finite().gt(0).lt(1000);
const boxSchema = z.object({
  left: coordinate, top: coordinate, right: coordinate, bottom: coordinate
}).strict().refine(box => box.left < box.right && box.top < box.bottom);
const objectSchema = z.object({
  role: z.enum(['candidate', 'source', 'destination']), box: boxSchema
}).strict();
const sceneSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('click'),
    objects: z.array(objectSchema).min(1).max(12).refine(objects => objects.every(object => object.role === 'candidate'))
  }).strict(),
  z.object({
    mode: z.literal('drag'),
    objects: z.array(objectSchema).min(2).max(12).refine(objects =>
      objects.filter(object => object.role === 'source').length === 1 &&
      objects.some(object => object.role === 'destination') &&
      objects.every(object => object.role !== 'candidate'))
  }).strict(),
  z.object({ mode: z.literal('unsupported'), unsupported_reason: z.enum(unsupportedReasons).optional() }).strict()
]);
const idSchema = z.number().int().min(1).max(12);
const decisionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('click'),
    targets: z.array(z.object({ id: idSchema, count: z.number().int().min(1).max(3) }).strict()).min(1).max(12)
      .refine(targets => new Set(targets.map(target => target.id)).size === targets.length &&
        targets.reduce((sum, target) => sum + target.count, 0) <= 24)
  }).strict(),
  z.object({ action: z.literal('drag'), from_id: idSchema, to_id: idSchema }).strict(),
  z.object({ action: z.literal('unsupported'), unsupported_reason: z.enum(unsupportedReasons).optional() }).strict()
]);
const reasons = unsupportedReasons.map(reason => `"${reason}"`).join(', ');
const instructionHint = options => {
  const text = typeof options?.instructionText === 'string' ? options.instructionText.trim().slice(0, 120) : '';
  return text ? ` Instrução transcrita do DOM, fonte autoritativa da quantidade e do gesto: "${text}".` : '';
};
const localizePrompt = `A imagem contém somente o CAPTCHA completo, incluindo a instrução. Leia a instrução para distinguir cliques e um único arrasto. Localize TODOS os objetos candidatos, sem escolher ainda os alvos. Para clique, retorne {"mode":"click","objects":[{"role":"candidate","box":{"left":100,"top":200,"right":300,"bottom":400}}]}. Inclua cada objeto candidato uma vez. Para arrasto, use "mode":"drag", exatamente um objeto com role "source" e pelo menos um "destination"; não inclua candidates. As caixas devem envolver cada objeto inteiro, com área positiva e coordenadas relativas à imagem inteira (incluindo cabeçalho), normalizadas estritamente entre 0 e 1000. Retorne de 1 a 12 objetos (no mínimo 2 para arrasto), SEM IDs. Se houver mais de 12 candidatos, não omita nem trunque objetos: abstenha-se retornando unsupported com targets_uncertain. Não inclua guia, referência, cabeçalho ou botões como candidatos. Se a instrução ou os objetos não forem identificáveis com segurança, ou se a ação exigir digitação, áudio ou múltiplos arrastos, retorne {"mode":"unsupported"}, opcionalmente com "unsupported_reason" usando somente: ${reasons}. Retorne SOMENTE JSON, sem texto ou campos extras.`;

const GROUP_WORDS = [[/\b(?:tr[eê]s|3)\b/i, 3], [/\b(?:duas|dois|2)\b/i, 2], [/\b(?:quatro|4)\b/i, 4], [/\b(?:cinco|5)\b/i, 5]];

export function groupSizeFromInstruction(text) {
  const value = String(text || '');
  for (const [pattern, size] of GROUP_WORDS) if (pattern.test(value)) return size;
  return undefined;
}

const cropSignature = async crop => (await sharp(crop).resize(24, 24, { fit: 'fill' }).grayscale().raw().toBuffer());

export async function closestGroup(crops, size) {
  const signatures = await Promise.all(crops.map(cropSignature));
  const distance = (a, b) => {
    let sum = 0;
    for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
    return sum / a.length;
  };
  const indexes = signatures.map((_, index) => index);
  let best;
  const choose = (start, picked) => {
    if (picked.length === size) {
      let total = 0;
      for (let i = 0; i < picked.length; i++) for (let j = i + 1; j < picked.length; j++) total += distance(signatures[picked[i]], signatures[picked[j]]);
      if (!best || total < best.total) best = { total, picked: [...picked] };
      return;
    }
    for (let i = start; i < indexes.length; i++) {
      picked.push(indexes[i]);
      choose(i + 1, picked);
      picked.pop();
    }
  };
  choose(0, []);
  return best?.picked;
}

const invalid = () => Object.assign(new Error('Resposta inválida do serviço visual.'), {
  code: 'vision_invalid', detailCode: 'vision_invalid_schema'
});
const checkAbort = signal => {
  if (signal?.aborted) throw Object.assign(new Error('Consulta visual cancelada.'), { code: 'vision_cancelled' });
};
const center = ({ box }) => ({ x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 });
const stageOptions = (options, stage) => ({
  ...options,
  model: 'meta/muse-spark-1.3-contributor',
  telemetry: options.telemetry && {
    event(name, fields) {
      return options.telemetry.event(name, name === 'vision.response' ? { ...fields, vision_stage: stage } : fields);
    }
  }
});

export async function locateSceneAction(image, options = {}) {
  checkAbort(options.signal);
  const localized = await requestVision([image], localizePrompt + instructionHint(options), sceneSchema, stageOptions(options, 'localize'));
  checkAbort(options.signal);
  if (localized.mode === 'unsupported') {
    return localized.unsupported_reason === undefined ? { action: 'unsupported' }
      : { action: 'unsupported', unsupported_reason: localized.unsupported_reason };
  }
  const scene = {
    mode: localized.mode,
    objects: localized.objects.map((object, index) => ({ id: index + 1, role: object.role, box: { ...object.box } }))
  };
  if (scene.mode === 'click') {
    const points = scene.objects.map(center);
    if (points.some((point, index) => points.slice(0, index).some(previous =>
      Math.hypot(point.x - previous.x, point.y - previous.y) <= 4))) throw invalid();
  } else {
    const from = center(scene.objects.find(object => object.role === 'source'));
    if (scene.objects.filter(object => object.role === 'destination').map(center)
      .some(to => from.x === to.x && from.y === to.y)) throw invalid();
  }
  const crops = await cropSceneObjects(image, scene.objects, { signal: options.signal });
  checkAbort(options.signal);
  if (image.length + crops.reduce((total, crop) => total + crop.length, 0) > 10 * 1024 * 1024) throw invalid();
  await options.onScene?.(structuredClone(scene), crops.map(crop => Buffer.from(crop)));
  checkAbort(options.signal);
  const prompt = `A primeira imagem é o CAPTCHA completo com sua instrução; as imagens seguintes são recortes ampliados dos objetos, na ordem da lista abaixo. Leia a instrução no original e compare as formas entre os candidatos; quando pedir N formas iguais, encontre o grupo de N objetos distintos. Use guia ou referência externa apenas quando solicitado. Modo: ${scene.mode}. Objetos (cada imagem após o original corresponde a uma linha):\n${scene.objects.map(object => `ID ${object.id}: role ${object.role}`).join('\n')}\nPara cliques, selecione somente IDs candidate e retorne {"action":"click","targets":[{"id":1,"count":1}]}. Cada ID deve ser único, count deve ser inteiro de 1 a 3 (número de cliques solicitado naquele objeto), soma máxima 24. Para um arrasto, retorne {"action":"drag","from_id":1,"to_id":2}, de source para destination. Use somente IDs da lista e a ação do modo indicado, nunca coordenadas. Se não houver decisão segura, retorne {"action":"unsupported"}, opcionalmente com "unsupported_reason" usando somente: ${reasons}. Retorne SOMENTE JSON sem campos extras.${instructionHint(options)}`;
  await options.reserveCall?.();
  checkAbort(options.signal);
  const decision = await requestVision([image, ...crops], prompt, decisionSchema, stageOptions(options, 'select'));
  checkAbort(options.signal);
  let action;
  if (decision.action === 'unsupported') {
    // Abstenção não precisa ser o fim: os recortes já estão em mãos e, quando a
    // instrução pede N iguais, o grupo mais coeso por similaridade de imagem é
    // uma resposta determinística — sem chamada extra de modelo.
    const size = scene.mode === 'click' ? groupSizeFromInstruction(options.instructionText) : undefined;
    const candidates = scene.objects.filter(object => object.role === 'candidate');
    let fallback;
    if (size && candidates.length > size && candidates.length <= 12) {
      const picked = await closestGroup(candidates.map((object, index) => crops[index]), size);
      if (picked) fallback = picked;
    }
    if (fallback) {
      const points = fallback.map(index => center(candidates[index]));
      action = { action: 'click', points };
      options.telemetry?.event('captcha.action', { phase: 'captcha', action: 'click', round: undefined });
    } else action = decision;
  } else if (decision.action === 'click' && scene.mode === 'click') {
    const selected = decision.targets.map(target => scene.objects.find(object => object.id === target.id && object.role === 'candidate'));
    if (selected.some(object => !object)) throw invalid();
    const points = selected.map(center);
    if (new Set(points.map(point => `${point.x},${point.y}`)).size !== points.length) throw invalid();
    action = { action: 'click', points };
    const counts = decision.targets.map(target => target.count);
    if (counts.some(count => count > 1)) action.counts = counts;
  } else if (decision.action === 'drag' && scene.mode === 'drag') {
    const from = scene.objects.find(object => object.id === decision.from_id && object.role === 'source');
    const to = scene.objects.find(object => object.id === decision.to_id && object.role === 'destination');
    if (!from || !to) throw invalid();
    action = { action: 'drag', from: center(from), to: center(to) };
    if (action.from.x === action.to.x && action.from.y === action.to.y) throw invalid();
  } else {
    throw invalid();
  }
  await options.onDecision?.(structuredClone(decision));
  checkAbort(options.signal);
  return action;
}
