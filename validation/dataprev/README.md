# CadÚnico: validação real

Três instrumentos, cada um responde uma pergunta diferente.

## 1. Execução real completa (`python -m dataprev.flow`)

Entrega (ou não) o comprovante e grava `receipt.json` e `events.jsonl` na pasta de saída.
É o teste de aceitação: só uma execução real diz se o portal aceitou o captcha, liberou o
token e emitiu o documento. Precisa de `.env` com as credenciais e do Chrome headless com
Xvfb na imagem.

```bash
docker run --rm --shm-size 1g --env-file .env \
  -v "$PWD/out:/app/out" captcha-inss:local \
  -m dataprev.flow --out /app/out --document comprovante
```

## 2. Captura de desafios (`probe_capture.py`)

Envolve `captcha.hcaptcha.solve_round`, guarda os PNGs de cada rodada e grava
`rodadas.jsonl` com o custo de cada etapa (espera do modal, captura, extração, chamada ao
modelo, clique, veredito). É assim que se monta um conjunto de desafios reais para
experimentar offline, sem gastar tentativa no portal.

```bash
docker run --rm --shm-size 1g --env-file .env -v "$PWD/out:/app/out" captcha-inss:local \
  -v "$PWD/validation/dataprev/probe_capture.py:/app/probe_capture.py" \
  /app/probe_capture.py --out /app/out
```

## 3. Replay por configuração (`replay_solve.py`)

Pega os desafios capturados e chama o modelo de novo, para cada combinação de esforço de
raciocínio e orçamento de tokens, medindo latência, escolhas, tokens e custo. Não toca no
portal: dá para rodar dezenas de vezes no mesmo conjunto. Requer `OPENROUTER_API_KEY` no
ambiente.

```bash
python validation/dataprev/replay_solve.py out/capturas saida/replay.jsonl
```

## 4. Coletor de métricas (`coletar_metricas.py`)

Junta muitos `receipt.json` num único JSON comparável, sem dado pessoal, e imprime o resumo
por lote. É o que alimenta os benchmarks do `knowledge/`.

```bash
python validation/dataprev/coletar_metricas.py C:/caminho/das/execucoes resultados/dia.json
```

## Resultados guardados

`resultados/2026-11-30-dataprev.json` — 130 execuções reais acumuladas (80 entregaram o
comprovante), com tempo por fase, código de falha por tentativa e rodadas de captcha.
`resultados/resumo.md` traz a leitura. `resultados/2026-11-30-replay.jsonl` — 96 chamadas
de replay sobre 24 desafios reais, em 4 configurações de modelo.
