import { mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { CertificateService } from '../src/certificate-api.js';
import '../src/env.js';

const payload = JSON.parse(await readFile(process.argv[2], 'utf8'));
const base = process.env.TSE_OUTPUT_DIR || join(homedir(), '.capy', 'work', 'certidoes');
const run = await mkdtemp(join(base, 'run-'));
process.env.TSE_OUTPUT_DIR = run;
const service = new CertificateService();
const started = Date.now();
try {
  let state = await service.start({
    cpf: payload.cpf, fullName: payload.nome, dateOfBirth: payload.dataNascimento,
    motherName: payload.nomeMae, fatherName: payload.nomePai
  });
  let last;
  for (;;) {
    if (last !== state.status) {
      console.log('STATE', state.status, Math.round((Date.now() - started) / 1000) + 's');
      last = state.status;
    }
    if (state.status === 'completed') {
      const data = await readFile(state.document.path);
      const signature = data.subarray(0, 5).toString() === '%PDF-' ? 'signature-ok' : 'signature-invalid';
      console.log('PDF', data.length, 'bytes', signature, '|', state.document.path);
      break;
    }
    if (['failed', 'cancelled'].includes(state.status)) {
      console.log('END', state.status, '|', state.error ?? '-');
      process.exitCode = 2;
      break;
    }
    await delay(1000);
    state = await service.getSession(state.sessionId);
  }
} catch (error) {
  console.error('LOCAL_ERROR', error?.name, String(error?.message).slice(0, 150));
  process.exitCode = 3;
} finally {
  await service.close();
}
