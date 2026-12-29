import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { locateChallengePoints, locateChallengeAction } from '../src/vision.js';

// Rejoga só a decisão visual sobre episódios já capturados, sem tocar no TSE:
// é o único jeito de comparar modelo e prompt sem gastar tráfego nem arriscar
// bloqueio de borda. O gabarito é a resposta que o provedor aprovou; resposta
// recusada é hipótese, não verdade.
const diagRoot = process.env.TSE_DIAG_ROOT || 'C:/Users/Gabriel/.capy/work/tse-diag';
const outputDir = process.env.TSE_BENCH_OUT || 'C:/Users/Gabriel/.capy/work/tse-offline';
const tolerance = Number(process.env.TSE_BENCH_TOLERANCE || 60);
const apiKey = process.env.OPENROUTER_API_KEY;

const roots = (process.env.TSE_BENCH_ROOTS || `${diagRoot}/capture,${diagRoot}/matrix,${diagRoot}/cap-1`)
  .split(',').filter(Boolean);

const episodes = () => {
  const found = [];
  const walk = dir => {
    if (!existsSync(dir)) return;
    if (existsSync(join(dir, 'index.jsonl'))) { found.push(dir); return; }
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
    }
  };
  for (const root of roots) walk(root);
  return found;
};

const dataset = () => episodes().map(dir => {
  const rows = readFileSync(join(dir, 'index.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const capture = rows.find(row => row.stage === 'capture' && row.images?.challenge);
  if (!capture) return undefined;
  const selection = rows.find(row => row.stage === 'selection');
  const provider = rows.filter(row => row.stage === 'provider').at(-1);
  const approved = provider?.provider_pass === true;
  return {
    dir,
    image: join(dir, capture.images.challenge.file),
    format: capture.format,
    instrucao: capture.instrucao,
    label: provider && typeof provider.provider_pass === 'boolean' ? provider.provider_pass : undefined,
    labeled_points: approved ? selection?.points : undefined
  };
}).filter(Boolean);

const matches = (predicted, labeled) => {
  if (!Array.isArray(predicted) || !Array.isArray(labeled) || predicted.length !== labeled.length) return false;
  const used = new Set();
  for (const point of predicted) {
    const index = labeled.findIndex((candidate, position) => !used.has(position) && Math.hypot(point.x - candidate.x, point.y - candidate.y) <= tolerance);
    if (index < 0) return false;
    used.add(index);
  }
  return true;
};

const score = (answer, episode) => {
  if (!episode.labeled_points) return 'sem_gabarito';
  const predicted = answer?.action === 'drag' ? [answer.from, answer.to] : answer?.points;
  if (!predicted) return answer?.action === 'unsupported' ? 'absteve' : 'resposta_invalida';
  return matches(predicted, episode.labeled_points) ? 'igual' : 'diferente';
};

// O provedor devolve o custo real da chamada no corpo da resposta. Medir em vez
// de estimar por tabela de preço é o que permite comparar "custo por desafio
// resolvido" em vez de "preço por milhão de tokens".
const metered = usage => async (url, request) => {
  const response = await fetch(url, request);
  response.clone().json()
    .then(body => { usage.cost = body?.usage?.cost ?? usage.cost; usage.tokens = body?.usage?.total_tokens ?? usage.tokens; })
    .catch(() => {});
  return response;
};

const call = async (variant, episode, image) => {
  const temperature = Number(process.env.BENCH_TEMPERATURE ?? NaN);
  const usage = { cost: 0, tokens: 0 };
  const options = {
    model: variant.model,
    apiKey,
    fetchImpl: metered(usage),
    ...(Number.isFinite(temperature) ? { temperature } : {}),
    ...(episode.instrucao ? { instructionText: episode.instrucao } : {})
  };
  const started = Date.now();
  try {
    const answer = variant.prompt === 'action'
      ? await locateChallengeAction(image, options)
      : await locateChallengePoints(image, options);
    return { answer, ms: Date.now() - started, ...usage };
  } catch (error) {
    return { error: error?.code || error?.message, detail: error?.detailCode, ms: Date.now() - started, ...usage };
  }
};

const variants = () => (process.env.BENCH_MODELS || '').split(',').filter(Boolean)
  .flatMap(model => (process.env.BENCH_PROMPTS || 'points,action').split(',').map(prompt => ({ model, prompt })));

const rows = dataset();
const targets = variants();
mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, 'results.jsonl'), '');
console.log(JSON.stringify({ episodios: rows.length, com_gabarito: rows.filter(row => row.labeled_points).length, formatos: [...new Set(rows.map(row => row.format))] }));
if (!targets.length) {
  console.log('Defina BENCH_MODELS com uma lista de modelos separados por vírgula.');
  process.exit(1);
}

const samples = Math.max(1, Number(process.env.BENCH_SAMPLES || 1));
const results = [];
for (const variant of targets) {
  for (const episode of rows) {
    const image = readFileSync(episode.image);
    for (let sample = 1; sample <= samples; sample++) {
      const { answer, error, detail, ms, cost, tokens } = await call(variant, episode, image);
      // Chamada presa além de dois minutos é a máquina dormindo no meio, não
      // comportamento do modelo: fica marcada e sai do placar.
      const frozen = ms > 120000;
      const entry = { model: variant.model, prompt: variant.prompt, dir: episode.dir, format: episode.format, label: episode.label, sample, frozen, ms, cost, tokens, error, detail, veredito: error ? 'erro' : score(answer, episode), answer };
      results.push(entry);
      appendFileSync(join(outputDir, 'results.jsonl'), JSON.stringify(entry) + '\n');
    }
  }
}

const summary = targets.map(variant => {
  const own = results.filter(entry => entry.model === variant.model && entry.prompt === variant.prompt && !entry.frozen);
  const labeled = own.filter(entry => ['igual', 'diferente', 'absteve', 'resposta_invalida'].includes(entry.veredito));
  const times = own.map(entry => entry.ms).sort((a, b) => a - b);
  return {
    model: variant.model,
    prompt: variant.prompt,
    chamadas: own.length,
    rotuladas: labeled.length,
    iguais: labeled.filter(entry => entry.veredito === 'igual').length,
    diferentes: labeled.filter(entry => entry.veredito === 'diferente').length,
    abstencao: labeled.filter(entry => entry.veredito === 'absteve').length,
    erros: own.filter(entry => entry.veredito === 'erro').length,
    ms_mediana: times[Math.floor(times.length / 2)],
    custo_total_usd: Number(own.reduce((sum, entry) => sum + (entry.cost || 0), 0).toFixed(4)),
    custo_por_acerto_usd: labeled.filter(entry => entry.veredito === 'igual').length
      ? Number((own.reduce((sum, entry) => sum + (entry.cost || 0), 0) / labeled.filter(entry => entry.veredito === 'igual').length).toFixed(4))
      : null
  };
});
console.log(JSON.stringify({ summary }, null, 1));
