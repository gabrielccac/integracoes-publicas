import sharp from 'sharp';
import { z } from 'zod';
import { unsupportedReasons } from './action-reasons.js';
export { locateSceneAction } from './scene-vision.js';

const coordinate = z.number().finite().gt(0).lt(1000);
const pointSchema = z.object({ x: coordinate, y: coordinate }).strict();
const resultSchema = z.object({
  points: z.array(pointSchema).min(1).max(12)
}).strict();
const actionResultSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('click'),
    points: z.array(pointSchema).min(1).max(12).refine(points => points.every((point, index) =>
      points.slice(0, index).every(previous => Math.hypot(point.x - previous.x, point.y - previous.y) > 4)))
  }).strict(),
  z.object({
    action: z.literal('drag'),
    from: pointSchema,
    to: pointSchema
  }).strict().refine(({ from, to }) => from.x !== to.x || from.y !== to.y),
  z.object({
    action: z.literal('unsupported'),
    unsupported_reason: z.enum(unsupportedReasons).optional()
  }).strict()
]);
const gridResultSchema = z.object({
  tiles: z.array(z.number().int().min(1).max(9)).min(1).max(9)
    .refine(tiles => new Set(tiles).size === tiles.length)
}).strict();
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const instructionHint = options => {
  const text = typeof options?.instructionText === 'string' ? options.instructionText.trim().slice(0, 120) : '';
  return text ? ` A instrução foi transcrita do DOM e é a fonte autoritativa da quantidade e do tipo de ação: "${text}".` : '';
};

export async function locateChallengePoints(image, options = {}) {
  return requestVision([image], 'A imagem inteira inclui a instrução do desafio, uma área de opções e um guia lateral. Leia a instrução e interprete a quantidade indicada pelo guia para identificar as opções alvo. Retorne somente os centros das opções alvo na área de opções, nunca o próprio guia, o cabeçalho ou botões. Use coordenadas relativas à imagem inteira, normalizadas de 0 a 1000 nos eixos x (esquerda para direita) e y (cima para baixo), não índices de tiles3x3. Retorne apenas JSON no formato {"points":[{"x":123,"y":456}]}, com 1 a 12 pontos, números finitos estritamente entre 0 e 1000 e sem outros campos ou texto.' + instructionHint(options), resultSchema, { ...options, upscale: true });
}

export async function locateChallengeAction(image, options = {}) {
  return requestVision([image], 'A imagem é o recorte completo do desafio visual, incluindo sua instrução. Leia a instrução no próprio recorte para distinguir seleção por clique, multiseleção por cliques e arrasto. Quando a instrução pedir N formas iguais, compare as formas entre os próprios candidatos para identificar o grupo de N objetos distintos; isso não pressupõe uma referência externa. Use um guia ou uma referência externa apenas quando a instrução pedir essa comparação. Para seleção ou multiseleção, retorne {"action":"click","points":[{"x":123,"y":456}]} com os centros de todas as opções alvo, no interior central de cada silhueta, de 1 a 12 pontos separados por mais de 4 unidades normalizadas. Não clique no guia, na referência, no cabeçalho ou em botões de confirmar, verificar ou atualizar. Para um único arrasto explicitamente solicitado, retorne {"action":"drag","from":{"x":123,"y":456},"to":{"x":789,"y":654}}, com a origem no objeto a arrastar e o destino solicitado, distintos entre si. Todas as coordenadas são relativas ao recorte inteiro, incluindo o cabeçalho, e normalizadas de 0 a 1000, x da esquerda para a direita e y de cima para baixo; use apenas números finitos estritamente entre 0 e 1000, nunca pixels nem índices de tiles. Não remova o cabeçalho do sistema de coordenadas nem aplique deslocamentos ou compensações ad-hoc. Se a instrução estiver ausente, ilegível ou ambígua, se não for possível identificar os alvos com segurança, ou se o formato exigir outra ação (como digitação, áudio ou múltiplos arrastos), retorne {"action":"unsupported"} SEM coordenadas. Nessa resposta, você pode acrescentar somente o campo opcional "unsupported_reason", usando exatamente um dos valores: "instruction_missing" para instrução ausente, "instruction_unreadable" para instrução ilegível, "instruction_ambiguous" para instrução ambígua, "targets_uncertain" para alvos incertos ou "gesture_not_supported" para ação não suportada. A resposta antiga sem esse campo continua válida. Não forneça justificativa em texto livre. Abstenha-se quando não houver segurança; não force uma seleção. Não invente ação nem converta outros formatos em cliques ou arrasto. Retorne SOMENTE um dos três objetos JSON descritos, sem campos adicionais ou texto.' + instructionHint(options), actionResultSchema, {
    ...options,
    upscale: true,
    model: options.model || 'meta/muse-spark-1.3-contributor'
  });
}

