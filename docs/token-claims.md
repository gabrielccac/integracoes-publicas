# Meu INSS: conteúdo dos tokens de sessão

Catálogo dos claims observados no `access_token` e no `miToken` emitidos pelo
login do Meu INSS/GOV.BR. Foi levantado em 2026-12-24 decodificando tokens de
contas de teste reais; nenhum valor real é reproduzido aqui. Os exemplos são
sintéticos. Nomes, enums e formatos descrevem amostras observadas, não um
contrato oficial do INSS/GOV.BR.

`token_claims()` em [`inss.session`](../src/inss/session.py) apenas decodifica o
payload do JWT; ele **não verifica a assinatura**. Use esses dados somente depois
de obter o token por TLS a partir da troca do `oauth_code`/bootstrap oficiais, e
não para autenticar um JWT fornecido pelo cliente.

Validade, renovação e limites de sessão estão em
[session-tokens.md](session-tokens.md).

## Visão geral

| Valor | Origem e envio | Validade observada | Papel |
| --- | --- | --- | --- |
| `oauth_code` | callback do SSO após a senha; trocado no endpoint `govbrservices/token` | curta, uso único | obtenção do `access_token` |
| `access_token` (`localStorage.ifs_auth`) | resposta da troca do código; enviado como `Authorization: Bearer <token>` | ~3.600 s | identidade e contexto de autenticação OAuth |
| `miToken` (`localStorage.miToken`) | bootstrap `GET /apis/usuarioservices/info/{cpf}?refreshPedidos=false`; enviado no header `miToken` junto com o Bearer | ~86.400 s | contexto da aplicação Meu INSS e snapshot de dados do cliente |

As chamadas à API precisam dos dois tokens juntos. O `miToken` sozinho não
autentica, não renova o `access_token` e não gera novo `oauth_code`. A validade
útil termina quando o primeiro token expira.

## `access_token`

| Claim | Tipo / formato observado | Conteúdo e uso |
| --- | --- | --- |
| `sub` | string de 11 dígitos | CPF do titular. O login compara com o CPF informado (`http_login`) e a troca do código rejeita divergência (`exchange_code`). |
| `aud` | string | audiência OAuth; observado `autorizar.meu.inss.gov.br`. |
| `iss` | string | emissor; observado `https://www.dataprev.gov.br`. |
| `name` | string | nome da conta GOV.BR. |
| `email` | string | e-mail da conta GOV.BR. Pode ser um e-mail compartilhado ou de terceiro (por exemplo, de advogado); não presumir que é exclusivo do titular. |
| `level` | string | nível de confiabilidade da conta GOV.BR. Observados `gold` e `bronze`; `silver`/`prata` pode aparecer em outras contas. Útil para saber se o cliente atende requisitos de serviços que exigem nível maior. |
| `scope` | lista de strings | escopos/serviços associados ao token. Observados `tse_facial`, `balcao_govbr` e `selo_kba_previdencia`. **Não é uma lista de portais em que o cliente tem cadastro.** |
| `amr` | lista de strings | métodos de autenticação usados; observado `["passwd", "captcha"]`. Pode indicar presença de outro fator em outros fluxos. |
| `agent` | booleano | flag de agente/procurador; `false` nos casos observados. |
| `nbf`, `iat`, `exp` | inteiros epoch (segundos) | início de validade, emissão e expiração; `exp - iat` foi 3.600 s nas amostras. |

Exemplo sintético:

```json
{
  "sub": "12345678909",
  "aud": "autorizar.meu.inss.gov.br",
  "agent": false,
  "nbf": 1760000000,
  "level": "bronze",
  "amr": ["passwd", "captcha"],
  "scope": ["balcao_govbr"],
  "iss": "https://www.dataprev.gov.br",
  "name": "MARIA EXEMPLO DA SILVA",
  "exp": 1760003600,
  "iat": 1760000000,
  "email": "maria.exemplo@example.invalid"
}
```

## `miToken`

No payload do JWT, `pessoa`, `perfil`, `nbsJson` e `pedidos` chegaram como
**strings JSON** (objetos/arrays serializados). O código existente faz
`json.loads` em `pessoa` e `nbsJson` quando necessário; os exemplos abaixo já
mostram esses valores expandidos.

| Claim | Tipo / formato observado | Conteúdo e uso |
| --- | --- | --- |
| `iss` | string | `https://www.dataprev.gov.br`. |
| `cpf` | string | CPF do titular; no topo do token aparece como string com zeros à esquerda. |
| `nbf`, `iat`, `exp` | inteiros epoch (segundos) | `exp - iat` foi 86.400 s nas amostras. |
| `pessoa` | objeto (serializado como string) | qualificação cadastral; ver tabela abaixo. |
| `perfil` | objeto (`id`, `descricao`) | perfil de negócio no Meu INSS; ver abaixo. |
| `nbs` | lista de strings | números de benefício autorizados para a sessão; usado como whitelist de NBs em cartas, laudos e CRER. |
| `nbsJson` | objeto com `listaBeneficios` | relação de benefícios do cliente; ver abaixo. |
| `pedidos` | lista de objetos | snapshot de requerimentos/processos; ver abaixo. |

