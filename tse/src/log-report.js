import { createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { encode } from '@toon-format/toon';
import { sanitizeLogRecord } from './logging.js';

export async function readLogReport(file, { sessionId, includeEvents = false } = {}) {
  if (sessionId !== undefined && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(sessionId)) throw new Error('Sessão inválida.');
  const stream = createReadStream(file, { encoding: 'utf8' });
  const records = [];
  let omitted = 0;
  let bytes = 0;
  let pending = '';
  let discarding = false;
  const accept = line => {
    if (Buffer.byteLength(line) > 16384) { omitted++; return; }
    let record;
    try { record = sanitizeLogRecord(JSON.parse(line)); } catch {}
    if (!record) { omitted++; return; }
    if (sessionId && record.session_id !== sessionId) return;
    if (!includeEvents && record.event !== 'emission.summary') return;
    if (records.length >= 10000) throw new Error('Limite do relatório excedido; filtre um arquivo menor.');
    records.push(record);
  };
  try {
    for await (const chunk of stream) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 50 * 1024 * 1024) throw new Error('Limite do relatório excedido; filtre um arquivo menor.');
      pending += chunk;
      let end;
      while ((end = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (discarding) { omitted++; discarding = false; }
        else accept(line);
      }
      if (Buffer.byteLength(pending) > 16384) { pending = ''; discarding = true; }
    }
    if (discarding) omitted++;
    else if (pending) accept(pending);
  } finally {
    stream.destroy();
  }
  const fields = [...new Set(records.flatMap(record => Object.keys(record)))];
  return { schema_version: 1, scope: includeEvents ? 'events' : 'summaries', count: records.length, omitted_lines: omitted, records: records.map(record => Object.fromEntries(fields.map(field => [field, record[field] ?? null]))) };
}

export function formatLogReport(report, format = 'toon') {
  if (!['toon', 'json'].includes(format)) throw new Error('Formato deve ser toon ou json.');
  return format === 'toon' ? encode(report) : JSON.stringify(report);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [file, ...args] = process.argv.slice(2);
    if (!file || file === '--help') {
      console.log('Uso: npm run logs:report -- eventos.jsonl [--session UUID] [--events] [--format toon|json]');
    } else {
      const options = {};
      let format = 'toon';
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--session' && args[i + 1]) options.sessionId = args[++i];
        else if (args[i] === '--events') options.includeEvents = true;
        else if (args[i] === '--format' && args[i + 1]) format = args[++i];
        else throw new Error('Opção inválida.');
      }
      console.log(formatLogReport(await readLogReport(file, options), format));
    }
  } catch {
    console.error('Não foi possível gerar o relatório. Confira o arquivo, os filtros e os limites documentados.');
    process.exitCode = 1;
  }
}
