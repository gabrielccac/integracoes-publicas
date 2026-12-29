# Base de conhecimento

O que a gente aprendeu rodando essas automações de verdade, para não reaprender. Ambiente,
benchmark, comportamento de portal, limite de modelo: tudo o que não é óbvio lendo o código
e que custou execução real para descobrir.

## Como funciona

Um arquivo por achado, em `achados/`, nomeado `AAAA-MM-DD-tema-curto.md`. O nome do arquivo
não muda depois: quando o achado evolui, o arquivo é atualizado com uma seção "Revisões"
datada. Achado errado não é apagado, é corrigido com a data — o histórico do erro vale mais
que a limpeza.

`benchmarks/` guarda números comparáveis ao longo do tempo, um arquivo por automação, com
uma tabela por rodada de medição. Números velhos ficam; o que muda é a linha nova.

## Cada arquivo declara a confiança da evidência

| confiança | significa |
| --- | --- |
| **medida** | tem número, amostra e o comando ou arquivo que produziu, neste repositório |
| **observada** | visto em uma ou duas execuções, sem repetição controlada; serve de pista, não de conclusão |
| **relato** | alguém contou e não tem medição aqui; registra a pista e o que falta para virar medida |
| **hipótese** | explicação proposta, sem apoio em dado ainda |

A confiança é sobre a evidência, não sobre a importância. Um achado "relato" continua útil:
ele diz onde vale gastar a próxima medição.

## Regras

1. Sem dado pessoal: nunca CPF, número familiar, nome, município, PDF de documento ou
   conteúdo de `.env`. Métrica, código de erro e ambiente, sim.
2. Todo número vem com a origem: lote, data e o arquivo onde ele está.
3. Achado de ambiente (nuvem, sistema, biblioteca) diz o que foi testado e o que não foi.
   "Não funcionou" sem dizer onde não funcionou não é achado.
4. Se uma mudança de código invalidar um achado, o achado fica e ganha uma revisão dizendo
   a partir de qual commit ele deixou de valer.

## Índice

| achado | confiança | resumo |
| --- | --- | --- |
| [Raciocínio é obrigatório e ocupa o orçamento](achados/2026-11-28-raciocinio-obrigatorio-e-orcamento.md) | medida | cortar `max_tokens` mata o hCaptcha; o modelo gasta ~215 tokens pensando antes de responder |
| [Egress: AWS autentica, Azure não](achados/2026-11-28-egress-aws-vs-azure.md) | medida | 30/30 na AWS contra 0/20 no Azure, separado por ASN de saída e por mais nada |
| [Latência do modelo e escolha de provedor](achados/2026-11-30-latencia-e-provedor.md) | medida | mediana de 2 a 4 s, p90 de 7 s, e uma chamada pendurada de 86 s; fixar provedor não ganha tempo |
| [Silêncio do portal no SSO](achados/2026-11-30-silencio-do-portal.md) | medida | 1 em cada 5 tentativas volta sem token, sem erro do nosso lado; retry resolve |
| [Host disputado derruba o navegador](achados/2026-11-30-host-disputado.md) | medida | executar muitos containers ao mesmo tempo leva `browser_start` de 2 s para 44 s e mata a sessão |
| [SeleniumBase funcionou num ambiente e não em outro](achados/2026-11-30-seleniumbase-entre-ambientes.md) | relato | falta medir qual ambiente e qual erro; a pista mais provável é a mesma do egress |
| [TSE: a emissão passou a ser recusada em qualquer ambiente](achados/2026-12-01-tse-recusa-em-todo-ambiente.md) | medida | 401 em seis execuções e quatro ambientes, inclusive a imagem e o IP que autenticaram em 24/11; o portão é o portal, não a infraestrutura |
| [inss-hosted na Hetzner: deploy e leituras reais](achados/2026-12-01-inss-hosted-deploy.md) | medida | login, sessão, token e os dois PDFs funcionam na ARM; o histórico de créditos volta 404 do INSS |
| [Benchmark do CadÚnico](benchmarks/2026-11-30-cadunico.md) | medida | placar por lote, tempo por fase e distribuição de falhas |

## Dossiês em `docs/`

Achado grande demais para caber numa entrada fica em `docs/`, e a entrada aqui só aponta
para ele:

| dossiê | assunto |
| --- | --- |
| [`docs/egress-blocking.md`](../docs/egress-blocking.md) | bloqueio de egress por ASN, guarda de saída e laboratório de reprodução |
| [`docs/docker-browser.md`](../docs/docker-browser.md) | navegador completo dentro do Docker: dificuldades e o que passou a funcionar |
| [`docs/session-tokens.md`](../docs/session-tokens.md) | validade, reuso e renovação de sessão do Meu INSS |
| [`docs/cdp-page-client.md`](../docs/cdp-page-client.md) | cliente CDP direto, sem Playwright no caminho da página |

