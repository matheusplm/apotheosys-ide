# Busca interna e contexto por etapa no Apotheosys

## Objetivo

Reduzir o contexto enviado às IAs sem perder referências que ajudam a executar o pedido. A IDE identifica o que o usuário quer, recupera contexto na medida necessária e coordena a execução com Gemini, Claude Code ou Codex. A experiência desejada é instalar a IDE, conectar uma das IAs e abrir o projeto.

Esta especificação serve como briefing de implementação e como roteiro de revisão. Faça as mudanças de fluxo primeiro e entregue o índice como uma segunda etapa, com testes e medições próprios. Preserve as alterações locais já existentes e siga o fluxo de release do repositório quando houver solicitação de publicação.

## Base existente

- `gate.js` e `lib/gate-context.js` já recuperam trechos recentes, permitem ampliar a busca de forma limitada e encaminham pedidos revisados.
- `extension.js` já seleciona skills candidatas por nome e descrição, consulta memórias e coordena as etapas do turno. `orchestrator/prompt.js` define o pacote de contexto das delegações.
- `media/main.js` tem o seletor de modelos. Preserve a orientação de uso por modelo, a escolha do usuário e a trava de modelos. Nenhuma função do índice deve depender de uma família de modelos do seletor.
- Há alterações locais relacionadas à seleção de skills e à integração com o Antigravity. Leia o estado do workspace antes de editar e reaproveite a implementação presente.
- `worktrees.js` e a lógica de versões, artefatos e instalação em `ide/scripts/` são pontos de integração. Consulte [o fluxo de release](RELEASE.md) e [a arquitetura existente](ARQUITETURA.md).

## Etapa 1 — Porta, orquestrador e agentes

### Porta de entrada

- Para dúvidas gerais autossuficientes, responda no próprio cartão ou turno da porta. Exemplos: “quanto é 1+1?” e “agora me explica como funciona um índice no PostgreSQL?”. Use o pedido como contexto inicial e evite carregar o histórico quando ele é dispensável.
- Em continuações como “pesquisa aí”, comece pelas mensagens recentes. Amplie a busca só quando faltar uma referência importante. Preserve incertezas e aponte quais delas podem ser verificadas pelo orquestrador.
- Um pedido avulso, incompleto e sem relação identificável com a conversa pode receber uma pergunta curta. Um pedido completo pode mudar de assunto normalmente. Se existe um objetivo sobre o projeto que dá para investigar, encaminhe a melhor interpretação disponível e explicite as dúvidas em vez de iniciar uma sequência de perguntas.
- Faça uma revisão breve de toda solicitação sobre o projeto, inclusive quando ela já está clara. Preserve a intenção, escopo, restrições, nomes e trechos literais. Acrescente verificações pertinentes. Um texto que já contém tudo pode seguir intacto depois da revisão.
- “Do nosso projeto” é uma indicação de que a resposta depende de evidência local. Exemplo: “O índice da tabela `users` do nosso projeto cobre a busca por e-mail?”. Prepare um pedido para verificar a definição do índice e a consulta real. A troca ou criação de um índice é uma decisão de implementação fora desse exemplo.
- A porta recebe instruções curtas de melhoria de prompt. Skills completas, catálogo de skills e índice amplo de código ficam fora da triagem. Preserve a transparência sobre pedido original, revisão, resposta direta e falha da porta. Garanta que a resposta direta é registrada como tal e encerra aquele caminho sem chamar o orquestrador.

### Orquestrador

- Dê acesso ao projeto inteiro dentro das permissões existentes. Recupere o contexto necessário ao pedido conforme a investigação avança. Inclua decisões, documentação interna e memórias pertinentes.
- Descubra skills candidatas sob demanda, usando nome e descrição como índice. Carregue com `skill_load` somente o conteúdo aplicável.
- Investigue antes de pedir esclarecimento. Em uma pergunta ambígua, a resposta pode registrar as hipóteses ou explicar as duas leituras. Antes de editar, peça confirmação breve quando a escolha restante mudar o código, a abordagem ou a entrega. Formule a pergunta com as opções que a investigação encontrou.

### Agentes delegados

- Envie objetivo, critério de conclusão, caminhos, restrições e apenas as instruções aplicáveis àquela frente. O orquestrador pode extrair e resumir uma regra útil de uma skill.
- Skills completas, histórico e memórias gerais ficam com o orquestrador. Preserve permissões, cancelamento, escopo de escrita, retomada e integração dos resultados da delegação.

## Etapa 2 — Índice interno do projeto

### Interface e fluxo

Implemente um serviço interno de busca com contrato conceitual de `search_index`. Uma consulta deve devolver caminhos, intervalos de linhas e trechos curtos com origem identificável. A IDE usa o resultado para compor o contexto do orquestrador. O componente fica encapsulado, sem porta de rede, ferramenta MCP pública ou tela de consulta direta. Um indicador de estado da indexação pode informar o progresso e as falhas.

O orquestrador deve abrir os arquivos atuais antes de editar ou afirmar que um trecho continua igual. Quando o índice estiver vazio, atrasado, indisponível ou sem resultado útil, a IDE segue com busca textual e ferramentas de arquivo. A indexação fica fora do caminho crítico da abertura e da porta de entrada.

### Armazenamento e atualização

