# Documentos do cliente — mapeamento de endpoints, respostas e condicionais

Este documento mantém o mapa prático das fontes de documentos usadas na pipeline de
documentos do cliente: Meu INSS, CadÚnico (Dataprev), Certidão Eleitoral (TSE) e
MTE/Emprega Brasil (Seguro-Desemprego, CAGED e RAIS).

## Princípios de privacidade

- Nunca imprimir nem gravar em logs CPF, senha, Bearer, access_token, miToken, tokens
  de captcha, NBs, PDFs públicos ou dados pessoais extraídos dos documentos.
- O CPF vem da linha da planilha/credencial validada; NIT, nome, data de nascimento e
  nome da mãe podem ser decodificados do `miToken.pessoa` apenas em memória, para
  montar payloads de outros serviços (ex.: TSE).
- Documentos baixados ficam em diretório privado (arquivos em modo 600); recibos e
  relatórios usam apenas códigos `KM-xxx`, contadores e aliases de arquivo.

## Resumo da pipeline

| Documento | Fonte principal | Autenticação | Saída |
|---|---|---|---|
| CNIS (extrato, vínculos, remunerações, ano civil, dados completos) | Meu INSS | Bearer + miToken | JSON e PDFs |
| Declaração de Atividade | Meu INSS | Bearer + miToken | PDF ou ausência semântica |
| Declaração de Benefício (Consta/Nada Consta) | Meu INSS | Bearer + miToken | PDF |
| Laudo médico | Meu INSS | Bearer + miToken | PDF por NB elegível |
| Resultado de Benefício por Incapacidade (CRER) | Meu INSS | Bearer + miToken | PDF por NB |
| Avaliação Social (SABI) | Meu INSS | Bearer + miToken | PDF por NB; 404 quando não emitida |
| Processo Administrativo (PAP) | Meu INSS / ARQ | Bearer + miToken | JSON de tarefas/detalhe + PDF |
| Laudo de perícia por protocolo | Meu INSS | Bearer + miToken | PDF ou 204 |
| Comprovante do pedido | Meu INSS | Bearer + miToken | PDF |
| Agendamentos de perícia e comprovante | Meu INSS | Bearer + miToken | JSON + PDF |
| CadÚnico: comprovante e consulta completa | Dataprev | OAuth gov.br no navegador | PDFs |
| Certidão de quitação eleitoral | TSE autoatendimento | dados eleitorais + hCaptcha | PDF |
| CAGED: extrato e PDF | Emprega Brasil / MTE | OAuth gov.br (cliente MTE) | JSON e PDF |
| RAIS: extrato e PDF | Emprega Brasil / MTE | OAuth gov.br (cliente MTE) | JSON e PDF |
| Seguro-Desemprego: requerimentos e detalhe | Emprega Brasil / MTE | OAuth gov.br (cliente MTE) | JSON |

## Meu INSS — API direta

Hosts:

- API principal: `https://vip-pmeuinss-api.inss.gov.br/apis`
- ARQ (lista de tarefas): `https://vip-pmeuinss-arq.inss.gov.br/apis`

Cabeçalhos: `Authorization: Bearer <access_token>` e `miToken: <miToken>`.
Os placeholders são preenchidos pela sessão; o chamador não informa CPF/NIT/NB de
outra pessoa. Implementação: `src/inss/api_client.py`.

