# MCP — certidão de quitação eleitoral

Client/MCP local com entrada apenas dos dados do eleitor. Abre o formulário oficial, preenche os campos, clica em Entrar, resolve o desafio visual e salva o PDF recebido do TSE. A abertura SeleniumBase/CDP já produziu uma nova certidão real com autenticação HTTP 200. Nessa tentativa, o desafio era por pontos; não há garantia de receber sempre a grade 3×3. O client suporta os dois formatos e não gera nem altera o conteúdo da certidão.

## Instalação e execução

O padrão requer Node.js 22+, Python, Chrome e uma sessão gráfica. SeleniumBase abre um navegador próprio em modo CDP; o Node conecta a ele sem criar um contexto incógnito adicional. Instale a dependência Python em ambiente isolado:

```powershell
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements-browser.txt
```

No `.env` local, configure `TSE_PYTHON=C:/caminho/para/este-projeto/.venv/Scripts/python.exe`. Se não informado, usa `python` do PATH. Não substitua um `.env` existente, pois ele pode conter sua chave privada. Depois:

```sh
npm ci
npm test
npm run emitir -- C:/caminho/privado/eleitor.json
```

Para usar Edge, configure `TSE_BROWSER_CHANNEL=msedge` no ambiente. O padrão é `chrome`; `chromium` usa o navegador instalado pelo Playwright (`npx playwright install chromium`). Opcionalmente, configure `TSE_OUTPUT_DIR` com um diretório absoluto e privado. O padrão é `./certidoes`, relativo ao diretório de execução.

`TSE_BROWSER_LAUNCH=seleniumbase-cdp` é o padrão para Chromium/canal Chrome. `playwright` usa a abertura direta pelo Playwright, sem depender do Python. Edge e Chromium empacotado usam essa abertura direta automaticamente. Firefox e WebKit também usam Playwright. O encerramento fecha apenas o navegador e o processo Python criados para essa emissão.

`TSE_BROWSER_ENGINE=firefox` ou `webkit` seleciona os outros motores; instale-os com `npx playwright install firefox webkit`. O padrão é `chromium`. `TSE_BROWSER_CHANNEL` só seleciona o canal no motor Chromium. A escolha do motor não garante um formato de CAPTCHA: o WebKit apresentou tanto grade quanto pontos nos testes reais.

`TSE_HEADLESS=1` permite execução sem janela nos motores abertos diretamente pelo Playwright; `0` é o padrão. SeleniumBase/CDP permanece headful e pode usar Xvfb no Linux. Headless é uma configuração de execução, não garantia de aceitação pelo TSE ou de menor consumo total.

Exemplo **fictício** de `eleitor.json`:

```json
{
  "cpf": "00000000000",
  "nome": "PESSOA FICTICIA",
  "dataNascimento": "1990-01-01",
  "nomeMae": "MAE FICTICIA",
  "nomePai": "PAI FICTICIO"
}
```

CPF deve ter 11 dígitos sem pontuação; a validação local verifica formato, não existência nem dígitos verificadores. A data deve ser válida em `AAAA-MM-DD`. Informe ao menos uma filiação; a outra pode ser omitida ou vazia. Para filiação única, o client seleciona a opção correspondente no formulário. Outros arranjos de filiação do site não estão implementados neste contrato.

**O payload do client/MCP não precisa de `tokenCaptcha` nem de `TSE_API_AUTHORIZATION`.** O widget e a aplicação oficial fazem essa parte. Se o hCaptcha liberar diretamente, o fluxo prossegue sem intervenção. O client aguarda até quatro minutos após o envio do formulário e continua sozinho depois da autenticação.

## Duas formas de obter o PDF

`TSE_EMISSION_MODE=browser` é o padrão: acompanha a emissão feita pela própria aplicação após autenticar e salva sua resposta PDF, sem enviar outra requisição de emissão. `http` autentica pelo mesmo formulário, bloqueia a emissão automática da página para não duplicá-la e faz uma única requisição pelo contexto HTTP do navegador, com `API-Authorization` atual e `Authorization: Bearer` do login recém-concluído. Nenhum dos modos reutiliza o token CAPTCHA do HAR.

