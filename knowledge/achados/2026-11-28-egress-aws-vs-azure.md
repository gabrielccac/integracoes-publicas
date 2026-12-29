# Egress: AWS autentica, Azure não

- **Data:** 2026-11-28
- **Confiança:** medida
- **Afeta:** qualquer automação de portal público rodando em nuvem
- **Investida completa:** [`docs/egress-blocking.md`](../../docs/egress-blocking.md)

## O achado

Duas ondas instrumentadas, 51 execuções válidas, cada uma com uma tentativa, mesmo commit,
mesma imagem e mesma conta. O resultado separou por ASN de saída e por mais nada:

| egress do runner | execuções | autenticou |
| --- | --- | --- |
| AS8075 (Azure) | 20 | 0 |
| AS14618 / AS16509 (AWS) | 30 | 30 |

Cada execução recebeu IP próprio (27 IPs distintos nas amostras), então a falha acompanha a
faixa de rede, não um endereço. Jobs de faixas diferentes rodaram na mesma janela: os de AWS
passaram enquanto os de Azure falhavam. É o "100% contra 0%" que parece aleatório e não é.

## O que foi descartado como causa

- **Captcha:** o hCaptcha emitiu token em 30 de 30 execuções, e só emite quando aceita a
  resposta. Auditoria visual cega de 8 desafios deu 7 acertos, sem omissão.
- **Transporte:** três modos (replay, POST pelo navegador, `curl_cffi` imitando Safari 17)
  falham e passam exatamente nas mesmas faixas, o que descarta fingerprint de TLS.
- **Repetição dentro do job:** as tentativas compartilham o IP. P(recuperar | a primeira
  falhou) = 15,9%, contra 77% esperados se fossem independentes, e 65% das retentativas
  repetem o código exato.
- **Regressão de código:** taxa de falha plana entre 28% e 33% nos quatro commits com volume.

## O que fazer com isso

- Repetir dentro do mesmo job não resolve: a recuperação tem que ser por um novo despacho,
  de preferência em faixa de rede diferente. Três despachos independentes levam a
  disponibilidade a ~96%.
- Melhor ainda, detectar antes: `deploy/actions/query_run.py` resolve o ASN de saída antes
  de subir o container e encerra em segundos com `runner_egress_blocked` em vez de esperar
  de um a três minutos por um timeout.
- O sintoma muda com o transporte (`read_timeout` no replay, `captcha_http_not_accepted` no
  native), o que faz o problema parecer três bugs diferentes. Quando a taxa de falha muda
  bruscamente entre deploys sem mudança de código, olhe a rede antes do código.

## Evidência

- `docs/egress-blocking.md` — as duas ondas, a guarda de egress e o laboratório de
  reprodução (`diag/captcha-run-lab`).
