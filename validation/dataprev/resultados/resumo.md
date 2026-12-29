# CadÚnico: o que as execuções reais mediram (30/11/2026)

Dados de `2026-11-30-dataprev.json`, que agrega todo `receipt.json` guardado em
`~/.capy/work/dataprev-real` — 130 execuções reais contra o portal, de várias versões do
código, mais 96 chamadas de replay em `2026-11-30-replay.jsonl`.

## Placar geral

| | |
| --- | --- |
| execuções | 130 |
| comprovantes entregues | 80 |
| credenciamentos que terminaram ok | 91 |
| tentativas internas somadas | 166 |
| falhas por tentativa | 86 (51,8%) |

O histórico inclui versões antigas, com falhas que já foram corrigidas, então os 51,8% não
descrevem o código de hoje. Os 91 contra 80 é a informação útil: em 11 execuções o
credenciamento passou e o documento não foi salvo — parte por `connection_error` na chamada
do documento, parte porque a execução foi interrompida no meio.

## Lotes com a versão final

| lote | entrega | mediana total | captcha | cpf | password | browser_start | token |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `clean` | 5/5 | 45,7 s | 19,2 s | 4,2 s | 4,9 s | 3,6 s | 0,5 s |
| `r2c` | 5/5 | 41,9 s | 15,6 s | 6,3 s | 6,6 s | 2,3 s | 0,4 s |
| `cap2` | 3/3 | 70,5 s | 22,3 s | 6,4 s | 7,1 s | 2,1 s | 0,3 s |
| `x10` | 9/10 | 47,1 s | 16,3 s | 6,5 s | 7,0 s | 2,4 s | 0,3 s |
| `r1` | 10/10 | 70,2 s | 17,0 s | 6,6 s | 6,6 s | 2,1 s | 0,4 s |
| `fast` | 4/5 | 52,8 s | 19,2 s | 4,5 s | 4,9 s | 4,5 s | 0,7 s |
| `v5` | 5/5 | 74,5 s | 34,0 s | 6,7 s | 7,1 s | 3,2 s | 0,4 s |

O captcha é sempre a maior fatia: 16 a 34 s nas execuções bem-sucedidas, mais que todas as
outras fases somadas. Depois dele vêm `password` (5 a 7 s) e `cpf` (4 a 7 s), que são
esperas de rede do portal, e `token`, que ficou abaixo de meio segundo em quase todos os
lotes depois do ajuste de pausa.

## Captcha

- 281 rodadas medidas: `solve_s` com mediana 3,7 s, p90 7,1 s e máximo 86,1 s.
- 253 rodadas com `click_s` medido: mediana 5,6 s, máximo 12,0 s.
- Rodadas por execução: 2 em 92 execuções, 3 em 32, 1 em uma, nenhuma em 5 (falha antes
  do captcha).

O máximo de 86 s não é o modelo pensando mais: é chamada pendurada no provedor. Numa
rodada típica o clique custa mais que a inferência, porque o portal responde com espera
fixa até o veredito.

## Falhas por tentativa

| código | ocorrências |
| --- | --- |
| `token_not_captured` | 34 |
| `captcha_not_accepted` | 12 |
| `dataprev_login_runtime_error` | 10 |
| `upstream_empty_response` | 9 |
| `identity_failed` | 6 |
| `browser_error` | 6 |
| `captcha_challenge_missing` | 4 |
| `connection_error` | 3 |
| `read_timeout` | 1 |
| `captcha_selection_not_confirmed` | 1 |

`token_not_captured` domina porque o portal fica em silêncio durante o SSO e volta sem
emitir o token; `dataprev_login_runtime_error` e `browser_error` são o navegador morrendo,
e `upstream_empty_response` é o provedor de modelo devolvendo resposta vazia. Os três são
tratados com repetição; `identity_failed` não é, porque credencial errada não melhora na
segunda tentativa.

## Documento

807 KB de mediana, sempre com `validacao_pdf` conferido no próprio arquivo. O tamanho serve
de verificação barata: um comprovante cortado aparece como arquivo muito menor que isso.