## Solver visual com clique, arrasto e grade 3×3

Configure `OPENROUTER_API_KEY` pelo ambiente privado do processo, nunca no JSON do eleitor ou em arquivos versionados. Com a chave configurada, o padrão passa a ser solver automático. `TSE_CAPTCHA_MODE=manual` desativa a chamada visual; `auto` a habilita explicitamente.

Como alternativa local, CLI e servidor MCP carregam o arquivo `.env` da raiz deste projeto, independentemente do diretório de execução. Esse arquivo é ignorado pelo Git. Variáveis já presentes no ambiente têm prioridade. Não compartilhe o arquivo nem exiba seu conteúdo em logs.

O contrato de ações em canvas usa `meta/muse-spark-1.3-contributor` com esforço de raciocínio `minimal`, mantendo o modelo da referência `gabrielccac/captcha-solver`. A grade e o adaptador legado por pontos também usam esse padrão, mas preservam a configuração `TSE_VISION_MODEL`.

O solver envia ao OpenRouter somente imagens do desafio, incluindo instrução e guia, sem a página com os dados do eleitor. Detecta dois formatos:

- Em canvas, a primeira consulta localiza até 12 objetos em caixas normalizadas relativas ao recorte inteiro. O código atribui IDs locais e gera um PNG ampliado de cada objeto. A segunda consulta recebe o original e os recortes ordenados e escolhe somente IDs: alvos de clique com contagem de 1 a 3 por objeto (até 24 cliques no total), ou origem/destino de um único arrasto. O código calcula os centros das caixas; a segunda consulta não retorna coordenadas. Os cliques repetidos usam ciclos separados de pressionar/soltar, não duplo clique. Caixas inválidas, IDs inexistentes e roles incompatíveis são recusados. Cada fase pode abster-se sem executar uma ação.
- Em grade 3×3, envia a captura completa seguida das nove células em ordem de leitura e recebe índices distintos de 1 a 9. Os cliques usam os centros atuais das células, seguindo a abordagem do repositório de referência.

No Chromium, os eventos de mouse passam por CDP. O arrasto pressiona o botão esquerdo, percorre um trajeto limitado com o botão mantido e o solta, inclusive na limpeza após erro ou cancelamento. Firefox e WebKit usam o mouse do Playwright nas mesmas coordenadas CSS.

Para instruções como “N formas iguais”, a seleção por IDs compara os próprios candidatos, sem pressupor uma referência externa. `unsupported` também pode representar incerteza visual, não apenas um gesto ausente. A resposta pode incluir `unsupported_reason` com um enum fechado: `instruction_missing`, `instruction_unreadable`, `instruction_ambiguous`, `targets_uncertain` ou `gesture_not_supported`. A forma antiga sem motivo continua válida. O enum é uma declaração do modelo, não uma causa comprovada; nunca é convertido automaticamente em coordenadas.

O fluxo por caixas/IDs substitui a inferência direta de pontos na produção, mas não prova acurácia visual. Caixas podem localizar o objeto errado ou envolver uma área cujo centro não pertence à silhueta, e a seleção pode escolher o grupo errado. Os adaptadores legados de pontos/ações continuam disponíveis por injeção. Na comparação anterior de prompts diretos, não houve evidência de melhora e as duas sessões reais posteriores foram rejeitadas; esses resultados não medem o novo fluxo.

Antes da segunda consulta e antes de executar a ação, o client confere se a imagem ou a geometria mudou. Pontos inválidos ou quase duplicados são rejeitados; ações desconhecidas levam à resolução manual. O client só submete se o botão não indicar mais a ação de pular. São permitidas até quatro chamadas ao modelo por emissão, cada uma com timeout de 30 segundos e limite de 1.000 tokens de saída, sem retry HTTP. Uma tentativa completa em canvas consome duas chamadas do mesmo orçamento; uma abstenção na localização consome uma. `rodadas` mantém a contagem de chamadas consumidas, enquanto o `round` dos diagnósticos identifica a tentativa. Isso limita tentativas, não garante aprovação do CAPTCHA. Disparar eventos de mouse não comprova que o widget reconheceu a ação. Se falhar, a sessão continua disponível para resolução manual até o prazo de autenticação terminar.

