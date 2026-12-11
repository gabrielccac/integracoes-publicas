import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { locateChallengePoints } from '../src/vision.js';

// O desafio chega como um recorte pequeno (cerca de 500x470) com instrução,
// área de opções e guia lateral. Aqui a mesma chamada é repetida com o recorte
// cru, ampliado e com grade de coordenadas, para medir se tratamento de imagem
// muda o acerto antes de mexer no código de produção.
const episodes = [
  'C:/Users/Gabriel/.capy/work/tse-diag/matrix/01-points/1220e013-5b50-44a8-8d5b-cd77c79b2eb6',
  'C:/Users/Gabriel/.capy/work/tse-diag/matrix/02-points/f767cb1d-a21d-4a1c-b868-4d232cffc5b3'
];
const samples = Number(process.env.AB_SAMPLES || 6);
const model = process.env.AB_MODEL || 'meta/muse-spark-1.3-contributor';
const tolerance = 60;

const read = dir => {
  const rows = readFileSync(join(dir, 'index.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const provider = rows.filter(row => row.stage === 'provider').at(-1);
  const round = provider?.provider_pass === true ? provider.round : undefined;
  const capture = rows.find(row => row.stage === 'capture' && row.images?.challenge && row.round === round);
  const selection = rows.find(row => row.stage === 'selection' && row.round === round);
  return {
    dir,
    image: readFileSync(join(dir, capture.images.challenge.file)),
    instrucao: capture.instrucao,
    gabarito: selection?.points
  };
};

const upscale = image => sharp(image).resize({ width: 1002, kernel: 'lanczos3' }).png().toBuffer();

const withGrid = async image => {
  const big = await sharp(image).resize({ width: 1002, kernel: 'lanczos3' }).toBuffer();
  const { width, height } = await sharp(big).metadata();
  const lines = [];
  for (let step = 1; step < 10; step++) {
    const x = Math.round((width * step) / 10);
    const y = Math.round((height * step) / 10);
    lines.push(`<line x1="${x}" y1="0" x2="${x}" y2="${height}" stroke="#ff00ff" stroke-width="1" stroke-opacity="0.35"/>`);
    lines.push(`<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="#ff00ff" stroke-width="1" stroke-opacity="0.35"/>`);
  }
  return sharp(big)
    .composite([{ input: Buffer.from(`<svg width="${width}" height="${height}">${lines.join('')}</svg>`) }])
    .png().toBuffer();
};

const variants = {
  cru: image => image,
  ampliado2x: upscale,
  ampliado_com_grade: withGrid
};

const nearest = (point, labelled) => Math.min(...labelled.map(other => Math.hypot(point.x - other.x, point.y - other.y)));

const hits = answer => {
  const points = answer?.points ?? [];
  return points;
};

const results = [];
for (const episode of episodes) {
  const base = read(episode);
  if (!base.gabarito) continue;
  for (const [name, prepare] of Object.entries(variants)) {
    const image = await prepare(base.image);
    for (let sample = 1; sample <= samples; sample++) {
      const started = Date.now();
      try {
        const answer = await locateChallengePoints(image, { model, temperature: 0, ...(base.instrucao ? { instructionText: base.instrucao } : {}) });
        const points = hits(answer);
        const distances = points.map(point => nearest(point, base.gabarito));
        const ordered = [...distances].sort((a, b) => a - b).slice(0, base.gabarito.length);
        const mean = ordered.reduce((sum, value) => sum + value, 0) / Math.max(ordered.length, 1);
        results.push({ episode: episode.slice(-12), variant: name, sample, ok: points.length === base.gabarito.length && mean <= tolerance, dist_media: Number(mean.toFixed(1)), points: points.length, ms: Date.now() - started });
      } catch (error) {
        results.push({ episode: episode.slice(-12), variant: name, sample, ok: false, error: error?.detailCode || error?.code, ms: Date.now() - started });
      }
    }
  }
}

const summary = Object.keys(variants).map(name => {
  const own = results.filter(row => row.variant === name);
  const distances = own.filter(row => typeof row.dist_media === 'number').map(row => row.dist_media).sort((a, b) => a - b);
  return {
    variante: name,
    chamadas: own.length,
    acertos: own.filter(row => row.ok).length,
    erros: own.filter(row => row.error).length,
    dist_media_mediana: distances.length ? distances[Math.floor(distances.length / 2)] : null,
    ms_mediana: own.map(row => row.ms).sort((a, b) => a - b)[Math.floor(own.length / 2)]
  };
});
console.log(JSON.stringify({ model, samples, summary, detalhe: results }, null, 1));
