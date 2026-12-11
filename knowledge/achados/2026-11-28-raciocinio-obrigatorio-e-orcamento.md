# Raciocínio é obrigatório e ocupa o orçamento

- **Data:** 2026-11-28
- **Confiança:** medida
- **Afeta:** `captcha/solver.py`, orçamento de tokens do modelo de visão

## O que medimos

Pegamos 24 desafios reais do hCaptcha, capturados com `validation/dataprev/probe_capture.py`,
e chamamos o mesmo modelo com quatro configurações, 24 chamadas cada:

| configuração | respostas válidas | latência mediana | tokens de raciocínio |
| --- | --- | --- | --- |
| esforço mínimo, 4096 tokens, sem fixar provedor | 24/24 | 2,4 s | ~215 |
| esforço mínimo, 4096 tokens, provedor Meta fixo | 24/24 | 2,2 s | ~219 |
| esforço mínimo, 4096 tokens, Meta + Together | 24/24 | 2,6 s | ~222 |
| raciocínio desligado, 64 tokens | 0/24 | 0,4 s | — |

Numa rodada anterior, com 4 chamadas por configuração, o padrão se repetiu: 4096 tokens
resolveu 4/4; teto de 32 ou 64 tokens resolveu 0/4 com o teto inteiro gasto em raciocínio e
nenhum conteúdo na resposta; teto de 160 resolveu 1/4.

## Por que acontece

O provedor recusa a chamada quando o raciocínio é desligado. A resposta literal foi
"Reasoning is mandatory for this endpoint and cannot be disabled." Desligar não é uma opção
mais barata, é uma chamada que falha.

Com raciocínio ligado e teto baixo, o modelo consome os 32 ou 64 tokens pensando e é
cortado antes de escrever o JSON com os índices. O teto não limita o custo: ele destrói a
resposta. Como o raciocínio mediano é de ~215 tokens, qualquer teto abaixo disso falha
quase sempre — 160 acertou uma vez porque aquele desafio específico foi mais simples.

## O que fazer com isso

Manter o raciocínio ligado no esforço mínimo e o orçamento com folga (4096, que na prática
não é gasto) com `max_tokens` alto. Não vale mexer no orçamento para economizar: economiza
centavos e custa a execução inteira.

## Evidência

- `validation/dataprev/resultados/2026-11-30-replay.jsonl` — 96 chamadas, 4 configurações.
- `validation/dataprev/resultados/2026-11-29-replay-rascunho.jsonl` — 24 chamadas, 6 configurações, tetos de 32, 64 e 160.
- Script: `validation/dataprev/replay_solve.py`.
