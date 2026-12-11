import './env.js';
import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import { CertificateService } from './certificate-api.js';

const client = new CertificateService();
try {
  const file = process.argv[2];
  if (!file) throw new Error('Provide the path to the voter JSON file.');
  const input = JSON.parse(await readFile(file, 'utf8'));
  let state = await client.start(input);
  let lastStatus;
  for (;;) {
    if (state.status !== lastStatus) {
      console.log(JSON.stringify(state));
      lastStatus = state.status;
    }
    if (['completed', 'failed', 'cancelled', 'captured'].includes(state.status)) {
      if (state.status !== 'completed') process.exitCode = 1;
      break;
    }
    await setTimeout(2000);
    state = await client.getSession(state.sessionId);
  }
} catch {
  console.error('Unable to issue a certificate. Check the input file and the browser configuration.');
  process.exitCode = 1;
} finally {
  await client.close();
}
