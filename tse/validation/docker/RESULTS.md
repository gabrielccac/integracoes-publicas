# Validação Docker Linux — 2026-11-24

Imagem `tse-certidao-validation:local`, ID `sha256:87fcafc4d8b035a45d791ed637cac42fa60ff7b8479e9ce1b4d79107cf8b41d4`, tamanho local informado pelo Docker: 1.308.562.748 bytes. Base oficial `mcr.microsoft.com/playwright:v1.65.1-noble`, disponível para Linux/amd64; não foi necessário fallback de instalação Playwright.

Versões observadas no container: Ubuntu 24.04.5 LTS, Node 26.13.1, Playwright 1.65.1, WebKit 27.2, Python 3.12.3, SeleniumBase 4.58.4, Google Chrome 158.0.8127.88. O arquivo `.env` Windows foi montado somente leitura e o smoke confirmou `TSE_PYTHON=/opt/venv/bin/python` após a leitura pela app.

## Offline

Todos os containers abaixo usaram `--network none`, 4 CPUs, memória máxima 6 GiB e `/dev/shm` 1 GiB. Nenhum sofreu OOM ou timeout. O total inclui inicialização/encerramento do container; não é tempo isolado dos testes.

| Check | Resultado | Duração do container | Pico de memória amostrado do container | Pico CPU amostrado |
|---|---|---:|---:|---:|
| `npm test` | 69/69 | 11,760 s | 251 MiB | 235,26% |
| Sintéticos reais Chrome/WebKit (escalas 1 e 2) | 6/6 | 30,376 s | 605,7 MiB | 373,66% |
| Smoke WebKit headless/headful + SeleniumBase/CDP | passou | 25,586 s | 453 MiB | 314,18% |
| Harness `--check`, com HAR e `.env` read-only | configuração válida, 0 chamadas live | 5,378 s | 81,16 MiB | 112,94% |

O primeiro smoke revelou dependência nativa `python3-tk` ausente para SeleniumBase/MouseInfo. O Dockerfile foi corrigido; diagnóstico isolado sem rede e o smoke completo posterior passaram. A imagem final foi auditada sem montagens e não contém arquivos `.env*`, HAR ou PDF em `/app`.

Um smoke adicional do protocolo MCP conectou o client SDK por stdio à imagem final com `--network none`, inicializou o servidor e listou as três ferramentas esperadas. Não realizou emissões nem montou credenciais; o container foi removido ao terminar.

As métricas são amostras de `docker stats`, não picos absolutos. CPU 100% equivale a um core. A memória do Docker é a memória atribuída ao container, não RSS privado exclusivo de cada navegador.

Os artefatos completos ficam fora do repositório, em `%USERPROFILE%/.capy/work/tse-certidao-docker/`, com prefixos `20261124-200700-*` e `20261124-200703-check-webkit`. Apenas este resumo sanitizado pertence ao código.

## Live limitado

Foi executado um lote autorizado sem tentativas extras, com máximo de quatro chamadas visuais por emissão. A fonte embutida na imagem não mudou durante as execuções (fingerprints do harness conferem).

| Variante | Execução | Duração do harness | Chamadas visuais | Provedor captcha | Auth TSE | PDF |
|---|---:|---:|---:|---|---|---|
| WebKit/headless/browser | 1 | 58,826 s | 1, grade3x3 | pass=true, token correlacionado | HTTP 401, diagnóstico captcha | não; nenhuma requisição de certidão |
| WebKit/headless/browser | 2 | 43,889 s | 1, grade3x3 | pass=true, token correlacionado | HTTP 401, diagnóstico captcha | não; nenhuma requisição de certidão |
| SeleniumBase/CDP/headful/browser | 1 | 49,717 s | 1, grade3x3 | pass=true, token correlacionado | HTTP 200 | HTTP 200; 238.479 bytes |
| SeleniumBase/CDP/headful/browser | 2 | 25,325 s | 1, grade3x3 | pass=true, token correlacionado | HTTP 200 | HTTP 200; 238.044 bytes |

Container do par WebKit: 109,414 s, pico amostrado 782,8 MiB e 304,24% CPU, sem OOM/timeout. Resultado: **0/2 emissões concluídas**, mesmo com `pass=true` do provedor em ambas. Não houve retry extra nem tentativa HTTP alternativa. Artefatos privados completos, incluindo `production.jsonl`, em `20261124-200757-live-webkit/` sob a pasta de trabalho externa descrita acima.

Container do par SeleniumBase: 79,794 s, pico amostrado 709,9 MiB e 375,55% CPU, sem OOM/timeout. Resultado: **2/2 emissões concluídas**, com uma única requisição nativa de certidão por emissão e nenhuma requisição HTTP alternativa. Ambos os arquivos gravados foram conferidos sem expor conteúdo: tamanho coincide com os resumos, início `%PDF-` e terminador `%%EOF` presentes. Artefatos privados completos em `20261124-201009-live-chromium/`, com `production.jsonl` por execução. Os quatro runs tiveram apenas uma chamada visual cada; não houve novas emissões além desse lote.

Neste lote, WebKit não demonstrou vantagem de memória: consumiu pico amostrado maior e não concluiu a autenticação. SeleniumBase/CDP headful é a opção comprovada neste Docker, mas 2 execuções por variante não estabelecem confiabilidade geral. Os fluxos terminaram em etapas diferentes, com desafios externos diferentes, então os números não são benchmark controlado de engines. O RSS somado por CDP no harness pode contar páginas compartilhadas repetidas e não equivale à memória atribuída ao container; por isso a comparação usa apenas `docker stats` sob o mesmo limite.

Os containers próprios foram removidos ao final, assim como a tag temporária de diagnóstico. A imagem final permanece disponível localmente. Nenhum container, imagem ou rede de outro projeto foi modificado; não foi usado prune global.
