# HISCRE PDF reCAPTCHA flow

The official HISCRE PDF is served by Meu INSS at:

```text
GET https://vip-pmeuinss-api.inss.gov.br/apis/hiscreServices/historicocreditosPdf/{cpf}/{DD-MM-YYYY}/{DD-MM-YYYY}
```

When captcha is enabled, the portal frontend has two token modes with different URL paths:

| Mode | Token source | Request |
|---|---|---|
| `desafio` (v2 image challenge) | challenge widget (`captchaSiteKeyDesafio`) | `.../historicocreditosPdf/{cpf}/{inicio}/{fim}?captcha=<token>` |
| `invisivel` (v3) | invisible widget (`captchaSiteKeyInvisivel`), action `consultar_hiscre` | `.../historicocreditosPdf/{cpf}/{inicio}/{fim}/captcha-silencioso?captcha=<token>` |

The `/captcha-silencioso` suffix belongs **only** to the invisible mode. A challenge
token sent to the silent path returns HTTP 200 with the portal captcha error JSON
instead of a PDF. The visible challenge widget is dynamic: clicked target tiles are
replaced, so the solver must click every matching tile, including new ones, and then
click `Confirmar` when no target remains.

The portal's current frontend also expects the captcha error JSON when a token is
missing or rejected; `actions_query` reports that case as `captcha_required` rather
than as a missing PDF.

## Automatic generation from the shared query

`inss-query` and the MCP can solve the challenge automatically and save the
official statement PDF:

```sh
inss-query --env-file .env --out runs/cliente --include-statement
```

The solver uses the public `captchaSiteKeyDesafio` widget on
`https://meu.inss.gov.br/`, reads the challenge grid and asks the configured
`OPENROUTER_API_KEY` vision model for the matching tiles. It retries only the
model call and generates one fresh token per attempt. The token is used on the
base path with `?captcha=<token>` and is never written to `query.json`, logs or
receipts. `extrato-meu-inss.pdf` is saved in `--out` with the usual private
permissions; the MCP returns its `file_path` when `include_statement=True`.

The statement solver runs alongside the post-login extraction jobs. A solver or
download failure is recorded as a partial result in `errors` without discarding
payments, letters or medical reports. Reused tokens are not supported because
INSS single-uses each token.

Live check on 2026-12-21 with the test account and `--skip-payments
--include-statement`: 97.3 s total (login 57.8 s, statement solver/download
35.8 s); `extrato-meu-inss.pdf` returned HTTP 200, 6 pages, 80,418 bytes and
`%PDF-1.5`. The time varies with the challenge rounds and vision-model latency.

## Passing a token to the Actions query

`inss.actions_query.run` accepts the token and its mode in the existing options
object:

```python
result = actions_query.run(
    session,
    cpf,
    {"captcha_token": token, "captcha_mode": "desafio"},
)
```

- `captcha_mode` defaults to `desafio` when a token is supplied.
- `captcha_mode="invisivel"` keeps the legacy `/captcha-silencioso` path.
- Without `captcha_token`, the original endpoint call without a captcha query is kept.
- The token is sent only in the upstream query string. It is not included in
  `statement`, documents, errors, receipts or logs.

Tokens are single-use, short-lived and sensitive. Generate a new token per attempt
and never log or persist CPF, `access_token`, `miToken`, passwords or captcha tokens.
The official document is returned as `documents[]` with `kind == "extrato"` and
filename `extrato-meu-inss.pdf`.
