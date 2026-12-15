# Entrega: contexto por etapa e índice interno

Implementação da [especificação](ESPECIFICACAO_RAG_LOCAL.md), em 14/12/2026, sobre a v2.22.4 com as alterações locais que já existiam (Hydrogen na porta, `gateConfig`, candidatas de skill com descrição, orientação do seletor do GPT). Nada foi commitado nem publicado. A versão do `package.json` e o CHANGELOG continuam como estavam.

A segunda rodada, no mesmo dia, executou as quatro prioridades da revisão anterior. Os resultados estão em [Segunda rodada](#segunda-rodada-prioridades-da-revisão).

## Etapa 1: porta, orquestrador e agentes

| Arquivo | O que mudou |
|---|---|
| [gate.js](../gate.js) | Rota `responder` volta. O prompt da porta separa dúvida geral, pedido avulso, revisão breve de pedido do projeto ("do nosso projeto" pede evidência local) e encaminhamento intacto. Uma trava em código (`dependsOnProject`, anexos, continuação, pesquisa, esclarecimento pendente) transforma uma resposta direta indevida em investigação do orquestrador. Pergunta geral começa só com a última troca. |
| [lib/gate-context.js](../lib/gate-context.js) | `initialHistory(recent, count)`: 2 mensagens para pergunta nova, 4 para continuação. |
| [extension.js](../extension.js) | `tryGate` trata `responder`: estado `answered`, resposta registrada com `gateAnswer: true`, turno encerrado sem orquestrador, troca repassada pelo `gatePending`. |
| [orchestrator/prompt.js](../orchestrator/prompt.js) | Triagem investiga antes de perguntar e pede confirmação antes de editar só quando a escolha muda a entrega, já com as opções encontradas. A seção de skills deixa de listar o catálogo e aponta para `skill_search` e `skill_load`. O pacote de delegação leva só as instruções aplicáveis à frente. Seção nova do índice interno. |
| [knowledge.js](../knowledge.js), [mcp/apotheosys-server.mjs](../mcp/apotheosys-server.mjs) | `searchSkills` (BM25 sobre nome e descrição, prefixo de 5 letras para flexões) e as ferramentas `skill_search` e `projeto_buscar` no servidor interno do orquestrador. |

## Etapa 2: índice interno

Código em [lib/project-index/](../lib/project-index/):

| Módulo | Papel |
|---|---|
| `paths.js` | Pasta de dados, pasta por perfil (`profiles/<id>`), canal local e marca `.apotheosys-index`. Socket Unix com caminho longo demais vai para `XDG_RUNTIME_DIR`. |
| `files.js` | `git ls-files --cached`, exclusões (dependências, gerados, binários, credenciais, `.git`, `files.exclude`, `search.exclude`, `apotheosys.index.exclude`), links resolvidos dentro do worktree, limite de 768 KB, detecção de binário e minificado. |
| `chunker.js` | Trechos de 12 a 60 linhas (até 2.400 caracteres) cortados em linha vazia, declaração ou título; símbolos, rotas, objetos SQL e títulos; segredos óbvios mascarados sem mudar o número de linhas. |
| `store.js` | SQLite embutido (`node:sqlite`) com um arquivo por worktree: `files`, `chunks`, `symbols`, `vectors` (por hash do trecho e modelo) e FTS5. Troca de trechos de um arquivo numa transação. Esquema antigo ou banco corrompido é apagado e reconstruído. Busca vetorial exata em memória. Fila de vetores ordenada por prioridade. |
| `tokenizer.js` | Unigram (SentencePiece) do XLM-R lido do `tokenizer.json`. |
| `embedder.js` | e5-small quantizado no ONNX Runtime de CPU, 1 thread, 256 tokens, pooling médio e L2; carrega sob demanda e descarrega após 5 min ocioso. |
| `indexer.js` | Reconciliação por tamanho e data (hash só quando mudou), vetores em lotes de 8 na ordem de prioridade, busca combinada (símbolo, caminho, FTS e semântica por RRF), recorte de até 8 linhas com as linhas exatas, termos do pedido presentes em cada trecho. |
| `worker.js` | Um processo por perfil da IDE, compartilhado pelas janelas desse perfil, por pipe nomeado (Windows) ou socket Unix 0600 (Linux), com token em `worker.json`. Prioridade abaixo do normal, fila única, ritmo menor com a IDE em uso, reconciliação periódica de 5 min, limpeza de bancos de worktrees removidos e de perfis cuja pasta da IDE sumiu. Sai 20 s depois do último cliente. |
| `client.js` | Conecta ou inicia o worker desanexado com o executável da IDE (`ELECTRON_RUN_AS_NODE`), reconhece worker morto e protocolo antigo. |
| `manager.js` | Lado da IDE: abre os worktrees 4 s depois da ativação, watcher (inclui `.git/HEAD`), arquivos abertos e atividade para o worker, item na barra de status, comandos de estado e reconstrução, nota do turno com prazo de 1,2 s, orçamento de 2.400 caracteres e filtro de relevância. |

Integração no turno: [extension.js](../extension.js) busca no índice com o texto do pedido, anexa a nota depois das memórias e registra no `turnAudit` (visível em "Contexto e auditoria", inclusive quando os trechos foram descartados por pouca relação). Falha, atraso ou índice vazio só tiram a nota. A configuração `apotheosys.index.autoContext` desliga a nota automática e mantém `projeto_buscar` para o orquestrador.

Distribuição: [scripts/index-runtime.mjs](../scripts/index-runtime.mjs) baixa no build o modelo fixado (`Xenova/multilingual-e5-small@761b726d`, SHA-256 por arquivo) e o `onnxruntime-node` 1.31.1 sem scripts, copia só o binário da plataforma alvo (sem DirectML no Windows), grava licenças e `manifest.json`. [installer.mjs](../ide/scripts/installer.mjs) e [installer-linux.mjs](../ide/scripts/installer-linux.mjs) preparam e verificam o runtime antes de empacotar. [apply-apotheosys.mjs](../ide/scripts/apply-apotheosys.mjs) leva `index-runtime/node_modules` para a extensão embutida e acrescenta ao desinstalador Inno o encerramento dos workers e a remoção da pasta marcada. [install.sh](../install.sh) ganhou `--remove`.

Dados: `%LOCALAPPDATA%\Apotheosys\project-index` (Windows) e `${XDG_CACHE_HOME:-~/.cache}/apotheosys/project-index` (Linux), com o arquivo-marca `.apotheosys-index`, e uma subpasta por perfil em `profiles/<id>`. A remoção só apaga a pasta se a marca existir e depois tira a pasta-mãe `Apotheosys` se ela ficou vazia.

## Decisões

- **SQLite embutido do Node** (`node:sqlite`, com FTS5) em vez de módulo nativo: o Electron 43 da IDE traz Node 24.22. Nenhuma dependência nativa nova além do ONNX Runtime.
- **Tokenizador próprio** em vez de `@huggingface/transformers`: evita centenas de MB de dependências. Conferido contra a biblioteca `tokenizers` 0.23.3 do Python: 18 de 18 casos difíceis e 1.965 de 1.972 trechos reais idênticos. As 7 diferenças vêm de palavras com mais de 120 caracteres, cortadas de propósito.
- **Só arquivos rastreados**: um arquivo novo entra depois do `git add`. Pasta sem Git não é indexada, e a barra de status fica oculta nela.
- **Vetores por hash do trecho**: renome e trecho igual reaproveitam o vetor.
- **Worker e bancos por perfil da IDE.** O id do perfil junta a pasta de dados da IDE (`user-data-dir`, vinda do `globalStorageUri`) e um id aleatório guardado no `globalState`, que é separado por perfil do VS Code. No Code-OSS, o `globalStorageUri` das extensões aponta para o perfil padrão do `user-data-dir`, então só ele não distinguiria perfis. Perfis diferentes não dividem vetores: o mesmo worktree aberto em dois perfis gera vetores duas vezes.
- **`projeto_buscar`** fica no servidor MCP interno que a IDE entrega ao orquestrador (stdio, sem porta). Ele só conecta num worker já iniciado e nunca inicia outro. Revisar se isso atende à exigência de "sem ferramenta MCP pública".
- **A primeira busca não espera o modelo**: sai só com texto e dispara o carregamento. A semântica só entra quando 90% dos trechos já têm vetor (medição abaixo).
- **A nota do turno leva só trechos com relação clara com o pedido.** A semelhança do e5 sozinha não serve de corte (medição abaixo).
- **Panorama interno progressivo** ficou fora desta entrega.

## Testes

| Comando | Resultado |
|---|---|
| `node test/run.js` (Node 20.19.5) | 556 de 556 passaram |
| `node --test test/project-index.test.js` | 13 de 13 passaram, incluindo os cenários com SQLite pelo Electron da IDE |
| `ELECTRON_RUN_AS_NODE=1 ide/VSCode-win32-x64/Apotheosys.exe --test test/fixtures/project-index-sqlite.js` | 14 passaram; 1 pulado (o Windows sem privilégio não cria link simbólico) |
| `node --test test/install-sh.test.js` | 3 de 3 passaram |
| `node ide/scripts/teste-desinstalador-indice.mjs` | 8 de 8 verificações (desinstalador Inno, Windows) |
| `node ide/scripts/teste-indice-windows.mjs` | 7 de 7 verificações (IDE do pacote do Windows) |
| `bash ide/scripts/teste-instalacao-linux-indice.sh <tarball>` (Ubuntu via WSL, sem tela) | 17 de 17 verificações (instalação limpa no Linux) |
| `node scripts/gate-real-bench.mjs` | 24 de 24 casos (porta com Haiku, Hydrogen e Luna) |

Os cenários com SQLite cobrem:
- só arquivos rastreados e permitidos; símbolo, rota, índice SQL e português;
- edição, renome, exclusão, troca de branch e reinício; worktree separado;
- vetores só para trechos novos; formato antigo e banco corrompido;
- dois clientes simultâneos com um só worker; token errado recusado; `SIGKILL` no worker e retomada; saída sem clientes;
- duas janelas do mesmo perfil com um worker, e dois perfis com exclusões diferentes no mesmo worktree;
- limpeza de perfil órfão, que preserva pastas sem a marca;
- ordem de prioridade dos vetores, mudança de prioridade no meio da geração e pausa maior com a IDE em uso;
- semântica só com quase todos os trechos vetorizados.

[test/install-sh.test.js](../test/install-sh.test.js) roda o `--remove` com bash e confere que `data/`, repositórios e pastas sem a marca ficam.

## Segunda rodada: prioridades da revisão

### 1. Índice isolado por perfil

- Cada perfil da IDE tem a própria pasta (`profiles/<id>`), o próprio worker, canal, token e bancos ([paths.js](../lib/project-index/paths.js), [extension.js](../extension.js)). O protocolo do worker passou para 2: um worker antigo é encerrado e substituído quando a IDE atualiza.
- O `APO_INDEX_DATA` do `projeto_buscar` aponta para a pasta do perfil da janela.
- O worker apaga perfis cuja pasta da IDE não existe mais. Ele só apaga se a pasta tiver a marca e nenhum worker vivo.
- O desinstalador do Windows e o `install.sh --remove` encerram o worker de cada perfil e o worker antigo na raiz, quando existir.
- Teste: duas janelas do perfil A dividem um worker. O perfil A ignora `docs/**` e não acha o guia; o perfil B, no mesmo worktree, acha. A segunda janela de A abrindo com a mesma exclusão não muda o B.

### 2. Custo da geração de vetores

O que mudou:
- **Ordem:** primeiro os arquivos abertos no editor e os achados nas buscas do turno, depois os demais pelo mais alterado recentemente. Histórico e dados vão por último: CHANGELOG, `HISTORY.md`, fixtures, snapshots, CSV, SVG e lock. A fila é relida quando a prioridade muda no meio da geração.
- **Lotes:** dentro de cada janela de 16 trechos, os de tamanho parecido vão no mesmo lote, sem passar na frente da prioridade.
- **Ritmo:** com a IDE em uso (digitação, troca de editor ou início de turno nos últimos 20 s), a pausa entre lotes sobe de 15 ms para 2,5 s.
- **Retomada:** lotes já gravados ficam no banco, e uma interrupção retoma de onde parou.
- **Semântica parcial:** a busca semântica só entra com 90% dos trechos vetorizados. Antes disso a busca é só textual.

Medido neste repositório, do zero (215 arquivos, 3.138 trechos; resultados em [test/bench/resultados/](../test/bench/resultados/)):

| Medida | Valor |
|---|---|
| Busca textual pronta | 1,0 s |
| Arquivos abertos (`gate.js`, `lib/ledger.js`) com vetor | 11,7 a 12,6 s, contra 13,5 min do total |
| Vetores com a IDE ociosa | 3,94 trechos/s, 0,99 núcleo |
| Vetores com a IDE em uso | 1,76 trechos/s, 0,45 núcleo |
| Pico de RAM do worker | 416 a 420 MB |
| Atualização depois de um diff de uma linha | 332 a 340 ms, com o vetor novo |
| Busca com índice pronto | mediana de 26 ms, máximo de 61 ms |

Recuperação ao longo da geração (MRR nas 16 perguntas):

| Vetores prontos | 0% | 10% | 25% | 50% | 75% | 90% | 100% |
|---|---:|---:|---:|---:|---:|---:|---:|
| Semântica com qualquer cobertura (antes) | 0,646 | 0,536 | 0,536 | 0,455 | 0,583 | n/m | 0,729 |
| Semântica só a partir de 90% (agora) | 0,646 | 0,646 | 0,646 | 0,646 | 0,646 | 0,719 | 0,729 |

Com a cobertura parcial, os trechos que já tinham vetor ganhavam uma lista a mais na fusão e empurravam os outros para baixo. A busca só com texto já supera a busca textual de referência (MRR 0,400) desde o primeiro segundo.

### 3. Resultado no turno inteiro

**Filtro de relevância da nota.** A semelhança do e5 não separa pedidos relevantes de pedidos sem nada no projeto. O trecho mais parecido fica entre 0,859 e 0,915 nos relevantes e entre 0,840 e 0,884 nos sem relação. A distância à média (z) e ao percentil 99 também se sobrepõem. O filtro de [manager.js](../lib/project-index/manager.js) (`relevantHit`) deixa passar um trecho quando:
- veio por símbolo ou caminho citado; ou
- contém pelo menos 75% dos termos do pedido (no mínimo 3); ou
- contém pelo menos metade dos termos (no mínimo 2) e também foi achado pela busca semântica. Sem vetores, a cobertura de termos decide sozinha.

| Pedidos de [test/bench](../test/bench/) | Sem filtro | Com o filtro |
|---|---:|---:|
| Arquivo esperado na nota (16 perguntas do projeto) | 14 | 14 |
| Pedidos sem relação que ficam sem nota (10) | 0 | 10 |
| Pedidos sem relação que ficam sem nota, só com texto (10) | 1 | 9 |
| Contexto médio da nota | 2.174 caracteres | 1.870 caracteres |

As 2 perguntas que ficam sem o arquivo esperado já não o encontram na busca. O filtro foi calibrado com as mesmas perguntas em que foi medido.

**A/B no turno.** [scripts/index-turn-bench.mjs](../scripts/index-turn-bench.mjs) rodou 8 tarefas de leitura ([turno-tarefas.json](../test/bench/turno-tarefas.json)), 7 sobre o projeto e 1 sem relação (Stripe). Cada tarefa rodou 2 vezes com a nota e 2 sem, com `claude-sonnet-5-5` headless, só Read, Grep e Glob, alternando a ordem dos lados:

| | Com a nota | Sem a nota | Diferença |
|---|---:|---:|---:|
| Acerto (arquivo citado e pontos esperados) | 1,00 | 1,00 | igual |
| Tokens de entrada (com cache) | 586.591 | 1.086.870 | −46% |
| Tokens de entrada novos | 129.266 | 195.054 | −34% |
| Tokens de saída | 24.832 | 37.906 | −34% |
| Leituras de arquivo | 22 | 33 | −33% |
| Buscas (Grep e Glob) | 26 | 63 | −59% |
| Turnos do modelo | 73 | 130 | −44% |
| Tempo até a resposta (mediana) | 19,8 s | 28,8 s | −31% |
| Custo informado pelo CLI | US$ 0,99 | US$ 1,57 | −37% |

A tarefa do Stripe recebeu uma nota de 695 caracteres. O trecho que passou explica como a IDE pede chaves de API pelo cofre: tem 5 dos 9 termos e também veio pela semântica. A resposta continuou certa ("não existe integração com o Stripe") e gastou um pouco mais nesse lado.

### 4. Instalação e provedores reais

**Porta com os modelos reais.** [scripts/gate-real-bench.mjs](../scripts/gate-real-bench.mjs) roda o mesmo `runGate` da IDE com o `quickAI` real. Os 8 casos do aceite são:
- "quanto é 1+1?";
- PostgreSQL depois de outro assunto;
- "do nosso projeto";
- "pesquisa aí" depois da conversa sobre o preview;
- frase avulsa;
- correção pequena;
- pedido ambíguo;
- nova dúvida com esclarecimento pendente.

| Modelo | Casos certos | Mediana |
|---|---:|---:|
| Haiku | 8 de 8 | 4,2 s |
| Gemini 4 Hydrogen | 8 de 8 | 6,4 s |
| GPT-6 Luna | 8 de 8 | 5,1 s |

As respostas e o texto encaminhado estão em [porta-modelos-reais.json](../test/bench/resultados/porta-modelos-reais.json). Duas observações:
- No "pesquisa aí", os três nomearam o app Entregas Rápidas e pediram para localizar o simulador e confirmar script e porta.
- Na frase avulsa "e o botão?", o Hydrogen e o Luna perguntaram. O Haiku também perguntou, mas a trava `investigationReason` encaminhou para o orquestrador procurar no projeto antes.

**Instaladores.**
- **Windows:** o `installer.mjs` gerou o instalador com 315,5 MB, contra 242 MB da 2.22.4. O log do Inno lista os 242 arquivos do `index-runtime`.
- **Linux:** o `installer-linux.mjs --skip-build` gerou o tarball com 413,8 MB, contra 332,7 MB. O runtime ocupa 175,6 MB descomprimido.
- **Artefatos:** os dois foram tirados de `ide/dist` e os artefatos da release voltaram para o lugar.

**Linux, instalação limpa.** [teste-instalacao-linux-indice.sh](../ide/scripts/teste-instalacao-linux-indice.sh) rodou no Ubuntu via WSL, com HOME vazia e xvfb:
- o `install.sh` instala sem sudo, com modelo e ONNX Runtime do Linux no pacote;
- a IDE abre o repositório sem configuração e o worker do perfil começa sozinho;
- banco criado, busca por texto e semântica funcionando com o modelo empacotado;
- a IDE fecha e o worker sai sozinho, apagando o `worker.json`;
- reaberta a IDE, o `--remove` encerra o worker e apaga o cache, `~/.cache/apotheosys` e o programa, com o repositório intacto.

**Windows.** A IDE instalada nesta máquina é a release em uso, e instalar por cima dela trocaria a instalação real. A validação foi feita em duas partes:
- [teste-desinstalador-indice.mjs](../ide/scripts/teste-desinstalador-indice.mjs) compila com o ISCC do build um instalador mínimo, com AppId próprio, que leva o bloco Pascal exatamente como está no `code.iss`. O bloco compila; o desinstalador encerra os workers de dois perfis, poupa um processo de outro programa cujo PID estava num `worker.json`, apaga a pasta marcada e mantém uma pasta vizinha sem a marca.
- [teste-indice-windows.mjs](../ide/scripts/teste-indice-windows.mjs) abre a IDE do pacote, com o mesmo conteúdo do instalador, com perfil e extensões novos. O worker do perfil começa sozinho com o executável da IDE; a busca por texto e a semântica funcionam; ao fechar a IDE, o worker sai e apaga o `worker.json`.

## Pendências e limitações

1. **Instalação completa via Inno num Windows limpo.** O instalador foi gerado e as duas partes foram testadas separadamente. Falta instalar e desinstalar numa máquina ou VM sem a IDE.
2. **Geração de vetores lenta.** São 3,9 trechos/s com um núcleo. Um projeto de 50 mil trechos levaria cerca de 3,6 h com a IDE ociosa e o dobro com ela em uso. A busca textual e os arquivos abertos ficam prontos em segundos. Os vetores com 128 tokens por trecho ou com 2 threads e a IDE ociosa não foram medidos.
3. **Filtro de relevância calibrado nas próprias perguntas do benchmark.** Falta um conjunto separado e outros repositórios. Ele ainda não reconhece quando o nome principal do pedido (Stripe) não aparece em lugar nenhum do projeto, que seria um sinal forte para omitir a nota.
4. **A/B fora do orquestrador.** Rodou com o Claude headless e três ferramentas de leitura, sem o prompt do orquestrador, skills, `projeto_buscar` nem agentes. Foram 8 tarefas de leitura com 2 repetições; tarefas de edição não foram medidas.
5. **Perfis não dividem vetores.** O mesmo worktree aberto em dois perfis gera vetores duas vezes.
6. **Instalação para todos os usuários.** O desinstalador limpa o `LOCALAPPDATA` de quem desinstala.
7. **Máquinas de 8 GB e 16 GB** não foram medidas.
8. **CI.** A [matriz de testes](../.github/workflows/testes.yml) prevê a rodada do índice com SQLite no Node 24; ela ainda não rodou no GitHub.
9. **Link simbólico para fora do worktree no Windows.** O teste é pulado sem privilégio. Ele passou no Ubuntu via WSL, e a pasta redirecionada por junction passou no Windows.
10. **Panorama interno** com validade vinculada ao código e separação entre resumo gerado e decisão confirmada: não implementado.

## Prioridades de revisão

1. **Seleção de contexto:**
   - [manager.js](../lib/project-index/manager.js): `relevantHit`, `worthSearching`, prazo e orçamento;
   - a cobertura mínima da semântica em [indexer.js](../lib/project-index/indexer.js);
   - o ponto de inserção no turno em [extension.js](../extension.js);
   - a trava `dependsOnProject` e o `canAnswer` em [gate.js](../gate.js).
2. **Invalidação e fila de vetores:**
   - `reconcile`, `prioritize` e `embedPending` em [indexer.js](../lib/project-index/indexer.js);
   - `pendingVectors`, `replaceFile` e `removeFile` em [store.js](../lib/project-index/store.js).
3. **Ciclo de vida do worker** em [worker.js](../lib/project-index/worker.js) e [client.js](../lib/project-index/client.js):
   - perfis e limpeza de perfil órfão (`sweepProfiles`);
   - corrida de dois inícios, `alive` e saída sem clientes;
   - `shutdown` esperando a tarefa e reconstrução durante uma tarefa.
4. **Remoção segura:**
   - `ApotheosysKillIndexWorker` e `ApotheosysRemoveProjectIndex` em [apply-apotheosys.mjs](../ide/scripts/apply-apotheosys.mjs): taskkill filtrado por PID e nome, `DelTree` só com a marca, `RemoveDir` só de pasta vazia;
   - `remove` em [install.sh](../install.sh).

## Como reproduzir as medições

```bash
# índice: recuperação, ritmo, prioridade e filtro (runtime da IDE, ~14 min com vetores)
ELECTRON_RUN_AS_NODE=1 ide/VSCode-win32-x64/Apotheosys.exe scripts/index-bench.mjs \
  --questions test/bench/indice-perguntas.json --unrelated test/bench/indice-sem-relacao.json \
  --hot gate.js,lib/ledger.js --throttle-seconds 30 --checkpoints 0.1,0.25,0.5,0.75,0.9

# turno com e sem a nota (gasta cota; --data reaproveita um índice com vetores)
ELECTRON_RUN_AS_NODE=1 ide/VSCode-win32-x64/Apotheosys.exe scripts/index-turn-bench.mjs \
  --tasks test/bench/turno-tarefas.json --model claude-sonnet-5-5 --repeat 2

# porta com os modelos reais (gasta cota)
node scripts/gate-real-bench.mjs

# instalação e remoção
node ide/scripts/teste-desinstalador-indice.mjs
node ide/scripts/teste-indice-windows.mjs
bash ide/scripts/teste-instalacao-linux-indice.sh ApotheosysIDE-linux-x64.tar.gz   # Linux ou WSL
```

No Windows, o Claude CLI precisa de `CLAUDE_CODE_GIT_BASH_PATH` apontando para o `bash.exe` do Git quando o Git não está no PATH do processo. O apelido `sonnet` do CLI instalado resolveu para um modelo que a API recusou, por isso o id explícito.