| Método e caminho | Argumento/origem | Resposta | Condicionais e respostas observadas |
|---|---|---|---|
| `GET /usuarioservices/info/{cpf}` | CPF da sessão; query `refreshPedidos=false` | JSON | Dados do usuário; tokens removidos por `redact_tokens`. |
| `GET /hiscreServices/historicocreditos/{cpf}/{start}/{end}` | CPF da sessão; datas DD-MM-YYYY (máx. 366 dias) | JSON | Query opcional `captcha`. |
| `GET /hiscreServices/historicocreditosPdf/{cpf}/{start}/{end}` | idem | PDF | Pode exigir `captcha`; mensagem de robô → `captcha_required`/`hiscre_captcha`; sem documento → `documento_indisponivel`/`hiscre_sem_documento`. |
| `GET /extratocnisservices/v2/extrato/{nit}` | NIT de `miToken.pessoa.nitPrevalente` (fallback CPF) | JSON | 200 com listas `listaVinculosTO`, `listaExtratoAnoCivilTO`, etc. |
| `GET /extratocnisservices/v2/vinculosPdf/{nit}` | idem | PDF | 200; ausência vira `cnis_documento_indisponivel`. |
| `GET /extratocnisservices/v2/remuneracoesPdf/{nit}` | idem | PDF | idem. |
| `GET /extratocnisservices/anocivilPdf/{nit}` | idem | PDF | Observado 404/JSON em cliente sem ano civil → ausência semântica. |
| `GET /extratocnisservices/dadoscompletosPdf/{nit}` | idem | PDF | 200. |
| `GET /extratocnisservices/dadoscompletos/{nit}` | idem + `timestamp` automático | JSON | 200 com `filiadoTO`, `listaEloTO`. |
| `GET /declaracaoAtividadeServices/declaracaoAtividadePdf/{cpf}` | CPF da sessão | PDF | Sem períodos de atividade → 200 JSON com erro → `documento_indisponivel`/`declaracao_sem_periodos_atividade`. |
| `GET /declaracaoBeneficioServices/declaracaoBeneficioPdf/{cpf}` | CPF da sessão (confirmado no frontend: `(0,c.Tf)().cpf`) | PDF | Corpo começa com `%PDF-` mesmo com `Content-Type: application/json`; 404/JSON de erro → `declaracao_beneficio_indisponivel`. Validado em KM-092 e KM-154. |
| `GET /calculoBeneficioServices/concalPdf/{nb}` | NB de `miToken.nbsJson.listaBeneficios` | PDF | Benefício indeferido → 200 JSON “Nenhum documento encontrado...” → `carta_nao_concedida`. |
| `GET /laudomedicoservices/pdf/{nb}` | NB da sessão e de espécie elegível (31, 32, 36, 87, 88, 91, 92, 94, 95, 96) | PDF | 404 “O Laudo Médico não foi encontrado...” → `laudo_nao_encontrado`. Validado: KM-092 4/6; KM-154 10/11. |
| `GET /crerServices/declaracaoCrerPdf/{nb}` | NB da sessão | PDF | Sem decisão de perícia médica → 200 JSON → `crer_sem_decisao_pericia_medica`. Validado: KM-092 4/7; KM-154 11/11. |
| `GET /avaliacaosocialservices/{nb}` | NB da sessão | PDF | 404 JSON `A Avaliação Social não foi encontrada para esse benefício` → `avaliacao_social_indisponivel`; 500 transitório pode ocorrer (retry); 200 retorna PDF (validado em KM-123, 7 páginas). |
| `GET /SagService/tarefa` | host ARQ; sem query | JSON | Lista de tarefas/protocolos; 200. |
| `GET /SagService/tarefa/{protocolo}` | protocolo presente na lista; query `nome` preenchido da sessão | JSON | Detalhe da tarefa/PAP. |
| `GET /consolidadorservices/pap/{protocolo}` | protocolo da lista | PDF | Upstream pode ser base64 puro; decodificado pelo client; limite atual 32 MB (PAP validado em KM-092: 2/2; KM-154 após ajuste: PDF 82 páginas, ~10,4 MB). |
| `GET /consolidadorservices/laudo-pericia/{protocolo}` | protocolo da lista | PDF | 204 sem corpo → `documento_indisponivel`/`laudo_pericia_indisponivel`. Observado 204 nos protocolos testados. |
| `GET /consolidadorservices/comprovante-interessado/{protocolo}` | protocolo da lista | PDF | 200 com `%PDF-`; validado em KM-092 (2/2) e KM-154 (1/1). |
| `GET /PericiaService/agendamento/v2` | CPF da sessão; query opcional `protocoloInss` (dígitos) | JSON | Lista de agendamentos; 200. |
| `GET /PericiaService/agendamento/v2/{agendamento}/comprovante` | id do agendamento pertencente à lista; CPF da sessão | PDF | 200 com PDF; 204 quando o agendamento não tem comprovante. Validado em KM-092 e KM-154. |
| `api_client.benefits(credentials)` | `miToken.nbsJson` | lista Python | Extração local; sem chamada HTTP. |