export async function locateGridTiles({ image, tiles } = {}, options = {}) {
  if (!Array.isArray(tiles) || tiles.length !== 9) {
    throw new Error('Informe exatamente nove imagens PNG candidatas para a grade 3x3.');
  }
  return requestVision([image, ...tiles], 'A primeira imagem é a captura completa do desafio, incluindo instrução, referência e grade 3x3. Leia a instrução e use a referência para classificar os candidatos. As próximas nove imagens são os candidatos numerados de 1 a 9, na ordem row-major: da esquerda para a direita e de cima para baixo (1, 2, 3 na primeira linha; 4, 5, 6 na segunda; 7, 8, 9 na terceira). Selecione todos os candidatos que correspondem à instrução e à referência. Retorne SOMENTE JSON no formato {"tiles":[1,3]}, com 1 a 9 índices inteiros distintos entre 1 e 9. Não retorne coordenadas, campos adicionais ou texto.', gridResultSchema, options);
}

export async function requestVision(images, instruction, schema, {
  apiKey = process.env.OPENROUTER_API_KEY,
  model = process.env.TSE_VISION_MODEL || 'meta/muse-spark-1.3-contributor',
  fetchImpl = fetch,
  signal,
  telemetry,
  temperature = Number(process.env.TSE_VISION_TEMPERATURE),
  upscale = false
} = {}) {
  if (images.some(image => !Buffer.isBuffer(image) || image.length > 10 * 1024 * 1024 ||
      !image.subarray(0, 8).equals(pngSignature))) {
    throw new Error('Informe uma imagem PNG de até 10 MiB com assinatura válida.');
  }
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('Configure OPENROUTER_API_KEY no ambiente do servidor.');
  }
  // O recorte do desafio tem cerca de 500x470. Dobrar a resolução antes de
  // enviar levou o acerto de 1 para 9 em cada 10 chamadas nos testes com
  // episódios reais, porque as figuras do hCaptcha são pequenas demais para o
  // modelo distinguir forma parecida. As coordenadas são normalizadas, então a
  // escala não muda o contrato da resposta.
  const prepared = upscale ? await Promise.all(images.map(async image => {
    try {
      const { width } = await sharp(image).metadata();
      if (!width || width >= 900) return image;
      return await sharp(image).resize({ width: Math.min(width * 2, 1600), kernel: 'lanczos3' }).png().toBuffer();
    } catch {
      // Tratamento de imagem é melhoria, não pré-requisito: se o decode falhar,
      // segue o recorte original em vez de perder a chamada.
      return image;
    }
  })) : images;
  const timeout = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
  const timer = setTimeout(() => timeout.abort(), 30000);
  const transportError = () => new Error(requestSignal.aborted
    ? requestSignal.reason === timeout.signal.reason && timeout.signal.aborted
      ? 'Tempo limite de 30 segundos excedido na consulta visual.'
      : 'Consulta visual cancelada.'
    : 'Falha de conexão com o serviço visual.');
  try {
    let response;
    try {
      requestSignal.throwIfAborted();
      response = await fetchImpl('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: requestSignal,
        body: JSON.stringify({
          model,
          max_tokens: 2000,
          reasoning: { effort: 'minimal' },
          ...(Number.isFinite(temperature) ? { temperature } : {}),
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: instruction },
              ...prepared.map(image => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${image.toString('base64')}` } }))
            ]
          }]
        })
      });
      requestSignal.throwIfAborted();
    } catch {
      throw transportError();
    }
    if (!response.ok) {
      telemetry?.event('vision.response', { vision_http: response.status });
      throw Object.assign(new Error('O serviço visual recusou a solicitação.'), { code: 'vision_http' });
    }
    telemetry?.event('vision.response', { vision_http: response.status });
    let envelope;
    try {
      envelope = await response.json();
      requestSignal.throwIfAborted();
    } catch {
      if (requestSignal.aborted) throw transportError();
      throw invalidResponse('vision_invalid_envelope');
    }
    const content = envelope?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw invalidResponse('vision_invalid_envelope');
    const result = extractJson(content.trim());
    if (result === undefined) throw invalidResponse('vision_invalid_json');
    try {
      return schema.parse(result);
    } catch {
      throw invalidResponse('vision_invalid_schema');
    }
  } catch (error) {
    if (!error.code) error.code = requestSignal.aborted ? (timeout.signal.aborted ? 'vision_timeout' : 'vision_cancelled') : /Resposta inválida/.test(error.message) ? 'vision_invalid' : 'vision_transport';
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Modelo de visão frequentemente embrulha o JSON em cerca de código, em prosa
// ou nos dois. Recusar tudo isso transforma resposta certa em falha do cliente,
// que era o caso de metade das chamadas nos testes com vários modelos.
const extractJson = text => {
  const attempts = [text];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fenced) attempts.push(fenced[1].trim());
  const start = text.indexOf('{');
  if (start >= 0) {
    let depth = 0;
    for (let index = start; index < text.length; index++) {
      if (text[index] === '{') depth++;
      else if (text[index] === '}' && --depth === 0) {
        attempts.push(text.slice(start, index + 1));
        break;
      }
    }
  }
  for (const attempt of attempts) {
    try {
      return JSON.parse(attempt);
    } catch {}
  }
  return undefined;
};

function invalidResponse(detailCode) {
  return Object.assign(new Error('Resposta inválida do serviço visual.'), { code: 'vision_invalid', detailCode });
}
