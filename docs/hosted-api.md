# Hosted browser-login API

`inss-hosted` is the browser/login side of Meu INSS access. It queues login jobs,
runs the validated browser-to-HTTP login, and returns the short-lived OAuth
authorization code issued by INSS. It does not exchange the code, keep INSS
sessions, validate sessions, or proxy data requests. The client or another
service exchanges the code directly with INSS and makes the official API
requests.

The deployed API uses one Uvicorn process. A database transaction allows one
browser job at a time; up to 16 jobs wait globally and four per client. Do not
start API replicas until worker coordination is distributed too.

All `/v1/*` requests require `Authorization: Bearer <client key>`. Keys identify
separate owners: a job from another client returns 404. Only `GET /healthz` is
public. TLS terminates at Caddy; the container port binds to host loopback.
Access logs are disabled in the application.

| REST operation | Input / behavior |
|---|---|
| `POST /v1/auth/jobs` | JSON `cpf`, `password`; optional `Idempotency-Key` header; returns 202 and `job_id` |
| `GET /v1/auth/jobs/{job_id}` | `queued`, `running`, `succeeded` with `oauth_code`, or `failed` with sanitized `code` |
| `GET /healthz` | Public health check, including login-worker liveness |

Example success polling response:

```json
{
  "job_id": "opaque",
  "status": "succeeded",
  "created_at": 1760000000.0,
  "queue_position": null,
  "oauth_code": "short-lived-code",
  "code": "ok",
  "timing": {"elapsed_ms": 38000}
}
```

## Client-side flow after `oauth_code`

The client must exchange the code directly with INSS; the login service never
receives the resulting `access_token` or `miToken`.

1. Exchange the code:
   `GET https://vip-pmeuinss-api.inss.gov.br/apis/govbrservices/token/{oauth_code}/clientid/autorizar.meu.inss.gov.br?redirectURL=https://meu.inss.gov.br/`
   with `Accept: application/json`, `Origin: https://meu.inss.gov.br`,
   `Referer: https://meu.inss.gov.br/`, and fresh `userId`/`sessionId` tracking
   headers. The response JSON contains `access_token`.
2. Bootstrap `miToken`:
   `GET https://vip-pmeuinss-api.inss.gov.br/apis/usuarioservices/info/{cpf}?refreshPedidos=false`
   with `Authorization: Bearer <access_token>` and `miToken: undefined`. The
   response JSON contains `miToken`.
3. Validate the session directly at INSS by repeating the `info` GET with both
   `Authorization: Bearer <access_token>` and `miToken: <miToken>`; HTTP 200
   means the session is valid and returns the account data/benefits.
4. Call any other official INSS endpoint directly with those two headers. Use
   `inss.api_client.exchange_code(oauth_code, cpf)` to perform steps 1-2, then
   `inss.api_client.fetch(credentials, path, query)` for allowlisted, bounded
   requests with token redaction.

The claims carried by `access_token` and `miToken` (identity, GOV.BR level and
scopes, `pessoa`, `perfil`, benefits, and requests) are catalogued in
[token-claims.md](token-claims.md). They are snapshots from token issuance, not
a substitute for official endpoints or payment history.

Never log or persist the OAuth code, `access_token`, `miToken`, CPF, password or
cookies. Send the headers only to `https://vip-pmeuinss-api.inss.gov.br/apis`.
The OAuth code is single-use and short-lived; failed logins return no code.

Queued credentials and stored OAuth codes are encrypted with Fernet in SQLite.
The queue expires after ten minutes; passwords are removed from storage at claim
and discarded from the isolated worker at completion. Failed logins are not
retried automatically. A worker is limited to 240 seconds. Successful jobs and
their encrypted OAuth codes are pruned after 24 hours; there is no session store,
renewal endpoint, credential export, catalog, request proxy or remote MCP mount.