A captura aguarda a rede do iframe estabilizar. Se uma resposta visual inválida coincidir com mudança da imagem durante o carregamento, o client captura a imagem nova, respeitando o mesmo limite de quatro chamadas. A aprovação observada do hCaptcha interrompe novas inferências, mas o client continua aguardando o TSE. Só após autenticação confirmada informa `solver.status=aceito`.

Uma resposta explícita `pass:false` encerra o solver em modo manual com `provider_rejected`, sem consultar a IA sobre a próxima tela. Essa é uma parada conservadora: mudança de hash, rede ociosa ou recebimento do próximo desafio não comprovam que ele já foi desenhado. A sessão pode continuar manualmente; não há retry automático após rejeição. Os caminhos de aprovação e timeout mantêm o comportamento anterior, sem uma nova garantia de prontidão da próxima tela.

## Servidor MCP

```sh
npm start
```

Configuração no cliente MCP, ajustando o caminho absoluto:

```json
{
  "mcpServers": {
    "tse-certidao": {
      "command": "node",
      "args": ["C:/caminho/para/este-projeto/src/server.js"]
    }
  }
}
```

Ferramentas:

1. `emitir_certidao_quitacao_eleitoral`: recebe os cinco campos acima, abre o formulário, preenche e envia. Retorna `sessao` e `status` sem bloquear a conexão MCP pela duração do desafio.
2. `consultar_emissao`: recebe `{ "sessao": "UUID_RETORNADO" }`. Consulte com intervalo mínimo de dois segundos. Os estados são `autenticando`, `resolvendo_captcha`, `aguardando_captcha`, `emitindo`, `concluido`, `erro` ou `cancelado`. Em `resolvendo_captcha`, aguarde o modelo. Em `aguardando_captcha`, a pessoa pode resolver o desafio no navegador, sem reenviar a emissão. Em `concluido`, `resultado` contém `arquivo`, `mimeType` e `bytes`.
3. `cancelar_emissao`: recebe o mesmo identificador, encerra a espera e fecha o navegador. Não apaga PDFs já salvos.

Uma emissão ativa por processo. São mantidos até vinte estados de sessões recentes, sem tokens ou dados pessoais nos resultados. O processo MCP deve permanecer aberto: não há retomada após reinício. O navegador fecha ao concluir, falhar, cancelar ou encerrar o transporte MCP. O stdout do servidor fica reservado ao protocolo; a comunicação com o launcher Python usa um pipe privado e não recebe os dados do eleitor nem a chave OpenRouter.

`arquivo` é um caminho absoluto **no computador do servidor**. Não transfere o PDF ao disco de um cliente remoto, não publica URL e não inclui o documento no contexto do modelo. Esta implementação é local/stdio; não é um serviço HTTP hospedado.

## Logs para diagnóstico e inspeção por IA

Os logs de produção são JSONL em **stderr**, nunca no stdout reservado ao protocolo MCP. Cada emissão tem `session_id`, sequência, timestamp UTC, configuração do navegador, etapas e um único `emission.summary` terminal. O resumo reúne duração total (incluindo limpeza), chamadas visuais, formato, aprovação observada do hCaptcha, status HTTP de autenticação/emissão, bytes do PDF, desfecho e códigos de erro estáveis. Uma aprovação do hCaptcha não é confundida com autenticação ou emissão bem-sucedida.

