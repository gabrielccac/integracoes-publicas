# Silêncio do portal no SSO

- **Data:** 2026-11-30
- **Confiança:** medida (taxa e recuperação); a causa atribuída ao portal é observada
- **Afeta:** `dataprev/login.py`, política de repetição do `dataprev/flow.py`

## O que medimos

`token_not_captured` é a falha mais comum do credenciamento: 34 de 166 tentativas (20,5%)
em 130 execuções reais. Quando ela acontece, todas as fases anteriores terminam normalmente
— `gateway`, `cpf`, `password` — e a fase `token` fica esperando o fragmento do SSO até
desistir. Não há erro do nosso lado: o portal simplesmente não emite o token naquela
passagem.

Das 34 ocorrências:

| desfecho | quantas |
| --- | --- |
| tentativa seguinte da mesma execução deu certo | 10 |
| tentativa seguinte também falhou | 3 |
| não houve tentativa seguinte (execução com `--retry 0` ou última tentativa) | 21 |

## O que isso significa

Não é credencial errada e não é bug de espera: uma segunda passagem com a mesma credencial
funciona 10 vezes em 13 quando é tentada. É indisponibilidade momentânea do SSO do portal,
e a resposta certa é repetir, não aumentar timeout nem mudar seletor.

A proporção também explica por que lotes com repetição interna entregam 100% onde lotes com
`--retry 0` ficam em 50 a 70%: `r1` entregou 10/10 e `clean` 5/5, enquanto lotes de sonda
sem repetição mostram a taxa bruta do portal.

## O que fazer com isso

- Manter uma repetição interna para `token_not_captured`, que é o caso em que repetir
  resolve.
- Não gastar repetição em `identity_failed`: credencial errada não melhora na segunda vez.
- Ajustar a pausa entre tentativas importa mais que o número de tentativas: pausa curta
  demais cai na mesma janela de indisponibilidade.

## Evidência

- `validation/dataprev/resultados/2026-11-30-dataprev.json`, campos `codigos_por_tentativa`
  e `tentativas` por execução.
- `validation/dataprev/resultados/resumo.md`, tabela de falhas por tentativa.
