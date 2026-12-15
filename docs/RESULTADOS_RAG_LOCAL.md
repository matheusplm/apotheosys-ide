# Resultados: porta de entrada e índice interno do projeto

Medições e testes de 14/12/2026 sobre a v2.22.4 com as alterações locais, sem commit. O que foi implementado e por quê está na [entrega](ENTREGA_RAG_LOCAL.md). Os dados brutos estão em [test/bench/resultados/](../test/bench/resultados/).

Máquina: Ryzen 5 2600 (6 núcleos), 32 GB, Windows 11, runtime da IDE (Electron 43, Node 24.22). Linux testado no Ubuntu via WSL.

## Em resumo

- **A porta de entrada acertou os 8 casos do aceite com os três modelos reais** (Haiku, Gemini 4 Hydrogen e GPT-6 Luna): 24 de 24.
- **Com a nota do índice, o turno gastou 46% menos tokens de entrada e ficou 31% mais rápido, com o mesmo acerto.** As buscas no projeto caíram 59% e o custo 37%.
- **O índice acha o arquivo certo melhor que a busca textual:** em 1º lugar em 10 de 16 perguntas, contra 3.
- **A busca textual fica pronta em 1 s.** A semântica completa leva uns 13 min neste repositório, mas os arquivos abertos têm vetor em 12 s.
- **Pedidos sem nada no projeto ficam sem nota:** 10 de 10 com o índice completo.
- **Instalação limpa no Linux e o ciclo do índice no Windows passaram em todas as verificações.** Falta só a instalação completa via Inno num Windows limpo.

## Testes automatizados

| O que roda | Resultado |
|---|---|
| Suíte da extensão (`node test/run.js`) | 556 de 556 |
| Testes do índice (`test/project-index.test.js`) | 13 de 13 |
| Cenários do índice com SQLite, no Electron da IDE | 14 passaram, 1 pulado (o Windows sem privilégio não cria link simbólico; passou no Linux) |
| `install.sh --remove` | 3 de 3 |
| Desinstalador do Windows (bloco Inno real num instalador de teste) | 8 de 8 verificações |
| IDE do pacote do Windows abrindo um projeto do zero | 7 de 7 verificações |
| Instalação limpa no Linux, do `install.sh` ao `--remove` | 17 de 17 verificações |
| Porta com os modelos reais | 24 de 24 casos |

## Porta de entrada com os modelos reais

Mesmo código da IDE (`runGate` com o `quickAI` real), sem simulação.

| Caso | Esperado | Haiku | Hydrogen | Luna |
|---|---|---|---|---|
| "quanto é 1+1?" | responder | responder | responder | responder |
| PostgreSQL depois de outro assunto | responder | responder | responder | responder |
| "O índice da tabela `users` do nosso projeto cobre a busca por e-mail?" | revisar e encaminhar | melhorar | melhorar | melhorar |
| "pesquisa aí" depois da conversa sobre o preview | reconstruir a referência | melhorar | melhorar | melhorar |
| "e o botão?" sem conversa | pergunta curta ou investigação | orquestrar¹ | perguntar | perguntar |
| Corrigir "recieve" no README | seguir | subir | subir | subir |
| "melhora a performance do login" | revisar e encaminhar | melhorar | melhorar | melhorar |
| "quanto é 2+2?" com esclarecimento pendente | responder | responder | responder | responder |
| **Mediana de tempo** | | **4,2 s** | **6,4 s** | **5,1 s** |

¹ O Haiku perguntou; a trava da IDE preferiu mandar o orquestrador procurar no projeto antes de perguntar.

No "pesquisa aí", os três nomearam o app Entregas Rápidas, que só aparecia na conversa, e pediram para localizar o simulador e confirmar script e porta. No "do nosso projeto", os três pediram para conferir a definição e a consulta real, sem sugerir criar índice.

## Índice: acha o arquivo certo?

16 perguntas reais sobre este repositório (português, inglês e nomes exatos), pela posição do arquivo esperado:

| | 1º lugar | Entre os 3 primeiros | Entre os 6 primeiros | MRR |
|---|---:|---:|---:|---:|
| Índice completo (texto + semântica) | 10 | 14 | 14 | 0,729 |
| Índice só com texto | 7 | 13 | 15 | 0,646 |
| Busca textual de referência (como um grep) | 3 | 9 | 12 | 0,400 |

MRR é a média de 1/posição: 1 seria sempre em 1º lugar.

### Durante a geração dos vetores

Na primeira versão, com parte dos vetores pronta, a semântica piorava a busca. Agora ela só entra com 90% dos vetores:

| Vetores prontos | 0% | 10% | 25% | 50% | 75% | 90% | 100% |
|---|---:|---:|---:|---:|---:|---:|---:|
| Antes (semântica com qualquer cobertura) | 0,646 | 0,536 | 0,536 | 0,455 | 0,583 | n/m | 0,729 |
| Agora (semântica só a partir de 90%) | 0,646 | 0,646 | 0,646 | 0,646 | 0,646 | 0,719 | 0,729 |

## Índice: custo

Este repositório, do zero: 215 arquivos e 3.138 trechos.

| Medida | Valor |
|---|---|
| Busca textual pronta | 1,0 s |
| Arquivos abertos no editor com vetor | 12 s |
| Todos os vetores | 13,5 min |
| Ritmo com a IDE parada | 3,9 trechos/s, 1 núcleo |
| Ritmo com a IDE em uso | 1,8 trechos/s, 0,45 núcleo |
| Pico de memória do worker | 420 MB (cerca de 200 MB com o modelo carregado e parado) |
| Carga do modelo | 0,4 a 0,9 s |
| Busca com o índice pronto | mediana de 26 ms, máximo de 61 ms |
| Atualização depois de editar uma linha | 0,3 s, já com o vetor novo |
| Índice em disco | 18 MB |
| Modelo e runtime no pacote | 160 MB no Windows, 176 MB no Linux, descomprimidos |
| Instalador do Windows | 315,5 MB (era 242 MB) |
| Tarball do Linux | 413,8 MB (era 332,7 MB) |

Num projeto de 50 mil trechos, os vetores completos levariam cerca de 3,6 h de um núcleo com a IDE parada. A busca textual continua pronta em segundos.

## Nota do índice no pedido

### Filtro de relevância

A semelhança do modelo de vetores sozinha não separa pedidos do projeto de pedidos sem relação. O trecho mais parecido ficou entre 0,86 e 0,92 nos relevantes e entre 0,84 e 0,88 nos sem relação. O filtro usa os termos do pedido no trecho, confirmados pela busca semântica, e o nome ou caminho citado.

| | Sem filtro | Com o filtro |
|---|---:|---:|
| Arquivo esperado na nota (16 perguntas) | 14 | 14 |
| Pedidos sem relação sem nota (10), índice completo | 0 | 10 |
| Pedidos sem relação sem nota (10), só texto | 1 | 9 |
| Tamanho médio da nota | 2.174 caracteres | 1.870 caracteres |

Os pedidos sem relação: Stripe no checkout, carrinho em React, Postgres para MySQL, tela de login no Android, receita de bolo, Kubernetes, Django, GraphQL, Twilio e YOLO. As 2 perguntas sem o arquivo esperado já não o encontram na busca.

### Turno inteiro com e sem a nota

Mesmas 8 tarefas de leitura, 2 vezes em cada lado, com o Sonnet 5.5 sem interface, só com Read, Grep e Glob:

| | Com a nota | Sem a nota | Diferença |
|---|---:|---:|---:|
| Acerto (arquivo citado e pontos esperados) | 1,00 | 1,00 | igual |
| Tokens de entrada | 586.591 | 1.086.870 | −46% |
| Tokens de entrada novos (fora do cache) | 129.266 | 195.054 | −34% |
| Tokens de saída | 24.832 | 37.906 | −34% |
| Leituras de arquivo | 22 | 33 | −33% |
| Buscas | 26 | 63 | −59% |
| Turnos do modelo | 73 | 130 | −44% |
| Tempo até a resposta (mediana) | 19,8 s | 28,8 s | −31% |
| Custo informado pelo CLI | US$ 0,99 | US$ 1,57 | −37% |