### Respostas semânticas e códigos

- `fetch` devolve `upstream_status` e `content_type` (`json` ou `pdf`).
- PDFs podem chegar com `Content-Type: application/json`; a detecção usa o corpo iniciando em `%PDF-`.
- Ausências esperadas não lançam exceção: `error: documento_indisponivel` + `reason` específico (`carta_nao_concedida`, `laudo_nao_encontrado`, `crer_sem_decisao_pericia_medica`, `declaracao_sem_periodos_atividade`, `declaracao_beneficio_indisponivel`, `avaliacao_social_indisponivel`, `laudo_pericia_indisponivel`, `comprovante_pedido_indisponivel`, `comprovante_pericia_indisponivel`, `cnis_documento_indisponivel`, `pap_documento_indisponivel`).
- Guardas de sessão: NB fora de `listaBeneficios` → `benefit_outside_session`; protocolo fora da lista ARQ → `protocol_outside_session`; id de agendamento fora da lista → `agendamento_outside_session`.
- Falhas de transporte/limite: `upstream_response_limit`, `upstream_invalid_json`, `upstream_invalid_pdf`, `protocol_lookup_failed`.
- HISCRE com reCAPTCHA: `captcha_required`/`hiscre_captcha`.

## CadÚnico (Dataprev)

O portal antigo `cadunico.dataprev.gov.br` foi aposentado e responde com aviso de novo
endereço; o portal atual é `https://cadunicocidadao.dataprev.gov.br/`.

Implementação: `src/dataprev` (CLI `python -m dataprev.flow --out <dir> --document all --credentials-stdin`).
O frontend é uma SPA Vite que carrega a configuração pública em `/config.json`:

- `GATEWAY_BASE_URL=https://cadunicocidadao.dataprev.gov.br/api`;
- `API_BASE_PATH=/transacional-api/v1` (API final: `https://cadunicocidadao.dataprev.gov.br/api/transacional-api/v1`);
- `CLIENT_ID=meucadunico-web-govbr`, escopo `openid email profile govbr_confiabilidades`;
- OAuth2 com PKCE S256: autorização em `/api/oauth2/authorize`, troca do code em
  `POST /api/oauth2/token` (form `grant_type=authorization_code&code&redirect_uri&client_id&code_verifier`),
  `/api/userinfo` e logout em `/api/connect/logout`.

Fluxo de credenciamento: abrir o portal novo, clicar em **Entrar** (botão da home),
resolver CPF/hCaptcha/senha no SSO gov.br e, quando aparecer, clicar em **Autorizar**
na tela de consentimento (`sso.acesso.gov.br/authorize`). O SPA troca o code e grava
`sessionStorage['auth-data'] = {accessToken, idToken, userCredentials}`; a API usa
`Authorization: Bearer <accessToken>`. Claims observados: `aud=meucadunico-web-govbr`,
`sub` com o CPF (11 dígitos), `iss` interno `*.prevnet`. O token não vai para disco
nem para o recibo.

Headers da API: `Accept: application/json`, `Content-Type: application/json`,
`CnasVersao` (padrão do frontend `1.36.00`; endpoints de PDF usam `1.36.02`).

