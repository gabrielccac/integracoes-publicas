import { z } from 'zod';
import { eleitorSchema } from './tse.js';
import { CertificateBrowserClient } from './browser.js';

export const voterSchema = z.object({
  cpf: z.string().regex(/^\d{11}$/),
  fullName: z.string().trim().min(1).max(200),
  dateOfBirth: z.iso.date(),
  motherName: z.string().trim().max(200).optional(),
  fatherName: z.string().trim().max(200).optional()
}).strict().refine(voter => voter.motherName || voter.fatherName, 'Provide at least one parent name.');

function toProviderInput(input) {
  const voter = voterSchema.parse(input);
  return eleitorSchema.parse({ cpf: voter.cpf, nome: voter.fullName, dataNascimento: voter.dateOfBirth, nomeMae: voter.motherName, nomePai: voter.fatherName });
}

const statuses = {
  iniciando: 'starting', autenticando: 'authenticating', resolvendo_captcha: 'verifying',
  aguardando_captcha: 'awaiting_user', emitindo: 'issuing', concluido: 'completed',
  cancelado: 'cancelled', capturado: 'captured', erro: 'failed'
};

function publicSession(state) {
  if (!Object.hasOwn(statuses, state.status)) throw new Error('Unknown session status.');
  return {
    sessionId: state.sessao, status: statuses[state.status],
    ...(state.acao ? { action: 'Complete the verification in the browser window.' } : {}),
    ...(state.resultado ? { document: { path: state.resultado.arquivo, mimeType: state.resultado.mimeType, bytes: state.resultado.bytes } } : {}),
    ...(state.erro ? { error: state.diagnosticoAuth ? 'Authentication was rejected.' : 'Certificate issuance failed.' } : {})
  };
}

export class CertificateService {
  #client = new CertificateBrowserClient({ captureOnly: false });

  async start(input) {
    return publicSession(await this.#client.start(toProviderInput(input)));
  }

  async getSession(sessionId) {
    return publicSession(await this.#client.getSession(sessionId));
  }

  async cancel(sessionId) {
    return publicSession(await this.#client.cancel(sessionId));
  }

  close() {
    return this.#client.close();
  }
}
