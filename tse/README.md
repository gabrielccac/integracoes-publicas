# Electoral clearance certificate service

This local Node.js service requests a Brazilian electoral clearance certificate for an authorized voter. It exposes an MCP server over stdio, a command-line client and an in-process JavaScript API. **It does not expose a REST endpoint or a document download server.** The HTTP emission option selects an outbound transport; it does not start a listener.

## Setup

Use Node.js 22 or later and install dependencies with `npm ci`. The default browser launcher (`TSE_BROWSER_LAUNCH=cdp`) starts an installed Google Chrome in headful mode with its own temporary profile and connects over CDP; no Python or SeleniumBase is required. If Chrome is not in a standard location, set `TSE_CHROME_BIN`. `TSE_BROWSER_LAUNCH=playwright` remains available for the other Playwright engines and headless runs. Set `TSE_OUTPUT_DIR` to a private directory. The default vision model is `meta/muse-ember-1.1`; override it with `TSE_VISION_MODEL`. The public interfaces leave interactive verification to the voter. Do not commit voter input, PDFs or credentials.

## Request a certificate

Start the MCP server with `npm start`, or pass a private JSON file to the CLI with `npm run issue -- path/to/voter.json`. Both accept the same payload:

```json
{"cpf":"00000000000","fullName":"Example Voter","dateOfBirth":"1990-01-01","motherName":"Example Parent","fatherName":"Example Parent"}
```

The CPF is an 11-digit string. The birth date must be a valid ISO calendar date. Both `motherName` and `fatherName` are required: the TSE only issues the certificate at the PRATA authentication level, and a payload missing either parent authenticates at ALUMINIO and the certificate request is rejected with HTTP 403. Input is validated before the browser opens, so incomplete filiation fails fast without spending a CAPTCHA or model call. The values above are fictitious.

| MCP tool | Input | Output |
| --- | --- | --- |
| `start_certificate_request` | Voter payload | Session ID and current status |
| `get_certificate_request` | `{"sessionId":"<uuid>"}` | Current status and document metadata on success |
| `cancel_certificate_request` | Same session ID | Updated status; does not delete an existing PDF |

The MCP returns structured JSON, and the CLI prints JSON status changes. On completion, read `document.path` **on the machine running the service**; `document.mimeType` and `document.bytes` describe that file. A remote caller does not receive the file contents or a download URL. The service supports one active session per process. Sessions do not survive a restart. A saved PDF is checked for its content type, signature prefix and size; that is not verification of a digital signature.

## JavaScript API (same machine)

Import `CertificateService` from `./src/certificate-api.js` and reuse one instance per application process. Call `await service.start(voter)` with the JSON payload above, then `await service.getSession(sessionId)` until completed, failed or cancelled. A user may need to finish verification in the browser. Read `document.path` with `node:fs/promises` after completion. Call `await service.close()` on application shutdown, not immediately after starting a request. This interface does not open an HTTP port.

## Version 0.3 migration

The Portuguese MCP tool names and CLI command from 0.2 have been replaced, not aliased. Migrate input fields `nome`, `dataNascimento`, `nomeMae` and `nomePai` to `fullName`, `dateOfBirth`, `motherName` and `fatherName`; `cpf` is unchanged. Poll with `sessionId` instead of `sessao` and use `document.path` instead of `resultado.arquivo`. Public statuses are `starting`, `authenticating`, `verifying`, `awaiting_user`, `issuing`, `completed`, `cancelled`, `captured` and `failed`. Portuguese field names required by the provider are not part of this migration.

## Offline validation

- `npm test` runs the test suite. Set `TSE_PREFLIGHT=0` for offline unit tests.
- `node validation/certificate-e2e.mjs` starts the MCP server over stdio and uses installed Chrome with offline browser contexts and synthetic responses. It checks cancellation, failure without saving a file and byte-for-byte document retrieval. It does not issue an official certificate.

Keep generated documents private and set a retention policy. This version no longer writes raw authentication payloads or partial tokens to diagnostic files. Previously generated files are not automatically deleted. Historical 0.2 documentation in Portuguese is archived under `docs/`; its interface examples do not describe the current version.
