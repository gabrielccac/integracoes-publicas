# SeleniumBase funcionou num ambiente e não em outro

- **Data:** 2026-11-30
- **Confiança:** relato — falta medição
- **Afeta:** escolha de biblioteca de automação, decisão futura de reescrever algo em SeleniumBase

## O que sabemos

Relato do Gabriel: uma implementação com SeleniumBase funcionou em um ambiente e falhou em
outro. Não há registro de qual ambiente era cada um, qual versão da biblioteca, nem o erro
exato.

Isso combinaria com o que já está medido no caso do egress
([AWS contra Azure](2026-11-28-egress-aws-vs-azure.md)): quando o mesmo código tem
resultado oposto em duas máquinas, a diferença costuma estar na rede de saída ou na versão
do navegador da imagem, não na biblioteca. Mas para SeleniumBase especificamente isso ainda
é hipótese, não medição.

## O que falta para virar medida

1. Reproduzir o mesmo script nos dois ambientes, com a versão da biblioteca e a versão do
   Chrome anotadas, e o erro exato no primeiro passo que diverge.
2. Separar três hipóteses: rede/egress (como no caso AWS/Azure), versão de Chrome ou driver
   na imagem, e comportamento do gerenciador de download da biblioteca.
3. Registrar o resultado em `validation/` como qualquer outra execução real, mesmo que o
   desfecho seja "não funcionou".

## Por que registrar agora

Porque a pergunta "vale usar SeleniumBase em vez do que temos?" aparece sempre que alguém
enfrenta instabilidade, e a resposta atual é "não sabemos, já falhou uma vez". Com a medição
feita, ou a biblioteca entra com confiança, ou a hipótese morre e ninguém gasta tempo nela de
novo.

## Evidência

- Nenhuma medição própria ainda.