| Ação | Método e caminho | Resposta/condicional |
|---|---|---|
| Perfis da pessoa | `GET /pessoa/{cpf}/tipos-perfil` | Lista JSON; cada item traz `identificador`, `numeroFamiliar`, `cpf` (pode vir com 10 dígitos, sem zero à esquerda; normalizar com `zfill(11)`), `tipoPerfil` `{codigo,nome}` (1=Responsável Familiar, 2=Representante Legal, 3=Integrante), `integrantesFamilia`, renda, município/UF, estado cadastral. |
| Comprovante | `GET /pdf/{numeroFamiliar}/comprovante-cadastro/{identificador}/{cpf}` com query `representanteLegal=false|true` e header `CnasVersao: 1.36.02` | JSON com `base64PDF`, `base64QRCode`, `tamanhoDoArquivo`, `familiaCadastrada`, `integrantes`, `validacaoComprovante`, dados da família. Decodificar `base64PDF`, exigir `%PDF-` e tamanho igual a `tamanhoDoArquivo`. |
| Consulta completa | `GET /pdf/{cpf}/{numeroFamiliar}/exportar-consulta-completa` com header `cnasversao: 1.36.02` | JSON `{base64PDF, familiaCadastrada, tamanhoDoArquivo}`; decodificar e validar o PDF. Pode não existir para todo cadastro → 404/`document_unavailable`. |
| Endereço/domicílio/família | `GET /familia/{numeroFamiliar}/endereco`, `/caracteristicas-domicilio`, `/informacoes-detalhadas`, `/membros` | JSONs complementares do cadastro, usados pela SPA. |
| Pessoa/mensagens | `GET /pessoa/{cpf}/informacoes-detalhadas`, `/responsavel-familiar`, `/representante-legal`, `/mensagem/.../informacao-banner` | JSONs complementares; não necessários para os dois PDFs. |
| Suporte | `GET /suporte/configuracao/carteira-documento-habilitada`, `/suporte/configuracao/decursoPrazo` | Configurações da SPA. |
| Validação pública | `GET /pdf?cod=...` e `GET /pdf/{codigo}/download-comprovante-cadastro` | Consulta/validação do comprovante pelo código de validação (rota pública). |

Validação ao vivo em 29/12/2026, com o código migrado, KM-060 (Docker/Xvfb):
credenciamento concluído, `auth-data` capturado, perfil único localizado; `comprovante`
devolveu JSON 200 com PDF válido de **806.816 bytes** (QR code e folha de validação
presentes); `consulta completa` devolveu JSON 200 com PDF válido de **259.833 bytes**.
Ambos começam com `%PDF-`; tamanho decodificado confere com `tamanhoDoArquivo`. O
recibo sanitizado fica em `KM-060-cadunico-docker/receipt.json`.

Condicionais e falhas: o portal antigo devolvia HTTP 400 com a mensagem de “versão nova
disponível” no lugar do identity; o fluxo atual não usa mais `/suporte/configuracao/token`
(a identidade vem do `sub` do Bearer). A tela de consentimento pode carregar depois do
password — o login agora espera e clica em **Autorizar**. `familiaCadastrada=false` pode
aparecer mesmo com PDF retornado; 404 na consulta completa vira `document_unavailable`.
Códigos passageiros do fluxo continuam com retry automático: `token_not_captured`,
`captcha_not_accepted`, `captcha_selection_not_confirmed`, `browser_error`.

## TSE — Certidão de quitação eleitoral

