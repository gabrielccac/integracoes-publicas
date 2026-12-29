# Repository instructions

## Verification

Install the hosted extra so checks can import the REST and MCP service.

```sh
uv sync --extra hosted
uv run ruff check src tests
uv run basedpyright
uv run python -m contracts.export_openapi
git diff --exit-code openapi/hosted-openapi.json
uv run pytest tests/test_architecture.py tests/test_openapi.py
uv run pytest -q
```

Run the full ladder before handoff. The focused tests catch boundary and schema
regressions early. The full suite checks behavior across integrations.
After an intentional schema change, review and include the generated diff.
The diff gate checks for drift against the OpenAPI artifact in the Git index.

## Contracts and package boundaries

- Search `src/contracts/` before adding a wire model. Its Pydantic v2 models
  are the source of truth for Hosted REST and MCP, the Python equivalent of
  defining the schema in Zod first.
- Define Pydantic `BaseModel` classes only in `src/contracts/`. Keep that
  package a leaf with only standard library and `pydantic` dependencies.
  Ruff bans direct imports of `pydantic.BaseModel` in integration code.
  `tests/test_architecture.py` checks the contracts dependency allowlist.
- Never edit `openapi/hosted-openapi.json` by hand. Update
  `src/contracts/hosted.py` or `src/contracts/export_openapi.py`, regenerate
  the document, and commit the generated diff with the source change.
  `tests/test_openapi.py` checks the snapshot and registered routes.
- Keep `inss`, `dataprev`, and `comprasnet` independent. Put shared gov.br,
  environment, and HTTP helpers in `auth/` or `captcha/`. Keep imports
  acyclic. `tests/test_architecture.py` checks the package boundaries and cycles.

## Hosted security

- Never log CPFs, passwords, or Bearer or `miToken` values. Preserve
  `redact_tokens` when returning upstream data.
- Preserve `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`
  on hosted responses, and keep `MAX_BODY` enforced at request boundaries.
- Keep Fernet session encryption and `AccessControl` in the hosted service
  in `src/inss/hosted.py`. Apply the same protections to new routes.

## Examples and documentation

- Follow `src/contracts/hosted.py` for wire schemas, `src/inss/hosted.py`
  for hosted REST and MCP boundary validation, and `src/auth/` for shared helpers.
- Use `docs/hosted-api.md` for hosted endpoints and client behavior.
- Use `docs/auth-http.md` for HTTP authentication and `docs/cdp-page-client.md`
  for browser page control.
- Use `docs/session-tokens.md` for session token handling and
  `docs/token-claims.md` for the claims inside `access_token` and `miToken`.
- Use `docs/docker-browser.md` for browser runtime setup and
  `docs/egress-blocking.md` for outbound network controls.

## Implementation and handoff

- Keep each PR scoped to one concern so its behavior and checks can be reviewed together.
- Give every `# type: ignore` and `# noqa` an inline reason.
- Fix new type errors in code and keep `.basedpyright/baseline.json` out of
  those fixes. The baseline records existing diagnostics.
- Give subagents a bounded scope and have them report the checks they ran.
  Run the full verification ladder on the combined changes before handoff.
