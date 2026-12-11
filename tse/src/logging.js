import { performance } from 'node:perf_hooks';
import { unsupportedReasons } from './action-reasons.js';

const events = new Set(['emission.started', 'browser.ready', 'form.submitted', 'captcha.detected', 'captcha.action', 'captcha.submitted', 'captcha.provider', 'captcha.manual', 'captcha.capture_retry', 'captcha.unsupported', 'captcha.refresh', 'captcha.verification', 'captcha.verification_timeout', 'diagnostic.failed', 'vision.started', 'vision.response', 'vision.completed', 'auth.completed', 'pdf.started', 'pdf.completed', 'emission.failed', 'emission.summary', 'form.loaded', 'captcha.rejected']);
const enums = {
  action: ['click', 'drag', 'unsupported'],
  vision_stage: ['localize', 'select'],
  unsupported_reason: unsupportedReasons,
  vision_error_detail: ['vision_invalid_envelope', 'vision_invalid_json', 'vision_invalid_schema'],
  engine: ['chromium', 'firefox', 'webkit'],
  launch_mode: ['playwright', 'seleniumbase-cdp'],
  emission_mode: ['browser', 'http'],
  channel: ['chrome', 'msedge', 'chromium'],
  format: ['grade3x3', 'pontos_canvas'],
  outcome: ['success', 'error', 'cancelled'],
  phase: ['launch', 'form', 'captcha', 'vision', 'auth', 'pdf', 'cleanup'],
  operation: ['discover', 'capture', 'infer', 'revalidate', 'click', 'drag', 'submit', 'refresh'],
  browser_error: ['timeout', 'detached', 'closed', 'other'],
  capture_code: ['capture_grid_count', 'capture_grid_hidden', 'capture_grid_handles', 'capture_tile_hidden', 'capture_tile_box', 'capture_tile_moved', 'capture_grid_changed', 'capture_grid_replaced', 'capture_screenshot_timeout', 'capture_frame_detached', 'capture_browser_closed', 'capture_geometry_changed', 'capture_other'],
  solver_reason: ['solver_indisponivel', 'capture_unstable', 'geometria_alterada', 'selecao_nao_confirmada', 'limite_de_rodadas', 'diagnostic_write_failed', 'diagnostic_limit'],
  diagnosis: ['nao_classificado', 'recusa_de_borda', 'captcha', 'dados_cadastrais', 'autorizacao'],
  error_code: ['startup_failed', 'auth_rejected', 'no_access_token', 'api_header_missing', 'pdf_rejected', 'invalid_pdf', 'transport_or_timeout', 'solver_indisponivel', 'geometria_alterada', 'selecao_nao_confirmada', 'limite_de_rodadas', 'vision_http', 'vision_invalid', 'vision_transport', 'vision_timeout', 'vision_cancelled', 'vision_configuration', 'output_dir_unwritable'],
  solver_status: ['manual', 'interrompido', 'aceito']
};
enums.error_code.push('capture_unstable', 'diagnostic_write_failed', 'diagnostic_limit', 'auth_wait_timeout', 'auth_wait_failed', 'pdf_wait_timeout', 'pdf_processing_failed');
enums.error_code.push('captcha_format_limit', 'captcha_refresh_unavailable', 'captcha_refresh_failed');
enums.solver_reason.push('captcha_format_limit', 'captcha_refresh_unavailable', 'captcha_refresh_failed');
enums.error_code.push('captcha_action_unsupported', 'captcha_action_invalid', 'capture_geometry_changed');
enums.solver_reason.push('captcha_action_unsupported', 'captcha_action_invalid', 'capture_geometry_changed');
enums.error_code.push('provider_rejected', 'desafio_sem_troca', 'solver_abandoned', 'captcha_budget');
enums.solver_reason.push('provider_rejected', 'desafio_sem_troca', 'captcha_budget');
const numbers = new Set(['http', 'auth_http', 'pdf_http', 'vision_http', 'round', 'model_calls', 'bytes', 'stage_duration_ms', 'vision_total_ms', 'attempt']);
enums.form_error = ['timeout', 'http_403', 'http_429', 'http_other', 'navigation', 'other'];
enums.recovered_error_code = enums.error_code;
const booleans = new Set(['headless', 'token_present', 'provider_pass', 'provider_token_present', 'cleanup_ok']);
const sessionPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function safeFields(input) {
  const output = {};
  for (const [key, value] of Object.entries(input)) {
    if (Object.hasOwn(enums, key) && enums[key].includes(value)) output[key] = value;
    else if (numbers.has(key) && typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 86400000) output[key] = value;
    else if (booleans.has(key) && typeof value === 'boolean') output[key] = value;
  }
  if (output.action !== 'unsupported') delete output.unsupported_reason;
  return output;
}

export function createEmissionLog(sessionId, config = {}, { write = line => process.stderr.write(line), observe, enabled = process.env.TSE_LOG_LEVEL !== 'off' } = {}) {
  if (!sessionPattern.test(sessionId)) throw new Error('Identificador de log inválido.');
  const started = performance.now();
  const context = safeFields(config);
  const summary = {};
  let seq = 0;
  let finished = false;
  const emit = (event, fields) => {
    if (!enabled) return;
    const record = Object.freeze({ schema_version: 1, timestamp: new Date().toISOString(), severity: fields.outcome === 'error' ? 'ERROR' : 'INFO', event, session_id: sessionId, seq: ++seq, duration_ms: Math.round(performance.now() - started), ...context, ...fields });
    try { write(JSON.stringify(record) + '\n'); } catch {}
    try { observe?.(record); } catch {}
  };
  return {
    event(event, fields = {}) {
      if (finished || !events.has(event) || event === 'emission.summary') return;
      const safe = safeFields(fields);
      if (event === 'captcha.manual' && enums.solver_reason.includes(safe.error_code)) safe.solver_reason = safe.error_code;
      if (event === 'captcha.action') delete summary.unsupported_reason;
      Object.assign(summary, safe);
      emit(event, safe);
    },
    finish(outcome, fields = {}) {
      if (finished) return;
      finished = true;
      const terminal = { ...summary, ...safeFields(fields), ...safeFields({ outcome }) };
      if (outcome === 'success') {
        if (terminal.error_code) terminal.recovered_error_code = terminal.error_code;
        delete terminal.error_code;
        delete terminal.browser_error;
        delete terminal.operation;
      }
      emit('emission.summary', terminal);
    }
  };
}

export function sanitizeLogRecord(record) {
  if (!record || record.schema_version !== 1 || !events.has(record.event) || !sessionPattern.test(record.session_id)) return;
  if (typeof record.timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(record.timestamp) || !Number.isFinite(Date.parse(record.timestamp))) return;
  if (!Number.isSafeInteger(record.seq) || record.seq < 1 || record.seq > 10000000 || !Number.isFinite(record.duration_ms) || record.duration_ms < 0 || record.duration_ms > 86400000) return;
  return { schema_version: 1, timestamp: record.timestamp, event: record.event, session_id: record.session_id, seq: record.seq, duration_ms: record.duration_ms, ...safeFields(record) };
}
