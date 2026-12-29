# CadÚnico (dataprev)

Credenciamento no gov.br pelo gateway do CadÚnico e download dos PDFs do cadastro.
Este é o fluxo do módulo `dataprev`; o INSS tem o seu em [inss-query.md](inss-query.md).

## Portal e API atuais

O portal antigo `cadunico.dataprev.gov.br` foi aposentado (avisa o novo endereço); o
fluxo atual usa `https://cadunicocidadao.dataprev.gov.br/`, configurado por
`/config.json`:

- `GATEWAY_BASE_URL=https://cadunicocidadao.dataprev.gov.br/api` e
  `API_BASE_PATH=/transacional-api/v1`;
- cliente OAuth2 `meucadunico-web-govbr`, PKCE S256, escopo
  `openid email profile govbr_confiabilidades`;
- autorização `/api/oauth2/authorize`, troca do code `POST /api/oauth2/token`
  (`grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`,
  `code_verifier`), `/api/userinfo` e logout `/api/connect/logout`.

A API final é `https://cadunicocidadao.dataprev.gov.br/api/transacional-api/v1`, com
`Authorization: Bearer <accessToken>`, `Accept: application/json` e
`CnasVersao: 1.36.02` (o frontend usa 1.36.00 como padrão e 1.36.02 nos PDFs).

## O que ele entrega

| documento | endpoint | conteúdo |
|---|---|---|
| `comprovante` | `GET /pdf/{numero_familiar}/comprovante-cadastro/{identificador}/{cpf}?representanteLegal=false|true` (header `CnasVersao: 1.36.02`) | JSON com `base64PDF`, `base64QRCode`, `tamanhoDoArquivo`, `familiaCadastrada`, `integrantes`, `validacaoComprovante` e metadados (chave de segurança, URL de validação, emissão, município/UF, renda) |
| `consulta completa` | `GET /pdf/{cpf}/{numero_familiar}/exportar-consulta-completa` (header `cnasversao: 1.36.02`) | JSON `{base64PDF, familiaCadastrada, tamanhoDoArquivo}`; não existe para todo cadastro e pode voltar 404/`document_unavailable` |

Antes dos PDFs, `GET /pessoa/{cpf}/tipos-perfil` devolve a lista de perfis; cada item traz
`identificador`, `numeroFamiliar`, `cpf` (pode vir sem o zero à esquerda; normalizar
para 11 dígitos), `tipoPerfil` `{codigo,nome}` (1=Responsável Familiar, 2=Representante
Legal, 3=Integrante) e dados da família. O módulo decodifica o base64, exige assinatura
`%PDF-` e tamanho igual ao `tamanhoDoArquivo` declarado, e grava em modo 600.

## Como o token aparece

O fluxo novo acontece no navegador do portal: a home tem o botão **Entrar**, que inicia
o OAuth2 via `/api/oauth2/authorize`. Depois de CPF, hCaptcha e senha no SSO gov.br,
pode aparecer a tela de consentimento **Autorizar** em `sso.acesso.gov.br/authorize`; o
login precisa esperar e clicar nela. O SPA troca o `code` em `/api/oauth2/token` e
guarda `sessionStorage['auth-data'] = {accessToken, idToken, userCredentials}`. A API
usa o `accessToken`; o claim `aud` é `meucadunico-web-govbr` e o `sub` é o CPF.
O token não vai para disco nem para o recibo.

## Módulos

| arquivo | responsabilidade |
|---|---|
| `login.py` | orquestra o credenciamento no navegador: gateway, CPF, captcha, senha, espera do token, verificação do Bearer |
| `captcha.py` | rodadas do hCaptcha, confirmação dos marcadores e re-clique do que o widget perdeu |
| `token.py` | espera do token: janela curta e longa, escuta do callback, desfecho passageiro e recibo do silêncio |
| `callback.py` | observa as respostas do redirect e classifica cada uma em definitiva, passageira ou silenciosa |
| `client.py` | leituras autenticadas do transacional-api, com ritmo, retry de corpo vazio e de erro de rede |
| `query.py` | coleta dos documentos pedidos; falha em um não derruba o outro |
| `flow.py` | CLI, política de tentativa, recibo e códigos de saída |
| `mcp_server.py` | tool `get_cadunico_documents` para o MCP |

## Janelas de tempo

