# Integrações de serviços públicos

Automações que falam com serviços do governo brasileiro, cada uma com sua própria
execução e seu próprio contêiner, compartilhando o núcleo de login e captcha.

| automação | caminho | runtime | o que faz |
|---|---|---|---|
| Meu INSS | `src/inss/` | Python | login GOV.BR, informações do segurado e pedidos de crédito |
| CadÚnico (Dataprev) | `src/dataprev/` | Python | credenciamento no gateway e download do comprovante e da consulta ([doc](docs/dataprev.md)) |
| Comprasnet | `src/comprasnet/` | Python | valida o mesmo login GOV.BR no Comprasnet |
| Certidão eleitoral (TSE) | `tse/` | Node | solicita e baixa a certidão de quitação eleitoral ([README](tse/README.md)) |

O núcleo compartilhado são `src/captcha/` (navegador Chrome/Xvfb e solver 3×3 de
hCaptcha) e `src/auth/` (SSO GOV.BR, handoff de senha, diagnóstico de página).
`runner.py` mantém o comando do INSS.

[`inss-query` and the MCP](docs/inss-query.md) share the browser-to-HTTP login:
Chrome handles bootstrap, CPF and captcha, then closes before password/API login.
The default query requests one recent API year of payments and no PDFs. Select
dates, omit payment history or request specific documents. Use
`--include-statement` (or MCP `include_statement=True`) to solve the HISCRE
reCAPTCHA and save the official statement PDF. Failed windows and documents are
reported alongside successful results. The login-only
[`inss-login-http` command](docs/auth-http.md) remains available separately.

## Setup

Install `uv`, Google Chrome (`/usr/bin/google-chrome`), Xvfb, and `poppler-utils`
(provides `pdftotext` for parsing concession letters). Copy
`.env.example` to `.env` and set `GOVBR_CPF`, `GOVBR_PASSWORD` and `OPENROUTER_API_KEY`
locally. `.env`, browser profiles, and run outputs are ignored by Git.

## Run

```bash
uv run inss-query --env-file .env --out runs/customer
```

Set `GOVBR_CPF`, `GOVBR_PASSWORD` and `OPENROUTER_API_KEY` in the ignored local
`.env`, or use the supported in-memory credential input. `inss-extract` is an
alias for `inss-query`. The original browser workflow remains available through
`inss-browser-legacy` and `python runner.py`; the following browser-specific
options and consent behavior describe that legacy command.
The legacy CLI accepts `--profile-dir`, `--cdp-port`, `--cdp-url`, and `--max-rounds`.
If GOV.BR requests consent for `Meu INSS - Site`, the workflow clicks **Autorizar**
by default, granting the personal-data sharing shown on that screen. It then
waits for the Meu INSS domain before collecting tokens and querying the APIs.
Outputs include a receipt, JSON credit and benefit data, CSV exports, and
challenge screenshots.
The browser profile and outputs contain sensitive session and customer data.
Credit history uses five consecutive, nonoverlapping 12-month windows by
default. The newest window ends on the run date; older windows cover complete
calendar months.

For Comprasnet, add `COMPRASNET_PASSWORD` to the ignored `.env`, then run:

```bash
uv run comprasnet-login --cpf YOUR_CPF --out runs/comprasnet \
  --model meta/muse-spark-1.3 --reasoning-effort minimal
```

This checks that the GOV.BR button leads through the captcha and password
stages to `https://www.comprasnet.gov.br/intro.htm`. It writes a receipt and
challenge images under `--out`; it does not retrieve account data.

## Local MCP tool

Run `uv sync`, then register the absolute path to `.venv/bin/inss-mcp` as a
**stdio** MCP server in your chat client. It exposes `get_inss_payments(cpf,
password="", years=1, ...)`. Supply the password per call or omit it to use
`GOVBR_PASSWORD` from the local environment/file. Per-call credentials reach the
shared `inss.query` worker over stdin and are not added to files, environment
variables, command arguments or tool results. The server uses a fresh temporary browser profile and
removes the raw extraction files after producing the payment summary.

`benefits` lists every benefit in the current session, including benefits without
medical-report eligibility. Each payment includes `benefit_number`, so callers
can group credit records by NB. A listed benefit may have no credits in the
requested period; listing is not a promise of payment records.

The shared query defaults to one recent credit-history API window. `years=5`
explicitly requests five windows. Use both `start_date` and `end_date` for an
ISO date range, or `include_payments=False` to omit payment history.

The shared login classifies GOV.BR errors without exporting HTML, tokens or
request bodies. Known authentication failures return `error_code` and `error`
from the MCP, without payment data. CLI failures exit with code 3 and save a
sanitized diagnostic in `receipt.json`:

