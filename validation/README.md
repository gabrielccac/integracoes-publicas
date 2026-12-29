# Validação real

Testes contra os portais de verdade. São eles que provam que a automação funciona: cada
portal muda de comportamento sem avisar, e nenhum teste offline captura isso. O que fica
aqui é o que é reproduzível e o que é seguro publicar.

## O que entra no repositório

- Os scripts de medição, que rodam contra o portal e gravam tudo em disco.
- Os agregados sem dado pessoal: tempo por fase, código de cada falha, latência do modelo,
  tamanho do documento, quantidade de rodadas de captcha.
- O resumo em Markdown com a leitura de cada lote e a data em que foi medido.

## O que nunca entra

- O PDF entregue, o número familiar, o CPF (nem mascarado), o nome, o município e os
  integrantes da família.
- `.env`, chaves de API, certificados, `certidoes/`, `runs/` e qualquer saída de execução.

`coletar_metricas.py` descarta esses campos na leitura, então o JSON de resultados é
seguro para versionar. Quando um campo novo aparecer no recibo, ele só é copiado depois
de conferido: o coletor usa uma lista fechada de campos, nunca "tudo menos o que eu lembrei
de remover".

## Como ler os números

Cada lote é uma versão do código testada em sequência, não uma amostra da mesma coisa.
Um lote antigo com falha alta não diz nada sobre o código de hoje — diz o que foi corrigido
depois dele. Compare sempre lotes vizinhos da mesma versão, e registre o commit junto.

| pasta | conteúdo |
| --- | --- |
| `dataprev/` | CadÚnico: captura de desafios do hCaptcha, replay por configuração de modelo, coletor de métricas |
| `tse/` | certidão eleitoral: ver `tse/validation/` dentro da automação |
