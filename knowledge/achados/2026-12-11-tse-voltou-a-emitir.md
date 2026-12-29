# TSE: a autenticação voltou e o "PDF recusado" era gravação local

- **Data:** 2026-12-11 (medição); comparação com 2026-11-24 (sucesso) e 2026-12-01 (401)
- **Confiança:** medida (emissão real), com duas ressalvas registradas abaixo
- **Afeta:** `tse/src/browser.js`, `tse/src/tse.js`, `tse/src/logging.js`, e o achado
  `2026-12-01-tse-recusa-em-todo-ambiente.md`, que deixa de descrever o estado atual

## O que medimos hoje

Com o mesmo código de 24/11 (fingerprint `e77f0dcc` de `src/browser.js`), os dados reais do
eleitor e a imagem `tse-2411-vnc`, a autenticação **passou**: `auth_http: 200`, captcha
aceito pelo provedor (`provider_pass: true`), e a certidão foi emitida — PDF 1.5 de 2
páginas, 238.795 bytes, em 60,7 s. Ou seja, o 401 registrado em 1º/12 não se reproduz no dia
11/12; a conclusão anterior de "recusa em todo ambiente" era um retrato daquele dia, não um
estado permanente.

## O defeito que estava escondido atrás do rótulo

Antes da emissão bem-sucedida, uma rodada chegou a `pdf_http: 200` e falhou ao gravar:
`EACCES: permission denied, mkdir '/results'`. O `TSE_OUTPUT_DIR` da configuração apontava
para `/results`, que não existe no contêiner, e o `catch` genérico do projeto transformava
qualquer exceção em `transport_or_timeout`. Foi esse rótulo que alimentou a leitura de
"o portal recusou": o PDF já tinha vindo.

Correção aplicada: `garantirDiretorio` confere o diretório com uma escrita de teste antes de
subir o navegador, e erro de sistema na emissão vira `output_dir_unwritable` com mensagem
própria. Verificado isoladamente: `/results` reprova, `/data/certidoes` passa.

## Ressalvas medidas

- **Variabilidade do captcha:** em 5 rodadas de hoje, 2 terminaram sem `provider_pass` e
  caíram para modo manual, que estoura o `waitForResponse` de 240 s. A taxa de sucesso do
  solver é o fator dominante do resultado, não o portal.
- **CLI do branch:** o `src/cli.js` do branch falha antes de subir o navegador mesmo com
  diretório gravável, e falha igual sem as mudanças de hoje — é problema próprio do branch,
  ainda não diagnosticado (o construtor exportado por `browser.js` não é o `CertidaoBrowserClient`
  que o CLI espera).

## O que investigar a seguir

1. Alinhar o `src/cli.js` do branch com o export real do `browser.js` e repetir a emissão.
2. Medir a taxa de sucesso do solver em 10 rodadas no branch, para separar falha de captcha
   de falha de fluxo.
3. Revisitar `2026-12-01-tse-recusa-em-todo-ambiente.md`: manter o registro histórico, mas
   marcar que não reproduziu em 11/12.
