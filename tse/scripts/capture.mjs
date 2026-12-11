import { readFileSync } from 'node:fs';

// Junta episódios rotulados do desafio sem tentar autenticar: o POST de auth é
// bloqueado, então a sessão termina no veredito do provedor e o que sobra é o
// material para o benchmark offline. Sem isso, cada episódio custaria uma
// tentativa de login no TSE e o IP entraria em bloqueio de borda.
process.env.TSE_CAPTURE = '1';
const { CertificateBrowserClient } = await import('../src/browser.js');

const payloadPath = process.env.TSE_PAYLOAD || 'C:/Users/Gabriel/.capy/work/tse-payload.json';
const diagRoot = process.env.TSE_DIAG_ROOT || 'C:/Users/Gabriel/.capy/work/tse-diag/capture';
const solver = process.env.TSE_SOLVER || 'points';
const runId = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const diagnosticDir = `${diagRoot}/${runId}-${solver}`;
const eleitor = JSON.parse(readFileSync(payloadPath, 'utf8'));
const started = Date.now();

const client = new CertificateBrowserClient({ diagnosticDir });
let final;
try {
  const state = await client.start(eleitor);
  const deadline = Date.now() + 240000;
  for (;;) {
    final = await client.getSession(state.sessao);
    if (['capturado', 'erro', 'cancelado'].includes(final.status)) break;
    if (Date.now() > deadline) { final = { ...final, status: 'timeout_local' }; break; }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
} catch (error) {
  final = { status: 'erro', erro: error?.message, error_code: error?.code };
} finally {
  await client.close().catch(() => {});
}

console.log(JSON.stringify({
  run: runId,
  solver,
  status: final?.status,
  solver_status: final?.solver?.status,
  motivo: final?.solver?.motivo,
  rodadas: final?.solver?.rodadas,
  erro: final?.erro,
  diag: diagnosticDir,
  elapsed_s: Math.round((Date.now() - started) / 1000)
}));
