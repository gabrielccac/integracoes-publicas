# Latência do modelo e escolha de provedor

- **Data:** 2026-11-30
- **Confiança:** medida
- **Afeta:** `captcha/solver.py`, tempo da fase `captcha`

## O que medimos

281 rodadas de captcha em execuções reais: `solve_s` (a chamada ao modelo de visão) com
mediana de 3,7 s, p90 de 7,1 s e máximo de 86,1 s. No replay de 24 desafios com esforço
mínimo e 4096 tokens, a mediana fica em 2,2 a 2,6 s.

Fixar o provedor como `Meta` não ganhou tempo: 2,2 s com pin contra 2,4 s sem pin, dentro da
variação entre chamadas. Fixar `Meta + Together` ficou em 2,6 s. A escolha automática do
roteador já cai no provedor mais rápido na maioria das chamadas.

## O que o máximo de 86 s significa

Não é um desafio maior. É a chamada pendurada num provedor lento ou sem resposta: a mesma
imagem, no mesmo conjunto, responde em 2 a 3 s em outra chamada. Com o timeout atual a
execução segue e repete, mas cada ocorrência custa mais que o captcha inteiro de uma
execução boa.

## O que fazer com isso

- Timeout curto na chamada do modelo é mais barato que esperar: uma chamada pendurada
  consome o orçamento de tempo de várias execuções.
- Não fixar provedor. O ganho medido é ruído e o pin remove a capacidade do roteador de
  fugir de um provedor degradado.

## Evidência

- `validation/dataprev/resultados/2026-11-30-dataprev.json`, campo `captcha_solve_s` por execução.
- `validation/dataprev/resultados/2026-11-30-replay.jsonl`, campo `latencia_s` e `provider` por chamada.
