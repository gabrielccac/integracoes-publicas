# inss-hosted na Hetzner: deploy e leituras reais (01/12/2026)

- **Data:** 2026-12-01
- **Confiança:** medida (uma sessão real, ponta a ponta)
- **Afeta:** `deploy/` e qualquer deploy do serviço hospedado

## O que foi feito

Imagem construída da `main` (`1b09ff3`) com `deploy/Dockerfile` na VPS Hetzner ARM64 e
publicada no compose em `/opt/meu-inss`, substituindo a imagem de 08/11. Rollback mantido:
`compose.before-20261201.yml` e a imagem `meu-inss-hosted:extratos-20261108`.

## O bug que o deploy encontrou

A imagem construída da `main` não sobe: `ModuleNotFoundError: No module named 'websocket'`.
O cliente CDP cru do #30 importa `websocket` no caminho da página, a dependência entrou no
`pyproject.toml`, mas não no `deploy/requirements-hosted.txt`, que é o arquivo que a imagem
hospedada instala. Na prática, **desde o #30 nenhuma imagem hospedada construída da `main`
sobe** — produção continuou no ar só porque roda a imagem antiga. Corrigido com
`websocket-client==1.9.2` no `requirements-hosted.txt` (PR #36).

## Fumaça real, com a imagem corrigida

Login com CPF e senha reais, pelo endpoint público `https://inss.46-225-210-101.sslip.io`:

| etapa | resultado |
| --- | --- |
| `POST /v1/auth/jobs` | 202, job enfileirado |
| `GET /v1/auth/jobs/{id}` | `succeeded`, código `ok` |
| `GET /v1/sessions/{id}` | `active`, 5 benefícios, 4 laudos elegíveis |
| `POST .../request /usuarioservices/info/{cpf}` | 200, upstream 200 |
| `POST .../request /calculoBeneficioServices/concalPdf/{nb}` | 200, PDF de 33 KB |
| `POST .../request /laudomedicoservices/pdf/{nb}` | 200, PDF de 142 KB |
| `POST /v1/sessions/{id}/credentials` | 200, com `base_url`, `headers` e `token_validity` |
| `DELETE /v1/sessions/{id}` | 200; `GET` depois devolve 404 |
| `POST .../request /hiscreServices/historicocredits/{cpf}/{start}/{end}` | **404 do upstream**, em duas janelas (2026 e 2025 completos) |

Login, sessão, exportação de token e os dois PDFs funcionam na Hetzner ARM. O histórico de
créditos devolve 404 do próprio INSS — não é o serviço hospedado recusando (o caminho está no
catálogo e a resposta preserva o status do upstream). Fica em aberto se é formato de janela,
escopo próprio daquele serviço, ou indisponibilidade do endpoint para esta conta.

## O que aprender com isso

- Construir a imagem da `main` é parte do teste: o `pyproject.toml` e o
  `requirements-hosted.txt` podem divergir e o serviço só quebra no boot. Um `docker build` +
  `/healthz` no fluxo de deploy pegaria isso em minutos.
- O catálogo (`GET /v1/catalog`) é a fonte dos caminhos: requisição com caminho fora dele
  volta 403 do serviço, não 404 do upstream. Ler o catálogo antes de montar a chamada evita
  confundir os dois.