| constante | valor | por quê |
|---|---|---|
| `TOKEN_WAIT_SECONDS` | 8 s | em 29 sucessos o token chegou até 4,8 s depois do documento, com mediana ~1 s |
| `TOKEN_SLOW_SECONDS` | 20 s | só vale enquanto a aplicação ainda não carregou; depois disso não há o que ler |
| `TOKEN_AFTER_DOCUMENT_SECONDS` | 6 s | margem depois de o documento aparecer |
| `CAPTCHA_MODAL_SECONDS` | 10 s | quando o modal aparece, aparece em 1-2 s |
| `MAX_ROUNDS` | 3 | rodadas do hCaptcha antes de desistir |

## Política de tentativa

`flow.py` repete **uma vez** uma falha passageira (`RETRY_ATTEMPTS = 1`), com sessão
nova e 10 s de espera. Cada tentativa custa um credenciamento inteiro (~45 s), e três
tentativas chegaram a 135 s para ainda falhar. Quem chama decide se vale insistir mais
tarde: o silêncio do portal vem em rajada, então repetir em sequência herda a condição.

Códigos passageiros ficam em `TRANSIENT_CODES`; falha de credencial não é repetida.

## Teto de tempo por leitura

O cliente insiste em erro de rede, mas dentro de dois tetos que impedem execução de
duração imprevisível:

| constante | valor | por quê |
|---|---|---|
| `NETWORK_BUDGET_SECONDS` | 60 s | quatro leituras de 60 s com espera dobrando gastaram 612 s em execução real de 2026-12-08 |
| `READ_BUDGET_SECONDS` | 90 s | o comprovante gotejou bytes por 15 min sem estourar o timeout por leitura |

Passar do orçamento de rede devolve o erro original; passar do orçamento de corpo
devolve `read_budget_exhausted`, que não é repetido no fluxo.

## Recibo

`receipt.json` nunca traz senha, token ou CPF completo. Traz:

- `attempts`: código e duração de cada tentativa;
- `total_ms` (soma das tentativas) e `run_ms` (parede, incluindo as esperas);
- `credenciamento.phase_ms`: duração por fase (browser, gateway, CPF, captcha, senha, token, identity);
- `credenciamento.rounds` e `credenciamento.selection`: por rodada do captcha, o que foi
  escolhido, o que o widget marcou, se a confirmação passou e em que fase falhou;
- `credenciamento.reclicks`: quando o widget perdeu tiles e foi preciso reclicar;
- `credenciamento.callback_silence`: quando o token não veio, o que o redirect fez.

## Como rodar

CLI:

```bash
python -m dataprev.flow --out runs/cadunico --document comprovante
```

Docker com Xvfb (recomendado; o Chrome precisa de display):

```bash
docker build -t captcha-inss:local .
docker run --rm --init --user 1000:1000 \
  --security-opt seccomp=docker-seccomp.json --shm-size 1g \
  --env-file .env -v "$PWD/runs:/app/runs" \
  --entrypoint python captcha-inss:local -m dataprev.flow --out /app/runs --document comprovante
```

MCP: a tool `get_cadunico_documents(cpf, password, api_key, documento)` devolve os PDFs
com caminho local. Senha chega por entrada padrão, nunca como argumento de processo.

## Custos medidos (10 execuções, contêiner com Xvfb)

| métrica | valor |
|---|---|
| entrega | 9 de 10 |
| tempo de parede | mediana 53 s, média 63 s, faixa 46-138 s |
| memória | média 357 MiB, pico 585 MiB |
| CPU | ~1,1 núcleo |
| fase dominante | captcha, ~16 s (duas rodadas obrigatórias) |

## Limites conhecidos

- O hCaptcha pode falhar na confirmação da seleção ou não ser aceito
  (`captcha_not_accepted`); o fluxo repete uma vez com sessão nova.
- A tela de consentimento do gov.br pode aparecer atrasada depois do password; o login
  agora aguarda e clica em **Autorizar**.
- O portal pode demorar a carregar ou o Chrome falhar em máquina carregada
  (`browser_error`, `dataprev_login_runtime_error`); é passageiro e o retry cobre.
- `consulta completa` pode não existir para todo cadastro (404 →
  `document_unavailable`) e `familiaCadastrada=false` pode aparecer mesmo com PDF.
- O portal antigo `cadunico.dataprev.gov.br` não é mais compatível: ele responde com
  aviso de migração/versão nova; use sempre `cadunicocidadao.dataprev.gov.br`.
