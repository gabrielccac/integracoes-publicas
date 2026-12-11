# Host disputado derruba o navegador

- **Data:** 2026-11-30
- **Confiança:** medida
- **Afeta:** qualquer lote de execuções em paralelo, CI e imagem Docker

## O que medimos

Sete execuções simultâneas na mesma máquina (`mem-1` a `mem-7`): 3 entregaram o
comprovante, 4 falharam, e `browser_start` chegou a 43,8 s e 52,9 s. Nas execuções isoladas
da mesma versão, `browser_start` fica entre 2 e 4 s e o lote entrega tudo.

| cenário | entrega | `browser_start` mediano |
| --- | --- | --- |
| execuções isoladas (`clean`, `r2c`, `r1`) | 5/5, 5/5, 10/10 | 2,1 a 3,6 s |
| 7 em paralelo (`mem`) | 3/7 | 10,9 s, com picos de 44 s e 53 s |

As duas falhas com `dataprev_login_runtime_error` naquele lote morreram dentro do start do
navegador (43,8 s e 52,9 s de `browser_start`), antes de qualquer página do portal ser
carregada. A terceira falha foi `captcha_not_accepted`, que naquele lote é o mesmo sintoma:
com a máquina saturada, o Chrome desenha o modal devagar e o clique cai na posição errada.
A quarta foi `token_not_captured`, o silêncio normal do SSO.

## Por que acontece

Cada execução sobe um Chrome com `--shm-size 1g` e um Xvfb. Sete desses disputando CPU e
memória fazem o start do Chrome passar de 2 s para dezenas de segundos, e o prazo da fase
vence antes da página abrir. Não é bug de seletor nem do portal.

## O que fazer com isso

- Rodar em paralelo só com folga de CPU: o custo por execução concorrente cresce mais rápido
  que o número de execuções.
- No CI, uma execução por runner; o teste de fumaça em paralelo precisa de mais memória
  que o padrão.
- `browser_start` acima de 10 s é o sinal antecipado de host saturado: vale abortar e
  repetir depois, em vez de insistir.

## Evidência

- `validation/dataprev/resultados/2026-11-30-dataprev.json`, lote `mem` contra `clean`, `r2c`, `r1`.
