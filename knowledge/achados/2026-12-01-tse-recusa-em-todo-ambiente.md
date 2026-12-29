# TSE: a emissão passou a ser recusada em qualquer ambiente

- **Data:** 2026-12-01 (medição); referência de sucesso de 2026-11-24
- **Confiança:** medida
- **Afeta:** qualquer plano de hospedar a automação do TSE, e o próprio funcionamento dela hoje

## O que mudou

Em 24/11 a automação autenticou e emitiu a certidão: 2/2 no SeleniumBase/CDP headful dentro
da imagem Docker do repo, `auth_http: 200`, `pdf_http: 200`, PDF de 238 KB. Em 01/12, o mesmo
código, os mesmos dados do eleitor e a mesma imagem foram recusados em todos os ambientes
testados:

| ambiente | arquitetura | dados | autenticação |
| --- | --- | --- | --- |
| VPS Hetzner, Chrome do host, `--no-sandbox` | aarch64 | reais | 401 (4 tentativas) |
| VPS brasileira, Chrome do host, `--no-sandbox` | x86_64 | sintéticos | 401 (2 tentativas) |
| VPS brasileira, imagem Docker do repo | x86_64 | sintéticos | 401 (2 tentativas) |
| VPS brasileira, imagem Docker do repo | x86_64 | reais | 401 (2 tentativas) |
| Máquina local, Chrome do host no Windows | x86_64 | reais | 401 (2 tentativas) |
| Máquina local, imagem Docker do repo | x86_64 | reais | 401 (2 tentativas) |
| Máquina local, imagem Docker do repo, **24/11** | amd64 | reais | **200, PDF emitido** |

Em todas as falhas o hCaptcha foi resolvido e o provedor respondeu `pass: true` com token
presente. Numa das execuções de hoje o veredito veio na primeira rodada, sem timeout, e ainda
assim a autenticação deu 401 — então não é a retentativa do desafio.

## A leitura correta

Não é a VPS, não é ARM, não é flag de Chrome nem o IP. Quatro ambientes distintos, incluindo
a máquina residencial com a imagem que funcionou em 24/11, foram recusados no mesmo dia. O que
mudou está do lado do portal, entre 24/11 e 01/12.

Isso corrige uma conclusão anterior desta base, que atribuía os 401 à VPS: a VPS foi apenas o
primeiro lugar onde testamos depois da mudança.

## O que investigar a seguir

1. Comparar a requisição de autenticação de hoje com a de 24/11 nos artefatos daquele lote
   (`production.jsonl` em `~/.capy/work/tse-certidao-docker/20261124-201009-live-chromium/`):
   se o portal passou a exigir um campo novo, aparece ali.
2. Conferir se o formulário do Autoatendimento mudou desde 24/11 (campos, ordem, sitekey do
   hCaptcha).
3. Se nada mudou do nosso lado, é caso de olhar o critério do TSE: token aceito pelo provedor
   e recusado pelo portal é o mesmo padrão que já vimos no CadÚnico, com outro mecanismo.

## Duas travas de ambiente que custaram tempo (e continuam valendo)

- **`python3-tk` é obrigatório** para o SeleniumBase no Linux. Sem ele, o `pyautogui` chama
  `sys.exit` e a abertura do navegador morre em 1 s com `startup_failed`, sem mensagem útil.
- **`--no-sandbox` é obrigatório** no Ubuntu 24.04 quando o Chrome roda no host, porque o
  AppArmor bloqueia user namespaces não privilegiados. Em Docker, o sandbox funciona: basta
  `--security-opt seccomp=unconfined`.

## Evidência

- Seis execuções em 01/12, todas com `auth_http: 401`, `provider_pass: true`,
  `error_code: auth_rejected`, `diagnosis: captcha`.
- `tse/validation/docker/RESULTS.md` para o lote de 24/11, que continua sendo o último sucesso
  registrado.
- Dados do eleitor e `.env` nunca entraram no repositório; os arquivos usados nos testes foram
  apagados das máquinas ao fim.