- Comece por arquivos de texto rastreados pelo Git. Preserve as exclusões e permissões do projeto. Exclua artefatos gerados, dependências, binários, arquivos de credenciais e diretórios internos do Git. Links e caminhos resolvidos devem continuar dentro do escopo autorizado.
- Use SQLite embutido para guardar caminhos, metadados, trechos, estado de indexação e vetores. Combine busca textual e semântica. Símbolos, rotas e nomes exatos precisam continuar fáceis de encontrar. Use busca vetorial exata no primeiro protótipo se o desempenho medido for suficiente.
- Um registro precisa identificar projeto, worktree, caminho relativo, linhas, hash e versão do modelo ou formato do índice. Evite misturar resultados da árvore principal e de um worktree. Trate edits, renomes, exclusões, troca de branch e reinício. Faça reconciliação quando o watcher perder eventos.
- Gere embeddings apenas para trechos novos ou alterados. Atualize cada arquivo de forma consistente para que uma interrupção preserve as entradas válidas. O índice é reconstruível e as mudanças de esquema devem permitir reindexação segura.
- Para situar o orquestrador, aproveite documentos rastreados e memórias já existentes. A IDE pode construir um panorama interno progressivo a partir das fontes, com referências e validade vinculada ao código. Separe observações e resumos gerados de decisões confirmadas pelo usuário. Guarde o panorama fora dos arquivos do projeto por padrão.

### Modelo local e instalação

- Candidato inicial: `multilingual-e5-small`, quantizado e executado em CPU. Serve só para embeddings. A IDE continua usando Gemini, Claude Code ou Codex para interpretar, responder e executar.
- Empacote pesos, tokenizer e runtime nas distribuições da IDE para Windows e Linux. Verifique licença, integridade, arquitetura e compatibilidade antes de fixar a distribuição. A instalação padrão não deve exigir conta extra, chave de API, download manual, Docker ou Postgres.
- O pgvector foi considerado. Ele exigiria empacotar e operar um servidor PostgreSQL. SQLite embutido atende melhor ao objetivo atual de busca interna e plug and play. A decisão pode ser revista se medições mostrarem uma necessidade concreta.
- Inicie o worker com a IDE, carregue o modelo sob demanda e descarregue-o após ociosidade. Compartilhe o worker entre janelas do mesmo perfil quando possível. Ao fechar a última janela, salve o progresso e encerre o worker. Reabra o índice e reconcilie as mudanças no próximo uso. Teste fechamento abrupto e reinício.
- Guarde somente dados recriáveis do índice numa pasta de dados própria do Apotheosys. O desinstalador Windows e o script de remoção do Linux portátil devem encerrar o worker e remover modelo, índice e cache gerados pelo recurso. Valide os caminhos de remoção para preservar repositórios, worktrees, conversas e configurações do usuário.
- Encapsulamento é ausência de interface pública e isolamento no perfil local. O dono da máquina pode inspecionar arquivos locais. Modele isso como uma característica da arquitetura.

### Orçamento e medições

- Comece com um worker, uma thread de inferência e lotes pequenos. Priorize uso interativo da IDE e permita cancelar a indexação. Evite processos ativos depois do fechamento.
- A variante quantizada de referência tem cerca de 118 MB de pesos. Tokenizer, runtime e demais arquivos acrescentam espaço. Os vetores têm 384 dimensões. Em `float32`, 50 mil trechos usam cerca de 77 MB só em vetores, além de metadados, texto e índices. Esses números são referências de disco e precisam ser conferidos no pacote final.
- Use máquinas de 8 GB e 16 GB como alvos iniciais de teste, e CPU como configuração de referência. Declare requisitos mínimos somente depois de medir. Registre o tamanho dos instaladores e do índice, pico de RAM, CPU durante indexação, tempo até a primeira busca, latência de busca com índice pronto e tempo para atualizar após um pequeno diff.
- Compare recuperação útil com a busca textual em um conjunto curto de perguntas reais, incluindo português, símbolos exatos e referências em projetos com mais de um worktree. Meça também quanto contexto foi enviado por turno.

## Aceite e entrega para revisão

1. Uma dúvida geral completa é respondida na porta. Uma pergunta sobre o projeto é revisada e encaminhada. Uma continuação recupera a referência recente. Uma frase avulsa sem alvo identificável tem um esclarecimento curto.
2. Um pedido investigável com ambiguidade segue para o orquestrador. Uma edição cuja escolha altera a entrega só começa após confirmação quando a investigação não resolveu a dúvida. Os agentes recebem pacotes de escopo enxuto.
3. Com o índice pronto, uma consulta interna encontra trechos pertinentes e mantém separados projetos e worktrees. Edição, renome, exclusão, troca de branch e reinício atualizam os resultados. Falhas do índice mantêm a IDE utilizável.
4. Instalação limpa em Windows e Linux inicia o recurso sem configuração adicional. Testes verificam encerramento, reconstrução do índice e remoção segura. A suite da IDE continua passando.
5. Na devolução para o Codex, inclua arquivos alterados, decisões tomadas, comandos de teste e resultados, medições disponíveis e pendências. Destaque limitações observadas e cenários ainda sem teste. Priorize revisão da seleção de contexto, da invalidação do índice, do ciclo de vida do worker e da segurança da remoção.

## Referências

- [Modelo multilingual-e5-small e arquivos ONNX](https://huggingface.co/intfloat/multilingual-e5-small/tree/main/onnx)
- [Arquivo ONNX quantizado de referência](https://huggingface.co/Xenova/multilingual-e5-small/blob/main/onnx/model_quantized.onnx)
- [Dimensão dos embeddings](https://huggingface.co/intfloat/multilingual-e5-small/blob/main/1_Pooling/config.json)
- [SQLite sem servidor separado](https://www.sqlite.org/serverless.html)
- [Instalação do pgvector](https://github.com/pgvector/pgvector#installation)
