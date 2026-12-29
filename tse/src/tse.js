import { mkdir, open, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const nome = z.string().trim().min(1).max(200);
const eleitorFields = {
  cpf: z.string().regex(/^\d{11}$/, 'Informe o CPF com 11 dígitos, sem pontuação'),
  nome,
  dataNascimento: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, 'Data inválida; use AAAA-MM-DD'),
  nomeMae: z.string().trim().max(200).default(''),
  nomePai: z.string().trim().max(200).default('')
};
const temFiliacao = value => value.nomeMae || value.nomePai;
export const eleitorSchema = z.object(eleitorFields).strict().refine(temFiliacao, 'Informe ao menos uma filiação');
export const payloadSchema = z.object({
  ...eleitorFields,
  tokenCaptcha: z.string().trim().min(1).max(20000)
}).strict().refine(temFiliacao, 'Informe ao menos uma filiação');

const base = 'https://cad-api.tse.jus.br';
const maxPdfBytes = 10 * 1024 * 1024;

export async function garantirDiretorio(outputDir = process.env.TSE_OUTPUT_DIR || './certidoes') {
  const directory = resolve(outputDir);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const prova = resolve(directory, `.escrita-${randomUUID()}`);
    await writeFile(prova, 'ok', { mode: 0o600 });
    await unlink(prova);
  } catch (error) {
    const negado = new Error(`O diretório de saída não aceita escrita: ${directory}`);
    negado.code = 'output_dir_unwritable';
    negado.cause = error;
    throw negado;
  }
  return directory;
}

export async function salvarPdf(pdf, outputDir = process.env.TSE_OUTPUT_DIR || './certidoes') {
  if (pdf.length > maxPdfBytes) throw new Error('O PDF excede o limite de 10 MiB.');
  if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error('Conteúdo recebido não possui assinatura PDF.');
  }
  const directory = resolve(outputDir);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const filePath = resolve(directory, `quitacao-eleitoral-${randomUUID()}.pdf`);
  const file = await open(filePath, 'wx', 0o600);
  try {
    await file.writeFile(pdf);
  } finally {
    await file.close();
  }
  return { arquivo: filePath, mimeType: 'application/pdf', bytes: pdf.length };
}

async function request(path, options, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(`${base}${path}`, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(30000)
    });
  } catch {
    throw new Error('Falha de conexão com o TSE. A emissão não foi confirmada; não há repetição automática.');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`O TSE recusou a etapa ${path.includes('oauth') ? 'de autenticação' : 'de emissão'} (HTTP ${response.status}). Confira os dados e obtenha um novo CAPTCHA se necessário.`);
  }
  return response;
}

export async function emitirCertidao(input, {
  apiAuthorization = process.env.TSE_API_AUTHORIZATION,
  outputDir = process.env.TSE_OUTPUT_DIR || './certidoes',
  fetchImpl = fetch
} = {}) {
  const payload = payloadSchema.parse(input);
  if (!apiAuthorization?.trim()) {
    throw new Error('Configure TSE_API_AUTHORIZATION no ambiente do servidor.');
  }
  const { tokenCaptcha, ...eleitor } = payload;
  const headers = {
    'API-Authorization': apiAuthorization,
    Origin: 'https://www.tse.jus.br',
    Referer: 'https://www.tse.jus.br/'
  };
  const authResponse = await request('/eleitor-oauth/oauth/token', {
    method: 'POST',
    headers: { ...headers, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: new URLSearchParams({
      grant_type: 'password',
      cpf: eleitor.cpf,
      nome: eleitor.nome,
      dataNascimento: eleitor.dataNascimento,
      filiacoes: [eleitor.nomeMae, eleitor.nomePai].filter(Boolean).join(','),
      token_captcha: tokenCaptcha
    }).toString()
  }, fetchImpl);
  let auth;
  try {
    auth = await authResponse.json();
  } catch {
    throw new Error('Resposta de autenticação inválida do TSE.');
  }
  if (typeof auth.access_token !== 'string' || !auth.access_token) {
    throw new Error('O TSE não confirmou a autenticação. Obtenha um novo CAPTCHA.');
  }
  const response = await request('/eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral', {
    method: 'POST',
    headers: {
      ...headers,
      Authorization: `Bearer ${auth.access_token}`,
      Accept: 'application/pdf',
      'Content-Type': 'application/json',
      sistema: 'tn3-web',
      usuario: 'tn3-web',
      ip: '1.1.1.1'
    },
    body: JSON.stringify(eleitor)
  }, fetchImpl);
  if (!response.headers.get('content-type')?.toLowerCase().startsWith('application/pdf')) {
    await response.body?.cancel();
    throw new Error('O TSE não retornou um PDF. Nenhum arquivo foi salvo.');
  }
  const chunks = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (!reader) throw new Error('O TSE retornou um PDF vazio.');
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxPdfBytes) throw new Error('O PDF excede o limite de 10 MiB.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return salvarPdf(Buffer.concat(chunks), outputDir);
}
