import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { emitirCertidao, payloadSchema } from '../src/tse.js';
import { voterSchema } from '../src/certificate-api.js';

const payload = {
  cpf: '00000000000', nome: 'PESSOA FICTICIA', dataNascimento: '1990-01-01',
  nomeMae: 'MAE FICTICIA', nomePai: 'PAI FICTICIO', tokenCaptcha: 'captcha-ficticio'
};
const pdf = Buffer.from('%PDF-1.7\nfixture');

test('valida datas, formato do CPF, filiação e CAPTCHA', () => {
  for (const change of [
    { dataNascimento: '2025-02-29' }, { cpf: '123' }, { tokenCaptcha: '' },
    { nomeMae: '' }, { nomePai: '' }, { nomeMae: '', nomePai: '' }, { dataNascimento: '01/01/1990' }
  ]) assert.equal(payloadSchema.safeParse({ ...payload, ...change }).success, false);
  const { nomeMae, ...semMae } = payload;
  const { nomePai, ...semPai } = payload;
  assert.equal(payloadSchema.safeParse(semMae).success, false);
  assert.equal(payloadSchema.safeParse(semPai).success, false);
  assert.equal(payloadSchema.safeParse(payload).success, true);
});

test('API pública exige mãe e pai completos antes de abrir o navegador', () => {
  const voter = { cpf: '00000000000', fullName: 'PESSOA FICTICIA', dateOfBirth: '1990-01-01', motherName: 'MAE FICTICIA', fatherName: 'PAI FICTICIO' };
  assert.equal(voterSchema.safeParse(voter).success, true);
  for (const change of [{ motherName: '' }, { fatherName: '' }, { motherName: '   ' }, { fatherName: '   ' }]) {
    assert.equal(voterSchema.safeParse({ ...voter, ...change }).success, false);
  }
  const { motherName, ...semMae } = voter;
  const { fatherName, ...semPai } = voter;
  assert.equal(voterSchema.safeParse(semMae).success, false);
  assert.equal(voterSchema.safeParse(semPai).success, false);
});

test('reproduz autenticação e emissão do HAR sem enviar CAPTCHA ao endpoint de PDF', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'tse-mcp-'));
  const calls = [];
  try {
    const result = await emitirCertidao(payload, {
      apiAuthorization: 'chave-ficticia', outputDir,
      fetchImpl: async (url, options) => {
        calls.push({ url, ...options });
        return calls.length === 1
          ? Response.json({ access_token: 'token-ficticio' })
          : new Response(pdf, { headers: { 'Content-Type': 'application/pdf;charset=UTF-8' } });
      }
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://cad-api.tse.jus.br/eleitor-oauth/oauth/token');
    assert.equal(calls[1].url, 'https://cad-api.tse.jus.br/eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral');
    const form = new URLSearchParams(calls[0].body);
    assert.equal(form.get('filiacoes'), 'MAE FICTICIA,PAI FICTICIO');
    assert.equal(form.get('token_captcha'), payload.tokenCaptcha);
    assert.equal(form.get('grant_type'), 'password');
    const { tokenCaptcha, ...expected } = payload;
    assert.deepEqual(JSON.parse(calls[1].body), expected);
    assert.equal(calls[1].headers.Authorization, 'Bearer token-ficticio');
    assert.equal(calls[1].headers['API-Authorization'], 'chave-ficticia');
    assert.equal(calls[1].redirect, 'error');
    assert.deepEqual(await readFile(result.arquivo), pdf);
    assert.equal(result.bytes, pdf.length);
    assert.equal(result.arquivo.includes(payload.cpf), false);
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('não acessa o TSE sem configuração', async () => {
  await assert.rejects(emitirCertidao(payload, {
    apiAuthorization: '', fetchImpl: () => assert.fail('Não deveria chamar a rede')
  }), /TSE_API_AUTHORIZATION/);
});

test('falhas de autenticação não prosseguem nem revelam resposta sensível', async () => {
  for (const response of [new Response('segredo', { status: 403 }), Response.json({ error: 'segredo' }), new Response('segredo')]) {
    let calls = 0;
    await assert.rejects(emitirCertidao(payload, {
      apiAuthorization: 'fake', fetchImpl: async () => { calls++; return response; }
    }), error => !error.message.includes('segredo'));
    assert.equal(calls, 1);
  }
});

test('rejeita erros HTTP, conteúdo inválido e PDF acima do limite sem salvar', async () => {
  const outputDir = await mkdtemp(join(tmpdir(), 'tse-mcp-'));
  try {
    for (const response of [
      new Response('segredo', { status: 400 }),
      Response.json({ erro: 'segredo' }),
      new Response('não é PDF', { headers: { 'Content-Type': 'application/pdf' } }),
      new Response(Buffer.alloc(10 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'application/pdf' } })
    ]) {
      let calls = 0;
      await assert.rejects(emitirCertidao(payload, {
        apiAuthorization: 'fake', outputDir,
        fetchImpl: async () => ++calls === 1 ? Response.json({ access_token: 'fake' }) : response
      }));
      assert.deepEqual(await readdir(outputDir), []);
    }
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test('erro de conexão é sanitizado e não causa repetição', async () => {
  let calls = 0;
  await assert.rejects(emitirCertidao(payload, {
    apiAuthorization: 'fake', fetchImpl: async () => { calls++; throw new Error('segredo'); }
  }), /Falha de conexão/);
  assert.equal(calls, 1);
});

test('cliente MCP conecta por stdio e expõe emissão sem token e consulta de sessão', async () => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['src/server.js'],
    env: { ...process.env, TSE_API_AUTHORIZATION: '' }
  });
  const client = new Client({ name: 'test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const emitir = tools.find(tool => tool.name === 'start_certificate_request');
    assert.ok(emitir);
    assert.equal('tokenCaptcha' in emitir.inputSchema.properties, false);
    assert.ok(tools.some(tool => tool.name === 'get_certificate_request'));
    assert.ok(tools.some(tool => tool.name === 'cancel_certificate_request'));
    const result = await client.callTool({ name: 'get_certificate_request', arguments: { sessionId: '00000000-0000-4000-8000-000000000000' } });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Unable to perform this operation/);
  } finally {
    await client.close();
  }
});