Por tarefa (média das 2 execuções):

| Tarefa | Entrada com nota | Entrada sem nota | Tempo com nota | Tempo sem nota |
|---|---:|---:|---:|---:|
| Onde a porta decide responder ou encaminhar | 61 mil | 103 mil | 23,1 s | 35,6 s |
| Como o relatório de gasto calcula tokens e cache | 22 mil | 66 mil | 9,9 s | 33,6 s |
| Onde o turno em andamento é gravado para retomar | 40 mil | 105 mil | 22,3 s e 90,2 s² | 44,8 s |
| Limite de saída de comando com segredo | 51 mil | 69 mil | 20,0 s | 25,4 s |
| Como o roteador aprende o acerto por tier | 33 mil | 103 mil | 18,3 s | 42,3 s |
| Como o instalador do Linux confere os binários | 21 mil | 27 mil | 12,5 s | 19,9 s |
| Onde um erro sem tratamento vira aviso no chat | 29 mil | 36 mil | 13,2 s | 16,0 s |
| Integração com o Stripe (não existe no projeto) | 36 mil | 34 mil | 28,4 s | 19,2 s |

² Mesma quantidade de tokens nas duas execuções; a de 90 s foi demora da API.

Na tarefa do Stripe a nota não devia ter ido. Passou um trecho que explica como a IDE pede chaves de API pelo cofre. A resposta continuou certa: "não existe integração com o Stripe".

## Instalação e remoção

**Linux (Ubuntu via WSL, HOME vazia, sem tela):**
- o `install.sh` instala sem sudo, com modelo e ONNX Runtime do Linux no pacote;
- a IDE abre um repositório sem configuração, e o worker do índice começa sozinho;
- banco criado, busca por texto e busca semântica funcionando;
- fechando a IDE, o worker sai sozinho;
- com a IDE aberta de novo, o `--remove` encerra o worker e apaga programa e cache, e o repositório fica intacto.

**Windows:**
- **Desinstalador:** o bloco real do `code.iss`, compilado num instalador de teste, encerrou os workers de dois perfis, poupou um processo de outro programa e apagou só a pasta marcada do índice.
- **IDE do pacote:** aberta do zero num projeto, o worker começou sozinho, as duas buscas funcionaram e o worker saiu quando a IDE fechou.
- **Instalação completa:** não foi feita para não trocar a IDE instalada nesta máquina.

**Perfis:** duas janelas do mesmo perfil dividem um worker. Dois perfis com exclusões diferentes no mesmo projeto não se misturam.

## Primeira rodada (antes desta)

- **Tokenizador próprio:** idêntico à biblioteca de referência em 18 de 18 casos difíceis e em 1.965 de 1.972 trechos reais. As 7 diferenças são palavras de mais de 120 caracteres, cortadas de propósito.
- **Ponta a ponta com o pacote real:** "quanto custa enviar a encomenda?" achou `frete.js` só pelo significado.

## O que ainda não foi testado

1. Instalar e desinstalar pelo instalador do Windows numa máquina ou VM sem a IDE.
2. Projetos grandes e máquinas de 8 GB e 16 GB.
3. O filtro de relevância em outros repositórios e em perguntas diferentes das usadas para calibrá-lo.
4. O turno com o orquestrador completo (prompt, skills, `projeto_buscar` e agentes) e tarefas de edição.
5. A rodada do índice no CI do GitHub.
6. Vetores com 128 tokens por trecho ou com 2 threads.

## Ajuste para a v2.23.0

O caso do Stripe virou teste de regressão. Para consultas que nomeiam uma integração, a nota automática exige que o serviço apareça no trecho ou no caminho do arquivo. Uma coincidência genérica com “chave da API” deixa de ser suficiente. As medições da rodada anterior permanecem registradas acima. O teste do turno completo com agentes, as tarefas de edição e a avaliação do filtro em outros projetos continuam pendentes.
