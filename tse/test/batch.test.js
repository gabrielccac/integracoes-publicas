import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, runOnce, runBatch, stopReasonForHttp } from '../validation/batch.mjs';

test('volume aceita dez tentativas e exige pausa mínima sem permitir combinações inválidas', () => {
  const config = parseArgs(['--repeat', '10', '--engine', 'firefox', '--launch-mode', 'playwright', '--headless']);
  assert.equal(config.repeat, 10);
  assert.equal(config.cooldownMs, 30000);
  assert.equal(config.headless, true);
  for (const args of [['--repeat', '11'], ['--repeat', '0'], ['--cooldown-ms', '0'], ['--cooldown-ms', '29999'], ['--cooldown-ms', '600001'], ['--repeat', '1.5'], ['--launch-mode', 'seleniumbase-cdp', '--headless']]) assert.throws(() => parseArgs(args), /invalid_arguments/);
});

test('volume executa sequencialmente, preserva falhas e aplica pausa entre tentativas', async () => {
  const order = [];
  const summaries = await runBatch({ repeat: 3, cooldownMs: 30000 }, {}, {
    run: async (config, payload, index) => { order.push(index); return { index, result: index === 1 ? 'erro' : 'concluido' }; },
    pause: async ms => { order.push(ms); }, report: () => {}
  });
  assert.deepEqual(order, [1, 30000, 2, 30000, 3]);
  assert.equal(summaries.length, 3);
  assert.equal(summaries[0].result, 'erro');
});

test('volume não inicia emissão sem os logs necessários ao circuit breaker', async () => {
  const previous = process.env.TSE_LOG_LEVEL;
  process.env.TSE_LOG_LEVEL = 'off';
  try {
    await assert.rejects(runOnce({}, {}, 1), /volume_requires_logging/);
  } finally {
    if (previous === undefined) delete process.env.TSE_LOG_LEVEL;
    else process.env.TSE_LOG_LEVEL = previous;
  }
});

test('diagnóstico é opt-in e mantém o limite de chamadas/tentativas', () => {
  assert.equal(parseArgs(['--diagnostics', '--repeat', '2']).diagnostics, true);
  assert.equal(parseArgs([]).diagnostics, false);
});

test('limitação HTTP ou falha de orçamento/credenciais interrompe novas tentativas', async () => {
  assert.equal(stopReasonForHttp('vision', 429), 'rate_limited');
  assert.equal(stopReasonForHttp('tse', 429), 'rate_limited');
  assert.equal(stopReasonForHttp('captcha', 429), 'rate_limited');
  assert.equal(stopReasonForHttp('vision', 402), 'provider_budget_exhausted');
  assert.equal(stopReasonForHttp('vision', 401), 'provider_auth_failed');
  assert.equal(stopReasonForHttp('vision', 403), 'provider_auth_failed');
  assert.equal(stopReasonForHttp('tse', 401), null);
  assert.equal(stopReasonForHttp('other', 429), null);
  for (const fields of [{ stopReason: 'rate_limited' }, { sourceChangedDuringRun: true }, { moduleSnapshotMayDiffer: true }, { cleanupOk: false }]) {
    let calls = 0;
    const summaries = await runBatch({ repeat: 10, cooldownMs: 30000 }, {}, {
      run: async () => { calls++; return { result: 'erro', ...fields }; },
      pause: async () => assert.fail('Não deve aguardar nem repetir após interrupção'), report: () => {}
    });
    assert.equal(calls, 1);
    assert.equal(summaries.length, 1);
  }
});