Deploy using `deploy/Dockerfile`, `deploy/compose.yml` and `deploy/seccomp.json`.
Set real configuration in the protected server file `secrets/service.env`; the
example contains no usable credentials. Back up `INSS_ENCRYPTION_KEY` securely if
queued credentials and pending OAuth codes must survive recovery.
The browser remains native Google Chrome 156.0.8078.79 through ManagedBrowser/CDP,
default context, Xvfb and the reference font files. Fast interactions and image
batching with per-round fallback remain enabled. The container keeps the Chrome
sandbox; the supplied seccomp profile enables its namespace syscalls.
The seccomp file is the [Playwright 1.64.1 profile](https://github.com/microsoft/playwright/blob/v1.64.1/utils/docker/seccomp_profile.json).

## Direct INSS endpoints (client catalog)

After exchanging the code, the client can call the official endpoints below with
only the session credentials returned by `inss.api_client.exchange_code`:
`Authorization: Bearer <access_token>` and `miToken: <miToken>`. All paths go to
`https://vip-pmeuinss-api.inss.gov.br/apis`, except `/SagService/tarefa`, which
uses `https://vip-pmeuinss-arq.inss.gov.br/apis`.

```python
from inss import api_client

credentials = api_client.exchange_code(oauth_code, cpf)
benefits = api_client.benefits(credentials)
extrato = api_client.fetch(credentials, '/extratocnisservices/v2/extrato/{nit}', {})
carta = api_client.fetch(credentials, '/calculoBeneficioServices/concalPdf/{nb}', {})
```

Placeholders are filled from the session and never from caller-supplied CPF/NIT:
`{cpf}` and `{nit}` come from the validated session token; `{nb}` must belong to
`nbsJson.listaBeneficios`; for laudo médico the NB must also be in the eligible
species list; `{protocolo}` must belong to the task list returned by
`/SagService/tarefa`. Dates use `DD-MM-YYYY` and a window may span at most 366
days. Only the queries listed below are accepted.

| Endpoint (literal placeholder path) | Response | Rules |
|---|---|---|
| `GET /usuarioservices/info/{cpf}` | JSON | `refreshPedidos=false`; returns account data with token fields removed. |
| `GET /hiscreServices/historicocreditos/{cpf}/{start}/{end}` | JSON | Optional query `captcha=<reCAPTCHA token>`. |
| `GET /hiscreServices/historicocreditosPdf/{cpf}/{start}/{end}` | PDF | Optional query `captcha=<reCAPTCHA token>`; token is single-use. |
| `GET /calculoBeneficioServices/concalPdf/{nb}` | PDF | NB in session; absent for a denied benefit (INDEFERIDO). |
| `GET /laudomedicoservices/pdf/{nb}` | PDF | NB in session and in the laudo species list (31, 32, 36, 87, 88, 91, 92, 94, 95, 96). |
| `GET /crerServices/declaracaoCrerPdf/{nb}` | PDF | NB in session; CRER is the medical-pericia decision notice. |
| `GET /declaracaoAtividadeServices/declaracaoAtividadePdf/{cpf}` | PDF | CPF filled from session. |
| `GET /declaracaoBeneficioServices/declaracaoBeneficioPdf/{cpf}` | PDF | Declaração de Benefício (Consta/Nada Consta); CPF filled from session. |
| `GET /avaliacaosocialservices/{nb}` | PDF | NB in session; absent when no social assessment was issued. |
| `GET /extratocnisservices/v2/extrato/{nit}` | JSON | NIT from `miToken.pessoa.nitPrevalente`, falling back to CPF. |
| `GET /extratocnisservices/v2/vinculosPdf/{nit}` | PDF | Same NIT rule. |
| `GET /extratocnisservices/v2/remuneracoesPdf/{nit}` | PDF | Same NIT rule. |
| `GET /extratocnisservices/anocivilPdf/{nit}` | PDF | Same NIT rule. |
| `GET /extratocnisservices/dadoscompletosPdf/{nit}` | PDF | Same NIT rule. |
| `GET /extratocnisservices/dadoscompletos/{nit}` | JSON | Same NIT rule; the client appends `timestamp` automatically. |
| `GET /SagService/tarefa` | JSON | ARQ host; lists the session's administrative tasks/protocols with status, step and dates. |
| `GET /SagService/tarefa/{protocolo}` | JSON | Detail of one task/PAP: status, dates, `comentarios`, interested parties and `anexosTarefas` metadata; protocol must be in the list; `nome` is filled from the session. |
| `GET /consolidadorservices/pap/{protocolo}` | PDF | Protocol must be in the task list; upstream body is raw base64 and the client decodes it. |
| `GET /consolidadorservices/laudo-pericia/{protocolo}` | PDF | Protocol must be in the task list; HTTP 204 is mapped to an unavailable document. |
| `GET /consolidadorservices/comprovante-interessado/{protocolo}` | PDF | Protocol must be in the task list. |
| `GET /PericiaService/agendamento/v2` | JSON | CPF filled from session; optional query `protocoloInss=<digits>`. |
| `GET /PericiaService/agendamento/v2/{agendamento}/comprovante` | PDF | Agendamento id must belong to the session's agendamento list; CPF filled from session. |
| `api_client.benefits(credentials)` | Python list | Session benefits extracted from `miToken.nbsJson`; no extra request. |

### Response shapes and unavailable documents

`fetch` returns a dictionary with `upstream_status` and `content_type`
(`json` or `pdf`). A successful PDF has `body` (decoded PDF bytes); a successful
JSON response has `data` with token fields and supplied tokens redacted. PDF
responses are capped at 8 MB, except PAP processes, which may reach 32 MB. PDF
endpoints often send `Content-Type: application/json` even when the body starts
with `%PDF-`; do not use the header alone to detect a PDF.

Semantic absences are expected results, not integration failures; `fetch`
returns them instead of raising:

| Document | Upstream response | `error` | `reason` |
|---|---|---|---|
| Carta de concessão | HTTP 200 JSON `{httpCode: 404, result: "Nenhum documento encontrado para o benefício digitado."}` | `documento_indisponivel` | `carta_nao_concedida` |
| Laudo médico | HTTP 404 text `O Laudo Médico não foi encontrado para esse benefício` | `documento_indisponivel` | `laudo_nao_encontrado` |
| CRER | HTTP 200 JSON `{httpCode: 404, result: "Até o presente momento este benefício não possui Comunicado de Decisão de Perícia Médica"}` | `documento_indisponivel` | `crer_sem_decisao_pericia_medica` |
| Declaração de atividade | HTTP 200 JSON `{httpCode: 404, result: "... Não foram encontrados períodos de atividades ..."}` | `documento_indisponivel` | `declaracao_sem_periodos_atividade` |
| Declaração de Benefício | HTTP 404 JSON ou erro sem PDF reconhecida | `documento_indisponivel` | `declaracao_beneficio_indisponivel` |
| Avaliação social | HTTP 404 JSON `{msg: "Documento não emitido."}` | `documento_indisponivel` | `avaliacao_social_indisponivel` |
| Laudo de perícia | HTTP 204 sem corpo | `documento_indisponivel` | `laudo_pericia_indisponivel` |
| HISCRE PDF com reCAPTCHA | HTTP 200 JSON `{mensagem: "Confirme que você não é um robô."}` | `captcha_required` | `hiscre_captcha` |
| HISCRE PDF sem documento | HTTP 200 JSON `{mensagem: ...}` | `documento_indisponivel` | `hiscre_sem_documento` |
| CNIS PDF / PAP JSON de erro | JSON de erro ou resposta sem PDF reconhecida | `documento_indisponivel` | `cnis_documento_indisponivel` / `pap_documento_indisponivel` |

The absent result also carries `message` with the sanitized upstream message and
preserves `upstream_status`. These semantics map directly to what the client
should tell a customer:

- **Carta:** a denied request (INDEFERIDO) has no concession letter; a granted and
  later terminated benefit (CESSADO) has one. In the live sample, 4/6 NBs had a
  letter; the two missing ones were the two INDEFERIDO benefits.
- **Laudo:** absence can occur even for an eligible species (an eligible NB had
  the 404 text while another INDEFERIDO NB had a laudo). Species outside the list
  above are not offered by the laudos page and also return the same 404 when
  called directly.
- **CRER:** a benefit without a medical-pericia decision (for example, pensão por
  morte, species 21) returns the 200/JSON 404 message. Denied medical benefits can
  still have a CRER.
- **Declaração de atividade:** a citizen with no activity periods has no PDF;
  this is expected and depends on the account.

HTTP errors other than the recognized 404 cases return `error: "upstream_http_error"`.
Malformed PDFs (not the recognized JSON absence envelope), oversized bodies and
invalid input raise `ApiError` with codes such as `upstream_invalid_pdf`,
`upstream_response_limit`, `benefit_outside_session`, `protocol_outside_session`
and `invalid_dates`.

### HISCRE credits and payment fields

HISCRE is protected by reCAPTCHA when the frontend flag is active. Without a
valid token the JSON endpoint can return HTTP 200 with an empty `creditosTO` even
when the account has credits, and the PDF endpoint returns the JSON message
`Confirme que você não é um robô.`. Supply a challenge-v2 token for the
`consultar_hiscre` action as `query={"captcha": "<token>"}` on the base path (not
`/captcha-silencioso`). Tokens expire in about two minutes and are single-use:
request a fresh token for each JSON or PDF call. With a valid token, live
validation on 2026-12-21 returned 13 credits and all 13 had both payment objects
populated:

- `creditosTO[].meioPagamentoTO`: `codigo`, `nome`, `siglaMeioPagamento`.
- `creditosTO[].orgaoPagadorTO`: `idAAP`, `nmAAP`, `aps` (unit/organic data),
  `instituicaoBancaria` (`idBancoCentral`, `nmBancoAbrev`,
  `nuAgenciaDepositoDV`, `nuCTADepositoDV` and related fields), `municipio`
  (`nmMunicipio`, `uf.sgUF`), `teEndereco`, `nmBairro`, `sgUF` and
  `microRegiao.idMicroRegPrev`. In that account the numeric
  `nuAgenciaDeposito`, `nuBancoDeposito` and `nuCTADeposito` fields were zero;
  inspect the fields per credit rather than assuming one fixed bank layout.

Never log or persist the OAuth code, `access_token`, `miToken`, CPF, password,
captcha token or returned PDFs containing personal data.

## Validation

Offline tests cover the encrypted queue, single browser claim, password removal,
encrypted OAuth-code delivery, owner isolation, job idempotency, input bounds,
security headers, and the absence of session/credential/request/MCP routes.
Client-side tests cover the direct code exchange, `miToken` bootstrap, official
host pinning, allowlisted paths, its absence codes, response limits and token
redaction. Live validation on 2026-12-21 exercised the client catalog directly
against INSS: CNIS JSON and four PDFs, PAP task list and 13/13 decoded base64
PDFs, CRER 5/6, laudo 4/5 eligible, declaration absence, and HISCRE with a
reCAPTCHA challenge token (13 credits, all 13 with `orgaoPagadorTO` and
`meioPagamentoTO`). Earlier live revalidation with a new OAuth code and direct
INSS token exchange was confirmed from Google Cloud Run in southamerica-east1.
