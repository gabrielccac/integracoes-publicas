# Docker Linux isolado

Imagem oficial Playwright `v1.65.1-noble`, com WebKit/Chromium, Google Chrome para SeleniumBase/CDP, Python virtualenv e SeleniumBase `4.58.4`. O build verifica Node >=22. O processo roda como `pwuser`, com Xvfb para headful; o protocolo MCP permanece em stdout sem mensagens do entrypoint.

## Build e testes (PowerShell no Windows)

```powershell
docker build --tag tse-certidao-validation:local .
powershell -NoProfile -ExecutionPolicy Bypass -File validation/docker/run.ps1 -Mode tests
powershell -NoProfile -ExecutionPolicy Bypass -File validation/docker/run.ps1 -Mode synthetic
powershell -NoProfile -ExecutionPolicy Bypass -File validation/docker/run.ps1 -Mode smoke -EnvPath .env
```

Os três modos não-live usam `--network none`. Smoke valida WebKit headless/headful e SeleniumBase/CDP numa página local, sem chamadas TSE/provedor/modelo. O modo synthetic executa fixtures de coordenadas e grade em Chromium/WebKit reais.

O contexto tem allowlist em `.dockerignore`; `.env`, HAR, PDF, node_modules e resultados nunca entram no build. As únicas cópias são fontes, testes, manifests e scripts de validação. Não colocar segredos em Dockerfile, argumentos, `-e` ou `--env-file`.

## Emissões autorizadas e limitadas

Somente depois de o harness `validation/batch.mjs` estar pronto e da autorização de execução:

```powershell
$har = 'C:\caminho\privado\input.har'
powershell -NoProfile -ExecutionPolicy Bypass -File validation/docker/run.ps1 -Mode check -Engine webkit -HarPath $har -EnvPath .env
powershell -NoProfile -ExecutionPolicy Bypass -File validation/docker/run.ps1 -Mode live -Engine webkit -Repeat 2 -HarPath $har -EnvPath .env
powershell -NoProfile -ExecutionPolicy Bypass -File validation/docker/run.ps1 -Mode live -Engine chromium -Repeat 2 -HarPath $har -EnvPath .env
```

HAR e `.env` são montados somente leitura, em `/private/input.har` e `/app/.env`. O segredo fica no arquivo e não em Config.Env de `docker inspect`; o caminho da montagem continua visível. A app lê `.env` em runtime. `TSE_PYTHON=/opt/venv/bin/python` é definido antes da leitura, impedindo que o caminho Python Windows do arquivo substitua o Python Linux. Não exportar variáveis secretas no host para o comando Docker.

WebKit usa Playwright headless e Chromium usa SeleniumBase/CDP headful em Xvfb. Ambas as variantes usam emissão `browser`. O harness controla orçamento visual e deve contar como sucesso apenas autenticação, resposta da certidão e PDF validado, nunca apenas captcha `pass:true`.

O runner cria apenas containers `tse-certidao-*`, sem publicar portas, criar redes ou tocar recursos de outros projetos. Limites: 4 CPUs, 6 GiB, 1 GiB de `/dev/shm`, 512 PIDs, timeout externo de 900s; o container é removido no final. Logs sanitizados do harness e métricas ficam em `%USERPROFILE%/.capy/work/tse-certidao-docker/` (ou `-OutputPath`), fora do repositório. Os picos são amostras de `docker stats`, não máximos absolutos; CPU 100% equivale a um core. PDFs live podem conter dados pessoais: mantenha o diretório local privado e compartilhe somente resumos sanitizados.

## Servidor MCP stdio

Exemplo PowerShell com PDFs persistidos em uma pasta privada do host:

```powershell
$envPath = (Resolve-Path .env).Path
$pdfPath = Join-Path $env:USERPROFILE '.capy/work/tse-certidao-mcp/pdfs'
New-Item -ItemType Directory -Force -Path $pdfPath | Out-Null
docker run --rm -i --init --cpus 4 --memory 6g --shm-size 1g --pids-limit 512 --name tse-certidao-mcp `
  --mount "type=bind,source=$envPath,target=/app/.env,readonly" `
  --mount "type=bind,source=$pdfPath,target=/app/certidoes" `
  tse-certidao-validation:local
```

O comando aguarda mensagens do cliente MCP, não apresenta um menu interativo. No cliente, use `docker` como command e os argumentos acima como entradas separadas de args, com caminhos absolutos. Não use `-t`, `npm start` nem mensagens extras em stdout. Se `TSE_OUTPUT_DIR` estiver definido no `.env`, ele precisa apontar para um diretório Linux gravável que você também monte. O `resultado.arquivo` continua sendo um caminho do container; a pasta montada é o meio de acessar o PDF no host. Restrinja as ACLs da pasta privada no Windows. Nunca execute prune global.