### `pessoa`

| Campo | Formato observado | Conteúdo e uso |
| --- | --- | --- |
| `cpf` | número inteiro (sem zeros à esquerda) | CPF do titular; normalizar antes de comparar. |
| `nitPrevalente` | número inteiro | NIT principal. `api_client` usa para preencher endpoints do CNIS (`{nit}`), com fallback para o CPF. |
| `nome` | string | nome completo. `api_client` usa como parâmetro `nome` no detalhe de tarefa PAP. |
| `nomeMae` | string | nome da mãe. |
| `dataNascimento` | string `DD/MM/AAAA` | data de nascimento. |
| `codigoSexo` | inteiro | código de sexo; observado `1`. A tabela completa de valores não foi confirmada. |
| `identidades` | lista de strings | identificadores internos (tamanhos e formatos variados). A semântica não está documentada; não presumir que seja RG/CNH. |
| `elos` | lista de inteiros | vínculos internos; a semântica não está documentada. Pode estar vazia. |

### `perfil`

Objeto `{id, descricao}` que resume a situação cadastral no Meu INSS. Valores
observados:

| `id` | `descricao` |
| --- | --- |
| 2 | `COM PEDIDO E SEM BENEFICIO` |
| 4 | `COM APOSENTADORIA` |

Outros valores podem existir. É um snapshot do momento da emissão do token.

### `nbsJson.listaBeneficios`

Cada item descreve um benefício. Campos observados (os de data são opcionais e
variam conforme a situação):

| Campo | Formato observado | Conteúdo |
| --- | --- | --- |
| `numero` / `nb` | string de dígitos | mesmo número de benefício, em campos duplicados. |
| `especie` / `descricaoEspecie` | string | descrição da espécie; nos casos observados os dois campos repetem o mesmo texto. |
| `codigoEspecie` | inteiro | código da espécie. Observados `31` (auxílio por incapacidade temporária previdenciário), `32` (aposentadoria por incapacidade permanente previdenciária), `36` (auxílio-acidente previdenciário) e `41` (aposentadoria por idade). |
| `situacao` | string | observados `ATIVO`, `CESSADO` e `INDEFERIDO`. |
| `dataInicioBeneficio` | ISO 8601 com fuso, ex. `2026-01-01T00:00:00-0300` | início do benefício. |
| `dataDespachoBeneficio` | ISO 8601 com fuso | data do despacho/concessão. |
| `dataProcessoIndeferimento` | ISO 8601 com fuso | data do indeferimento; aparece nos `INDEFERIDO`. |
| `dataRenovacaoSenha` | ISO 8601 com fuso | data de renovação de senha; pode aparecer em `ATIVO` e `CESSADO`. |

`session_benefits()` valida que cada `numero` está em `nbs` e normaliza os
campos para `benefit_number`, `benefit_name`, `benefit_type_code`,
`benefit_status`, `benefit_start_date`, `decision_date` e `denial_date`.
`list_medical_reports()` filtra os códigos de espécie oferecidos pela página de
laudos médicos: 31, 32, 36, 87, 88, 91, 92, 94, 95 e 96.

Esses dados **não incluem pagamento**: não há valor, banco, data do primeiro
pagamento nem margem. `situacao: ATIVO` com `dataInicioBeneficio` é apenas um
sinal de triagem; a confirmação de crédito/pagamento exige o histórico oficial.

### `pedidos`

Lista de requerimentos/processos administrativos. Campos observados por item:

| Campo | Formato observado | Conteúdo |
| --- | --- | --- |
| `id` | inteiro | identificador interno do pedido. |
| `siglaServico` | string | sigla do serviço; exemplos observados: `CONCBI`, `TAR`, `TAIU`, `PPBI`, `TASIRP`. |
| `nomeServico` | string | nome do serviço, ex. `Aposentadoria por Idade Urbana`. |
| `protocolo` | string de dígitos | número de protocolo; o tamanho varia entre serviços. |
| `status` | string | observados `CONCLUIDO` e `CANCELADO`. |
| `dataConclusao` | ISO 8601 UTC (`Z`) | data de conclusão, quando concluído. |
| `dataExigencia` | ISO 8601 UTC (`Z`) | data de exigência, quando houve. |
| `dataCancelamento` | ISO 8601 UTC (`Z`) | data de cancelamento, quando cancelado. |
| `tipo` | string | observado `T`. Sem documentação do significado. |