O padrão combina [canonical log lines/wide events](https://stripe.com/blog/canonical-log-lines) com exportação [TOON](https://github.com/toon-format/toon) para contexto de IA. JSONL é o registro operacional contínuo; TOON é uma apresentação compacta dos registros selecionados, não um substituto do armazenamento nem uma promessa de economia fixa de tokens. Não há SDK de telemetria externo nem envio automático desses logs a uma IA.

A implementação usa allowlists de campos e valores, sem mensagens de erro livres, payload, CPF, nomes, filiações, cabeçalhos, tokens, imagens, URLs com parâmetros ou caminho do PDF. O processo Python não recebe a chave OpenRouter. `TSE_LOG_LEVEL=off` desliga os eventos e seus observers; o padrão os habilita. O callback opcional `onLog(record)` do client recebe o mesmo registro sanitizado para integração com o harness.

Cancelamentos esperados da inferência não são erros do modelo. Se uma falha transitória for superada e o PDF for emitido, o resumo usa `outcome=success` e `recovered_error_code`, sem um `error_code` terminal residual. Os eventos anteriores preservam o diagnóstico.

Para guardar logs, use redirecionamento do shell em um diretório privado já criado:

```sh
node src/server.js 2>> C:/logs-privados/tse.jsonl
```

No Windows PowerShell 5, use `cmd.exe /d /c "node src/server.js 2>> C:\logs-privados\tse.jsonl"` para preservar os bytes UTF-8 de stderr sem a formatação do stream de erros do PowerShell.

Para inspeção compacta, o exportador seleciona somente os resumos por padrão e reaplica a allowlist:

```sh
npm run --silent logs:report -- C:/logs-privados/tse.jsonl
npm run --silent logs:report -- C:/logs-privados/tse.jsonl --events --session UUID_DA_SESSAO
npm run --silent logs:report -- C:/logs-privados/tse.jsonl --format json
```

O relatório ignora linhas que não correspondam ao schema e informa sua quantidade. Limites: entrada de até 50 MiB, linhas de até 16 KiB e até 10.000 registros selecionados; use arquivos menores para períodos longos. Logs não têm rotação ou retenção automática: configure isso no coletor/Docker ou no armazenamento privado. Não publique logs, HARs ou PDFs.

## Repetições Windows e Docker — 24/11/2026

O lote adicional executado por subagentes ficou assim; sucesso exige autenticação e um novo PDF validado, não só aprovação do hCaptcha:

| Ambiente | Variante | PDFs concluídos | Duração por tentativa |
|---|---|---:|---|
| Windows | SeleniumBase/CDP, HTTP, headful | 1/2 | 257,2 s (falha); 52,5 s (sucesso) |
| Windows | WebKit, browser, headful | 0/2 | 252,5 s; 53,5 s |
| Docker Linux | SeleniumBase/CDP, browser, Xvfb | 2/2 | 49,7 s; 25,3 s |
| Docker Linux | WebKit, browser, headless | 0/2 | 58,8 s; 43,9 s |

No sucesso HTTP Windows, houve exatamente uma requisição nativa bloqueada e uma requisição HTTP própria. Os dois sucessos Docker usaram grade 3×3, uma chamada visual e uma requisição nativa de certidão por emissão; os PDFs têm 238.479 e 238.044 bytes. Em ambos os WebKit Linux, o hCaptcha aprovou e o token foi correlacionado em memória, mas o TSE recusou a autenticação com HTTP 401/categoria captcha. A causa dessa recusa continua sem isolamento.

Nos containers com os mesmos limites de 4 CPUs/6 GiB, o pico amostrado de memória do par SeleniumBase foi 709,9 MiB e o do WebKit, 782,8 MiB. Isso não demonstra vantagem do WebKit neste lote, nem constitui benchmark controlado de motores: headless/headful, desafios e etapas finais diferem. As medições Windows usaram coletores distintos e houve alterações de fonte durante parte daquele lote; não compare seu RSS diretamente com memória de container. Duas tentativas por variante não estabelecem confiabilidade geral.

Passaram 69/69 testes no Windows e na imagem final Linux, além de 6/6 sintéticos Linux, smoke de navegadores e conexão MCP stdio Docker sem rede. A imagem foi congelada durante as emissões Linux. O harness `validation/batch.mjs` preserva logs sanitizados, contagem de requisições, versões, fingerprints e métricas; `--check` valida configuração/HAR sem emissão. Use saída privada fora do código. Consulte [execução Docker](validation/docker/README.md) e [resultados Docker](validation/docker/RESULTS.md), incluindo limites e caminhos dos artefatos privados.

### Diagnóstico visual privado

O client de produção aceita grade DOM 3×3 e o contrato tipado de ações em canvas. O solver preserva a opção explícita `gridOnly: true` para testes e consumidores que queiram recusar canvas: nesse modo tenta o botão oficial de novo desafio no máximo três vezes, com fallback manual se não localizar o controle ou não obter a grade. A validação real dessa política parou em `captcha_refresh_unavailable`, sem clique de refresh; não foi demonstrado que ela consegue obter 3×3. O navegador não garante o formato, e o client não reinicia o formulário nem reutiliza tokens.

O harness aceita `--diagnostics` (ou `-Diagnostics` no runner Docker). É opt-in: não altera a entrada do MCP nem salva imagens por padrão. Cada sessão grava apenas recortes do desafio do iframe, nunca screenshots da página com os dados eleitorais, em `<run>/diagnostics/<sessao>/`. O `index.jsonl` associa por rodada a imagem exata enviada ao modelo e as nove células, a seleção validada, coordenadas planejadas, cliques despachados e estados de seleção antes/depois quando o widget fornece atributos acessíveis. Para arrasto, registra origem/destino normalizados em `selection` e o planejamento em pixels CSS e recortes em `pre_drag`/`post_drag`. Os logs JSONL públicos ao processo guardam apenas o tipo `action`, sem coordenadas ou respostas brutas. Também registra o resultado booleano do provedor sem armazenar tokens. Arquivos têm nomes gerados e SHA256; índices incluem horário UTC e duração.

Capturas de canvas também registram `capture_box` em pixels CSS; os metadados de PNG com cabeçalho IHDR incluem largura e altura da imagem. Isso permite verificar a transformação sem inferir a caixa a partir dos cliques. O motivo estruturado de abstenção é preservado no índice e na allowlist dos logs; texto livre continua rejeitado.

No fluxo por IDs, as etapas privadas `localization` e `id_selection` guardam caixas, IDs, roles, recortes e seleção por ID antes dos centros derivados e eventos executados. Os recortes têm até 256 pixels por dimensão; o decoder limita o PNG a 16 milhões de pixels e a segunda consulta limita original + recortes a 10 MiB. Logs do processo mantêm somente `vision_stage=localize|select`, sem caixas, IDs ou imagens. Não há suporte a digitação, áudio, múltiplos arrastos ou mais de 12 candidatos; essas lacunas não são convertidas em cliques.

```sh
node validation/batch.mjs --engine chromium --channel chrome --launch-mode seleniumbase-cdp --headful --emission-mode browser --repeat 2 --diagnostics --har C:/privado/input.har --output C:/privado/tse-diagnostico
```

Nesse modo de execução não assistida, a tentativa termina se o solver precisar de intervenção manual, em vez de consumir o restante dos quatro minutos do login. Isso é identificado como `solver_stopped`, não como timeout do TSE. Falha de gravação ou limite de artefatos interrompe o lote. O client MCP normal continua permitindo intervenção manual. Cada gravador limita uma sessão a 50 MiB, 80 PNGs e 256 registros, com permissões `0700`/`0600` no POSIX; no Windows, restrinja as ACLs da pasta. Não há publicação nem retenção/exclusão automática desses artefatos.

O solver aguarda a verificação do hCaptcha antes da rodada seguinte. Falhas transitórias de captura — número de células ainda incompleto, imagens em movimento, elementos substituídos e outras categorias específicas — permitem até oito recapturas locais por sessão, sem consumir chamadas ao modelo. O limite de quatro inferências não mudou. Uma falha persistente preserva `capture_code` e `solver_reason`; o prazo de login tem código separado `auth_wait_timeout`. A imagem pode mostrar seleção incorreta ou clique não reconhecido, mas `pass:false` isoladamente não determina qual dessas causas ocorreu.

O lote de volume anterior foi interrompido por mudança de plano: seis tentativas completas, dois PDFs e quatro falhas, mais uma sessão parcial. Seus dados e journal com `plan_changed` permanecem separados; não são misturados aos diagnósticos da nova versão.

### Lote ampliado com cadência controlada

`validation/volume.ps1` reserva dez tentativas em cada uma de cinco variantes: Chrome/SeleniumBase no Docker e Windows, e Chromium empacotado, Firefox e WebKit via Playwright headless no Docker. Todas usam modo `browser`, uma sessão de navegador nova por tentativa e o mesmo processo Node por variante. O teto é de 50 tentativas e 200 chamadas visuais, não uma promessa de concluir 50 PDFs. Há pelo menos 30 segundos entre tentativas/variantes, sem emissões concorrentes; não é um teste de carga do serviço público.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File validation/volume.ps1 -ValidateOnly
```

Esse comando mostra o plano sem emitir. A execução real exige `-HarPath`, `-EnvPath .env` e imagem atualizada. Os resultados ficam por padrão em `%USERPROFILE%/.capy/work/tse-certidao-volume`, fora do código. O journal impede repetição automática de variantes concluídas e bloqueia retomada de tentativas interrompidas/incertas. HTTP 429 encerra o lote; HTTP 401/402/403 do provedor visual também impede novas tentativas. Alteração de fonte ou falha de limpeza interrompe a comparação. Nunca contorne uma parada criando um diretório novo sem avaliar a causa e o orçamento restante.

## Fluxo verificado na exploração

- O client abre o portal oficial `https://www.tse.jus.br/servicos-eleitorais/autoatendimento-eleitoral#/certidoes-eleitor/certidao-quitacao-eleitoral`, preservando a origem do HAR. A versão anterior abria `tn3.tse.jus.br` diretamente; o portal funcionou no Chrome visível e foi restaurado como ponto de entrada. Ainda não foi comprovado que a origem anterior causava o HTTP 401.
- O formulário pede nome, CPF/título, nascimento e filiações. A aplicação carrega o SDK oficial do hCaptcha com renderização explícita e chama `hcaptcha.execute(..., {async: true})` antes de autenticar. Na exploração real, apresentou um desafio visual. Portanto, não se pode prometer execução autônoma em toda tentativa.
- O próprio site envia `POST https://cad-api.tse.jus.br/eleitor-oauth/oauth/token` com formulário `grant_type=password`, dados do eleitor e `token_captcha`. O client aguarda essa resposta, sem copiar o token do HAR.
- Somente após HTTP 2xx e presença de `access_token`, o client aguarda a resposta PDF emitida pela página ou faz a requisição HTTP própria, conforme `TSE_EMISSION_MODE`. O modo HTTP usa a chave `API-Authorization` da requisição que acabou de autenticar e chama `POST /eleitor-servico/services/eleitoral/v3/eleitores/certidao-quitacao-eleitoral` pelo `APIRequestContext` do mesmo navegador. Não exporta tokens.
- O interceptor público do frontend envia `Authorization: Bearer` com o token de acesso obtido na autenticação, além de `API-Authorization`. O HAR não continha esse cabeçalho; a ausência na captura não comprova ausência na requisição original. O client acompanha o interceptor e mantém o token somente em memória. Os demais cabeçalhos operacionais são `sistema=tn3-web`, `usuario=tn3-web` e `ip=1.1.1.1`; esse último é um valor do cliente oficial, não uma descoberta do IP do usuário.

Os endpoints são de uma aplicação web, não uma API pública para terceiros confirmada. Confirme as condições de uso e a autorização com o TSE antes de produção. O documento implementado é **quitação eleitoral**, não certidão de crimes eleitorais.

## Segurança e validação

Use apenas com autorização do titular. Dados pessoais aparecem no navegador e são enviados ao TSE; o agente/cliente MCP também pode registrar argumentos. O servidor não registra payloads, credenciais ou respostas brutas. O navegador usa um contexto novo por emissão; nenhuma credencial da captura é embutida no código.

Os PDFs têm nomes aleatórios sem CPF e são criados sem sobrescrever arquivos existentes. Em POSIX, recebem modo `0600`; no Windows, restrinja as ACLs da pasta. Defina uma política de retenção e exclusão. Mantenha o JSON real e o HAR fora do versionamento.

O download exige HTTP 200, Content-Type PDF, assinatura `%PDF-` e tamanho final de até 10 MiB; isso não verifica assinatura digital nem autenticidade documental. A requisição própria do modo HTTP tem timeout de 30 segundos, sem redirects ou retries do client. No modo browser, a aplicação oficial controla a requisição e o client observa a resposta durante o prazo da sessão. O transporte Playwright recebe o corpo antes da checagem de tamanho; não é um limite de memória em streaming.

Os testes cobrem dados fictícios, navegador simulado, PDF pela página e por HTTP simulados, desafio pendente, cancelamento, erros e integração MCP real via stdio. Esses testes não provam emissão real no TSE. Separadamente, uma validação autorizada via SeleniumBase/CDP obteve `pass: true` do hCaptcha, autenticou com HTTP 200 e salvou um novo PDF de 239.087 bytes, diferente do arquivo do HAR. Essa rodada usou o solver por pontos. O PDF extraído anteriormente do HAR não conta como nova emissão.

A implementação final do launcher gerenciado também foi validada no modo `browser`: duas rodadas por pontos, `pass: true`, autenticação HTTP 200 e PDF de 238.095 bytes salvo a partir da resposta da própria página. Seu conteúdo difere do PDF do HAR. O launcher Python encerrou ao finalizar. Passaram 58 testes unitários/integração e quatro testes sintéticos em Chrome real após a correção de carregamento.

Em erros de autenticação, `diagnosticoAuth` informa a categoria da resposta e, quando a requisição está disponível, apenas o booleano `captchaEnviado`. Códigos OAuth permitidos e indicadores como `invalido` ou `expirado` são derivados da mensagem do TSE, sem retornar o corpo bruto ou o token. Esses indicadores descrevem a resposta, não uma causa comprovada.

No Firefox/grade, também foi confirmado `pass: true` do hCaptcha e envio do mesmo token gerado pelo provedor, mas o TSE respondeu HTTP 401 com código `unauthorized` e indicador `invalido`. Portanto, essa tentativa não falhou por simples ausência do campo de token nem por falta de seleção visual aceita pelo hCaptcha. A causa exata da recusa do TSE nessa abertura ainda não foi isolada; a abertura direta pelo Playwright não é o caminho padrão validado para emissão.

Na comparação sem solver, Chrome apresentou pontos; Edge, Brave, Firefox e SeleniumBase CDP apresentaram grade 3×3; WebKit apresentou ambos. A rodada posterior com solver no SeleniumBase/CDP apresentou pontos e emitiu o PDF, portanto a grade não é fixa por navegador. Nenhum cliente comprovou um caminho sem CAPTCHA até um PDF. SeleniumBase padrão não chegou à autenticação na janela observada, portanto foi inconclusivo. CloakBrowser não chegou ao portal e encontrou um fluxo de licença. Android real não foi executado por falta de SDK/emulador local; emulação de dispositivo no Chrome não equivale a Android real.

`npm run test:browser` valida pontos, arrasto e grade com páginas sintéticas e iframe interceptado localmente, em escalas de tela 1 e 2. Os arquivos são executados em sequência para evitar abrir vários browsers ao mesmo tempo no contêiner limitado a 512 PIDs. `TSE_TEST_ENGINES=chromium,firefox,webkit npm run test:browser` inclui os três motores. Esses testes não contatam hCaptcha nem OpenRouter: verificam geometria e eventos, não a aprovação de um desafio real.

As fixtures adicionais de Chromium separam centros corretos, pontos deslocados e escolha dos objetos errados em DPR 1 e 2; o executor pode despachar corretamente uma resposta visual incorreta. Outra fixture reproduz rejeição, mudança de marcadores da tela antiga e recebimento de B antes de sua renderização: deve haver somente uma consulta e uma submissão. Essas verificações não provam a qualidade perceptiva do modelo. O contrato atual ainda não tem contagem explícita de cliques por alvo; coordenadas repetidas são rejeitadas.

`src/tse.js` também preserva o adaptador HTTP de baixo nível da primeira versão, testado separadamente. Ele exige token CAPTCHA e chave fornecidos pelo chamador e não é exposto como ferramenta MCP. O fluxo padrão está em `src/browser.js`.