Implementação: `tse/` (worktree `capy/tse-mono-repo`, PR #35; Node 22+).
Não usa gov.br; usa autoatendimento do TSE com hCaptcha.

Payload completo (`voterSchema`, estrito):

```json
{"cpf":"00000000000","fullName":"Example Voter","dateOfBirth":"1990-01-01","motherName":"Example Parent","fatherName":"Example Parent"}
```

- `cpf`: 11 dígitos; usar o CPF da credencial Kirlia (o `pessoa.cpf` do miToken pode vir com 10 dígitos, sem o zero à esquerda).
- `dateOfBirth`: ISO `AAAA-MM-DD`; converter `dataNascimento` DD/MM/AAAA do miToken.
- `motherName` e `fatherName`: **obrigatórios** (o schema do TSE no repo passou a exigir ambos no PR #52); na prática o TSE também exige os dois para emitir. Sem `fatherName` a autenticação devolve 200 e a emissão devolve **403** (`pdf_rejected`); não adianta tentar sem o nome do pai. O validador deve marcar `payload incompleto` e buscar a fonte antes de rodar (evita gastar hCaptcha e timeout).
- Fonte dos nomes: decodificar o `miToken` do Meu INSS em memória e reutilizar `pessoa.nomeMae` e `pessoa.nomePai`; o `nomeMae` é o `motherName` e o `nomePai` é o `fatherName`. Os `miToken` observados de KM-092/KM-135 só traziam `nomeMae` e a planilha Kirlia não tem campo de pai: sem `nomePai`, obter o nome do pai em outra fonte ou não executar o TSE.
- Endpoints do serviço: `https://cad-api.tse.jus.br/eleitor-oauth/oauth/token` (POST
  form-urlencoded com `grant_type=password`, `cpf`, `nome`, `dataNascimento`, `filiacoes`,
  `token_captcha` e cabeçalho `API-Authorization`) e
  `POST /eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral`
  (Bearer do TSE, retorna `application/pdf`).
- Status públicos: `starting`, `authenticating`, `verifying`, `awaiting_user`, `issuing`,
  `completed`, `cancelled`, `captured`, `failed`.
- Condicionais observadas em 29/12/2026: o launcher CDP novo (`TSE_BROWSER_LAUNCH=cdp`,
  padrão do repo) e o modelo padrão ember `meta/muse-ember-1.1` resolvem o hCaptcha e o
  TSE aceita a autenticação (`auth_http=200`, `provider_pass=true`). Com payload completo
  (`cpf`, `fullName`, `dateOfBirth`, `motherName` e `fatherName`) e
  `TSE_EMISSION_MODE=http`, a emissão devolveu `pdf_http=200`, status `completed` e PDF
  `quitacao-eleitoral-<uuid>.pdf` de 238.162 bytes, com `%PDF-` e `%%EOF`, em ~46 s.
  Teste controlado com o mesmo eleitor: payload completo (com `nomeMae` e `nomePai`) ->
  `auth_http=200`, `pdf_http=200` e PDF de 238.162 bytes; removendo apenas `nomePai` ->
  `auth_http=200`, mas `pdf_http=403` (`pdf_rejected`). O payload montado do `miToken`
  da KM-092/KM-135 (sem `nomePai`; a planilha Kirlia também não tem campo de pai)
  autenticou 200 e falhou na emissão com 403; no modo `browser` o frontend não disparou
  o POST da certidão e o fluxo terminou em `pdf_wait_timeout` (240 s). O 403 é falta de
  filiação completa no payload, não nível da conta: os tokens de acesso INSS observados
  têm `level=bronze`, mas o TSE não consome o token gov.br no autoatendimento. O 401
  antigo (`{"error":"unauthorized","error_description":"Invalid captcha"}`) era o
  token de hCaptcha invalidado pelo launcher `playwright`; com `TSE_BROWSER_LAUNCH=cdp`
  a autenticação passa.
- Saída: um PDF `quitacao-eleitoral-<uuid>.pdf` em `TSE_OUTPUT_DIR` (modo 600), até 10 MiB.

## MTE / Emprega Brasil — Seguro-Desemprego, CAGED e RAIS

Fonte web: `https://empregabrasil.trabalho.gov.br/trabalhador/`; configuração pública
`config.json`:

- OAuth gov.br: `CLIENT_ID=code.servicos.mte.gov.br`, `LOGIN_URI=https://sso.acesso.gov.br`,
  escopos `openid email profile govbr_confiabilidades`, PKCE S256.
- APIs: `https://mte.api.dataprev.gov.br/apis/` + `ectpsservices` (CTPS/CAGED/RAIS),
  `sdservices-v2` (Seguro-Desemprego), `sdcservices-v2`, `abonoservices-v2`,
  `imoservices-v2/` (troca do code: `govbr/spme/token?code&state&codeVerifier&redirectUri`).
- Após o retorno à aplicação, o token fica em `sessionStorage` como `access-token` e é
  enviado como `Authorization: Bearer`; chamadas `API_IMO` levam também `tokenIMO`.
- Os portais MTE são separados do Meu INSS: exigem login próprio no gov.br (pode pedir
  consentimento e, se a conta tiver 2FA, código adicional).

### CAGED e RAIS

| Ação | Método e caminho | Resposta/condicional |
|---|---|---|
| Registrar acesso CTPS | `POST /ectpsservices/v4/trabalhador/{cpf}/registrar/acesso` corpo `{cpf, plataforma:"WEB", tokenDispositivo:<access-token>}` | Chamado quando não há `acesso-ctps`; retorno usado como confirmação de acesso. |
| Dados do trabalhador | `GET /ectpsservices/v4/trabalhador/{cpf}` | JSON com dados do trabalhador, incluindo PIS/NIT e data de nascimento usados nos extratos. |
| Extrato CAGED | `GET /ectpsservices/v1/caged/extrato/nit/{pis}/dataNascimento/{data}` | JSON/lista de vínculos CAGED. |
| PDF CAGED | `POST /ectpsservices/v1/caged/relatorio/nit/{pis}/dataNascimento/{data}` | PDF `extrato-caged.pdf` (frontend salva a resposta; pode ser PDF ou base64). |
| Extrato RAIS | `GET /ectpsservices/v1/caged/extrato/rais/nit/{pis}/dataNascimento/{data}` | JSON/lista de vínculos RAIS. |
| PDF RAIS | `POST /ectpsservices/v1/caged/relatorio/rais/nit/{pis}/dataNascimento/{data}` | PDF `extrato-rais.pdf`; aceita filtros opcionais `tipoDocumentoIdentificacao`, `numeroIdentificacao`, `dataAdmissao`, `dataDesligamento` para vínculo específico. |

Condicional: o formato da data de nascimento no path é definido pelo helper do frontend;
o validador tenta formatos usuais (DDMMYYYY/YYYYMMDD/ISO/DD-MM-YYYY) e registra apenas o
formato escolhido, sem expor PIS ou data.

### Seguro-Desemprego

| Ação | Método e caminho | Resposta/condicional |
|---|---|---|
| Listar requerimentos | `GET /sdservices-v2/portal/requerimento/consultarRequerimentosPeloCpf/{cpf}` com query `consultarRequerimentosModalidadeFormal=true`, `...Bolsa=true`, `...Domestico=true`, `...Pescador=true`, `...Resgatado=false` | Lista JSON de requerimentos (modalidades formal, bolsa, doméstico, pescador). |
| Detalhar requerimento | `GET /sdservices-v2/requerimento/{modalidade_path}/{numero}` | JSON do requerimento, parcelas e vínculos; `modalidade` do item é objeto `{codigo, descricao}`: 0→`formal`, 1→`domestico`, 3→`bolsa` (adiciona `/obterpornumero`), 4→`pescador`. O código 0 é válido e não pode ser tratado como ausência. Validado com `numeroRequerimento` + `formal`. |
| Avisos | `GET /sdservices-v2/avisotrabalhador/{modalidade_path}/{codigo}` e `POST .../ciencia` | Avisos/ciência do trabalhador. |

Validação ao vivo em 29/12/2026 (KM-092, KM-154, KM-060 e KM-001, Docker com Xvfb):
login gov.br com hCaptcha concluído; `POST /v4/trabalhador/{cpf}/registrar/acesso`
devolveu 200 e `GET /v4/trabalhador/{cpf}` devolveu 200 com `pis` de 11 dígitos sem
formatação e `dataNascimento` ISO na KM-060.

CAGED/RAIS: apenas formatos de data só com dígitos (`DDMMYYYY` e `YYYYMMDD`) alcançam o
serviço; formatos com hífen recebem 401 `URI not allowed` no gateway e a barra produz
404. O fallback `POST /v1/caged/relatorio` com `DDMMYYYY` devolveu 200 com PDF válido
em KM-092 (25.256 bytes, 1 página), KM-154 (25.761 bytes, 1 página) e KM-060 (26.108
bytes, 1 página), todos com `%PDF-` e conteúdo “Relação de vínculos”/datas/PIS. Em KM-001
o mesmo PDF devolveu 204 sem corpo, assim como RAIS e Seguro-Desemprego; nessa conta o
`GET /v1/caged/extrato` também não retornou JSON (`no_format_accepted`). Portanto o MTE
distingue ausência (204) de erro no endpoint JSON: em KM-092, KM-154 e KM-060 o
`GET /v1/caged/extrato` devolve HTTP 500 (`RESTEASY<num>: Unable to invoke request`), e
RAIS (`GET` extrato e `POST` relatório) devolve HTTP 500 `Erro interno` nesses clientes
que têm CAGED, mesmo com credenciais diferentes funcionando no login — a causa não é a
credencial Kirlia.

Seguro-Desemprego: KM-092 e KM-154 devolveram lista 204 vazia; KM-060 devolveu 200 com
2 requerimentos (modalidade código 0, “Trabalhador Formal”). O detalhe
`GET /sdservices-v2/requerimento/formal/{numeroRequerimento}` devolveu 200 nos dois
itens, com chaves de parcelas, vínculos, dados bancários e recursos; contagens: 4 e 5
parcelas. O detalhe fica salvo em `seguro-desemprego-N.json` e o recibo registra apenas
status, chaves e contagem de parcelas.

Transporte: neste ambiente o Python `requests` falha em `mte.api.dataprev.gov.br` com
`SSLV3_ALERT_HANDSHAKE_FAILURE` (host e container), enquanto `curl -K -` alcança as APIs.
O validador monta URL, cabeçalhos e corpo JSON no stdin do `curl`, sem colocar token ou
PII em `argv`; o script registra status HTTP, chaves, contagens e mensagens de erro
sanitizadas em `receipt.json`.

## Evidências de validação ao vivo (credenciais Kirlia)

| Cliente | Documentos validados | Observações |
|---|---|---|
| KM-092 | CNIS JSON + 4 PDFs; Declaração de Benefício; 4 laudos; 4 CRER; PAP 2/2; comprovante de pedido 2/2; comprovante de perícia; lista de agendamentos | Declaração de Atividade ausente; Avaliação Social 0/7; laudo-perícia 204; PAPs com 114 e 34 páginas. |
| KM-154 | CNIS JSON + 3 PDFs; Declaração de Benefício; 10 laudos; 11 CRER; PAP (82 páginas, ~10,4 MB após limite 32 MB) | Declaração de Atividade ausente; ano civil ausente; Avaliação Social 0/11. |
| KM-123 | Avaliação Social em PDF (7 páginas) para BPC LOAS Deficiência indeferido | Confirma o caminho positivo do endpoint de Avaliação Social. |
| KM-092 / KM-135 | TSE (histórico) | Com `TSE_BROWSER_LAUNCH=playwright` o TSE devolvia HTTP 401 `Invalid captcha`; com o launcher CDP novo a autenticação passou (HTTP 200) e a emissão do PDF foi validada com payload completo em modo `http` (238.162 bytes, 1 PDF). |
| KM-060 | CadÚnico (portal novo `cadunicocidadao.dataprev.gov.br`) | Login OAuth PKCE, comprovante PDF 806.816 bytes e consulta completa PDF 259.833 bytes validados; `src/dataprev` migrado. |
| KM-092, KM-154, KM-060, KM-001 | MTE/Emprega Brasil | Login gov.br e CTPS (KM-060) validados; PDF do CAGED emitido em KM-092 (25.256 bytes), KM-154 (25.761) e KM-060 (26.108), todos 1 página; KM-001 devolveu 204 em CAGED PDF/RAIS/Seguro. `GET` do extrato CAGED e RAIS responderam 500 nos clientes com CAGED (KM-092/154/060), indicando falha do endpoint, não da credencial. Seguro-Desemprego: lista 204 em KM-092/154 e 200 com 2 requerimentos em KM-060; detalhe `formal/{numero}` 200 nos dois itens (4 e 5 parcelas). |

## Scripts da pipeline (máquina local)

- `pipeline_documentos.py --code KM-xxx --stages inss,cadunico,tse,mte`: orquestra todas as etapas em sequência e grava `KM-xxx-pipeline-receipt.json` + logs sanitizados por etapa.
- `C:/Users/Gabriel/.capy/work/inss-pipeline/validate_docs.py --code KM-xxx`: pacote INSS (CNIS, declarações, laudos, CRER, avaliação social, PAP, comprovantes, agendamentos).
- `validate_social.py --code KM-xxx`: varre Avaliação Social por NB com retry de 500.
- `validate_pap.py KM-xxx`: revalida PAP grande após ajuste de limite.
- `validate_extras.py --code KM-xxx --only cadunico|tse|both`: CadÚnico e TSE.
- `validate_mte.py --code KM-xxx`: Emprega Brasil (CAGED/RAIS/Seguro-Desemprego).
- `kirlia_sheet.py`: leitura flexível da planilha Kirlia; em 29/12/2026 a aba `Concessões` estava com cabeçalho reduzido (sem as colunas antigas `Resultado` etc.), então os validadores leem apenas `Código`, `CPF` e `Senha Meu INSS` sem alterar a planilha.