É um snapshot; os itens e campos de data variam conforme o status do pedido. O
código atual não consome `pedidos`: a lista de tarefas/PAP é consultada em
`/SagService/tarefa`.

### Exemplo sintético de `miToken`

```json
{
  "nbf": 1760000001,
  "iss": "https://www.dataprev.gov.br",
  "cpf": "12345678909",
  "iat": 1760000001,
  "exp": 1760086401,
  "pessoa": {
    "cpf": 12345678909,
    "nitPrevalente": 12345678901,
    "nome": "MARIA EXEMPLO DA SILVA",
    "nomeMae": "JOANA EXEMPLO DA SILVA",
    "dataNascimento": "01/01/1965",
    "codigoSexo": 1,
    "identidades": ["00000000000000000001"],
    "elos": [10000000001]
  },
  "perfil": {"id": 4, "descricao": "COM APOSENTADORIA"},
  "nbs": ["1000000001", "1000000002"],
  "pedidos": [
    {
      "id": 100000001,
      "siglaServico": "TAIU",
      "nomeServico": "Aposentadoria por Idade Urbana",
      "protocolo": "1000000000001",
      "status": "CONCLUIDO",
      "dataConclusao": "2026-01-15T12:00:00Z",
      "dataExigencia": "2025-12-20T12:00:00Z",
      "tipo": "T"
    }
  ],
  "nbsJson": {
    "listaBeneficios": [
      {
        "numero": "1000000001",
        "nb": "1000000001",
        "especie": "APOSENTADORIA POR IDADE",
        "descricaoEspecie": "APOSENTADORIA POR IDADE",
        "codigoEspecie": 41,
        "situacao": "ATIVO",
        "dataDespachoBeneficio": "2026-01-15T00:00:00-0300",
        "dataInicioBeneficio": "2026-01-01T00:00:00-0300",
        "dataRenovacaoSenha": "2026-01-15T00:00:00-0300"
      },
      {
        "numero": "1000000002",
        "nb": "1000000002",
        "especie": "AUXÍLIO POR INCAPACIDADE TEMPORÁRIA PREVIDENCIÁRIO",
        "descricaoEspecie": "AUXÍLIO POR INCAPACIDADE TEMPORÁRIA PREVIDENCIÁRIO",
        "codigoEspecie": 31,
        "situacao": "INDEFERIDO",
        "dataProcessoIndeferimento": "2024-03-20T00:00:00-0300"
      }
    ]
  }
}
```

## O que o código já usa

| Dado | Onde é usado |
| --- | --- |
| `access_token.sub` | conferência de identidade com o CPF no login e na troca do código. |
| `iat`/`exp` dos dois tokens | `token_validity()` e `token_claims()` para calcular validade e tempo restante. |
| `miToken.nbs` | whitelist de NBs da sessão em `session_benefits()` e `concession_letters()`. |
| `miToken.nbsJson.listaBeneficios` | lista de benefícios, cartas, laudos e CRER (`session_benefits()`). |
| `miToken.pessoa.nitPrevalente` | preenchimento de `{nit}` nos endpoints do CNIS, com fallback para o CPF. |
| `miToken.pessoa.nome` | parâmetro `nome` do detalhe de tarefa PAP. |

`access_token` (`level`, `scope`, `amr`, `agent`, `name`, `email`) e `miToken`
(`pessoa.nomeMae`, `dataNascimento`, `codigoSexo`, `identidades`, `elos`,
`perfil`, `pedidos`) ainda não são consumidos nem persistidos pelo repositório.
Se forem usados em relatórios ou regras de fluxo, trate os valores ausentes e
desconhecidos de forma tolerante.

## Cuidados e limites

- **Snapshot:** `miToken` é emitido com `refreshPedidos=false`. `situacao`,
  `nbsJson` e `pedidos` refletem o momento da emissão; não são atualização em
  tempo real nem comprovam pagamento.
- **Escopos:** `scope` indica serviços/selos habilitados no token, não portais
  onde o cliente possui cadastro.
- **Campos internos:** `identidades`, `elos`, `codigoSexo` e `tipo` não têm
  semântica documentada pelo INSS; evite inferir RG, CNH, parentesco ou
  categorias sem confirmação.
- **Enums:** as listas de `level`, `scope`, `situacao`, `perfil` e `status` são
  amostras; novas contas podem trazer outros valores.
- **Sem assinatura verificada:** `token_claims()` apenas decodifica. Não aceite
  claims de um JWT não confiável como decisão de autorização.
- **Dados pessoais (LGPD):** os tokens carregam CPF, nome, nome da mãe, data de
  nascimento, NIT, identidades, benefícios, protocolos e e-mail. Nunca registre
  JWT, cookies ou `miToken` crus em logs, receipts ou commits; o `receipt` do
  projeto é sanitizado de propósito. Se for persistir dados extraídos, limite
  ao necessário, proteja em repouso e defina prazo de retenção.