- `invalid_credentials`: captured GOV.BR message “Usuário e/ou senha inválidos.”
  and/or provider code `ERL0003900`. GOV.BR does not distinguish a wrong CPF from
  a wrong password in this message.
- `two_factor_required`: the captured second-factor heading plus a visible
  `input#otpInput[name="otpInput"]`. The workflow stops for the access code;
  it does not submit a code or change remembered-device settings.

Unknown messages and timeouts are not classified as either case. The detectors
are based on real screens captured on 2026-10-27, with credential-free
reconstructions under `tests/fixtures/govbr-*.html`. See
[GOV.BR's description of two-step verification](https://acesso.gov.br/faq/_perguntasdafaq/oqueautenticacao2fatores.html)
for the password-then-app-code flow.

Letters are opt-in: use `include_letters=True` to download every session
**carta de concessao**, or `letter_benefit_numbers=["NB_FROM_LIST"]` to select
benefits. CLI PDFs are saved in `--out`; MCP PDFs are
kept under `runs/mcp/inss-*/` (or `INSS_DOCUMENTS_DIR`) and returned as
`concession_letters[].file_path`.
These private local files remain after the call, so the desktop client can open
them. Delete the corresponding run directory when the documents are no longer
needed. Failed or unavailable letters include their HTTP status and an error;
they do not discard the payment results.

Each CLI/MCP result includes `medical_reports`: the benefits offered by the
logged-in site's **Laudo Médico e Avaliação Social** page. This list comes from
`miToken.nbsJson.listaBeneficios`, filtered to the same benefit types as the site;
there is no separate listing request. It includes the NB, benefit name/type,
status and source benefit/decision dates. These dates are not examination dates.
`availability: "not_checked"` means the PDF has not been requested: an entry can
still return HTTP 404. Listing does not download medical reports.

To download a chosen report, call `get_inss_payments(cpf, password,
medical_report_nb="NB_FROM_LIST")`, or add `--medical-report-nb NB_FROM_LIST` to
the CLI command. This uses `GET /apis/laudomedicoservices/pdf/{NB}` with both
session tokens, and rejects NBs outside the session's medical-report list.
`medical_report` returns the HTTP status and `file_path` (MCP) or `file` (CLI),
or an error without discarding payments. PDFs are validated by their `%PDF-`
signature because this endpoint can return a PDF labelled `application/json`.
MCP medical PDFs remain private under `runs/mcp/inss-*/`, like concession letters.
Each MCP call performs a fresh login and the existing extraction; tokens are
not cached between listing and choosing a report. Social evaluations are not
downloaded by this option.

`concession_letters[].parsed` contains labelled customer/benefit fields, initial
monthly amount (an exact decimal string in BRL), dates, bank details and credit
notices. Dates use ISO format. Missing fields stay null and `parse_status` marks
partial extraction. The original text is included for review, including any
calculation tables not mapped to structured fields. Scanned documents require
OCR, which is not included. Parsing uses local Poppler, with no model call.

`token_validity` reports issuance, declared expiry and remaining seconds for
both session tokens, plus the shortest remaining lifetime. It contains no raw
tokens. This is a snapshot of JWT claims, not a guarantee of future validity:
revocation can happen earlier. No session token is retained for reuse.
The claims inside `access_token` and `miToken` (GOV.BR level/scopes, person,
profile, benefits and requests) are documented in
[docs/token-claims.md](docs/token-claims.md).

The tool returns the source payment status, paid flag, bank-return flag,
payment date, validity dates, and amount. These fields should not be treated
as independent confirmation that money is currently available at the bank.
Because the password comes from chat, the chat client and its conversation
history can see it; use this only in a client whose handling of credentials
you accept. Set the client's tool timeout to at least five minutes.

## Docker

```bash
docker build -t captcha-inss:local .
python3 docker_run.py --cpf YOUR_CPF --out runs/customer \
  --model meta/muse-ember-1.1 --reasoning-effort minimal
```

To validate Comprasnet inside the same image:

```bash
docker run --rm --init --user "$(id -u):$(id -g)" \
  --security-opt "seccomp=$PWD/docker-seccomp.json" --shm-size 1g \
  --env-file .env --mount "type=bind,src=$PWD/runs,dst=/app/runs" \
  --entrypoint comprasnet-login captcha-inss:local \
  --cpf YOUR_CPF --out runs/comprasnet \
  --model meta/muse-spark-1.3 --reasoning-effort minimal
```

The image includes Chrome and Xvfb. The launcher runs the entire workflow
inside Docker with its own temporary browser profile; no host browser or CDP
connection is used. Only `.env` and the `runs/` output mount come from the host.
Run the launcher with `python3`; host Chrome, Xvfb, and Python packages are unnecessary.
The bundled seccomp profile comes from Playwright's Docker configuration and
permits Chrome's namespace sandbox with a non-root user.

The image also installs Noto/DejaVu/emoji, Open Sans, Ubuntu, and Fira fonts.
The initial minimal font installation repeatedly reached a successful hCaptcha
verdict but GOV.BR rejected the submitted token. Matching the desktop font
set resolved the rejection in our tests; GOV.BR's internal rejection reason
is not exposed. Font packages downloaded from Ubuntu and Pop!_OS are pinned
and checked with SHA-256 during the build.

Validated locally with everything inside Docker on bridge networking, using
only the output bind mount: full login, customer HTTP 200, and matching credit
and benefit records. Historical windows without records still return the
expected HTTP 404 responses.

Use a Linux x86-64 Docker host and run the launcher as a regular non-root user
with Docker access. No host Chrome, Xvfb, or fonts are required. A cloud VPS
must be validated separately: packaging the browser does not guarantee that
GOV.BR accepts the VPS's public IP and environment.

For the investigation, environment recipe, and reuse checklist, see
[Running a complete browser workflow inside Docker](docs/docker-browser.md).

## Check

```bash
uv run --locked --extra hosted pytest -q
```

After changes to browser, captcha, login, or API code, run the full CLI flow
with the local credentials. A valid run completes both captcha phases when
present, submits the password, receives HTTP 200 for customer info, and checks
the credit-window statuses and returned records against the known baseline.

### Experimento Android sem solver

O teste isolado de login nativo com CDP está em [experiments/android_cdp](experiments/android_cdp/README.md). Ele não altera o fluxo padrão e interrompe diante de captcha visual ou verificação em duas etapas.

## Validação real e conhecimento

Testes contra os portais de verdade vivem em [`validation/`](validation/README.md): os
scripts que medem (captura de desafios, replay por configuração de modelo, coletor de
métricas) e os resultados agregados, sem dado pessoal. É o que sustenta as afirmações de
desempenho — nunca o documento entregue, o CPF ou o `.env`.

O que aprendemos rodando isso fica em [`knowledge/`](knowledge/README.md): um arquivo por
achado, com data, confiança da evidência e o número que o apoia, mais o benchmark por
automação. Achados de ambiente entram lá mesmo quando são só pista, porque saber que
"falhou no Azure e passou na AWS" evita uma tarde de depuração no lugar errado.

## API de login hospedada

O serviço `inss-hosted` faz apenas o login no browser e devolve o `oauth_code`
emitido pelo INSS; ele não troca o code, não mantém sessão INSS, não valida sessão
e não faz requisições de dados. O consumidor (client side ou outro serviço) troca
o `oauth_code` diretamente no endpoint de token do INSS, obtém `access_token` e
`miToken` e consulta os endpoints oficiais. O helper `inss.api_client` cobre a
troca do code e requests permitidos com limites de resposta e redação de tokens;
o catálogo de endpoints e os códigos de ausência estão em
[docs/hosted-api.md](docs/hosted-api.md).
O MCP remoto foi removido dessa API; o MCP local `inss-mcp` continua disponível
para consultas locais. Veja o [contrato e a implantação](docs/hosted-api.md) e os
arquivos em `deploy/`. A imagem fixa o Chrome e as fontes validados; não usa o
Selenium/Chromium de outros serviços do host.

## Perfis do Meu INSS

O login, os detectores de seleção e as consultas compartilham o código em
`src/auth`, `src/captcha` e `src/inss`.

- **Chrome/CDP** usa o perfil do CLI e do serviço hospedado. O modo de interação
  rápida usa o detector visual, com as correções da grade e da espera por
  estabilidade.
- **WebKit** usa a imagem fixada em `deploy/actions/query_run.py`, que mantém a
  guarda de egress e verifica as seleções por `aria-pressed` dentro do iframe.
  Um retry por imagem é permitido apenas quando a seleção continua desmarcada
  no mesmo desafio.

Os workflows do Actions que autenticavam e entregavam a credencial da API foram
removidos: o Meu INSS roda no serviço hospedado (seção anterior) e o CadÚnico
não executa em runner porque o portal bloqueia a faixa de rede do Actions
([docs/egress-blocking.md](docs/egress-blocking.md)). O contrato do runner
antigo permanece documentado em [docs/actions-auth.md](docs/actions-auth.md).
