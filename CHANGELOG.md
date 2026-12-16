# Changelog

## 2.24.0

- O seletor de modelos mostra notas de 0 a 100 por esforço, permite filtrar por provedor e esforço e ordenar por tipo, maior nota ou nome.
- As notas trazem a fonte da avaliação. A ordenação compara modelos dentro do mesmo benchmark e segue os esforços permitidos pela Trava de IAs.
- O seletor consulta os modelos e esforços oferecidos pelo Claude Code sem enviar um prompt. A escolha da porta de entrada ganhou um menu compacto com as notas por esforço.

## 2.23.4

- As pontes compartilham um orçamento de 4 milhões de tokens processados por turno, contando o cache. Quando o gasto observado atinge o limite, as frentes em execução param e novas frentes aguardam um novo pedido. O orquestrador recebe o motivo e pode concluir com o que já foi entregue.
- O orçamento acompanha o Claude durante a execução e usa a leitura disponível das outras pontes. Ele acompanha o mesmo turno nas retomadas e verificações automáticas. Pode ser ajustado em `apotheosys.agents.budget.turnTokens`.
- O relatório de gastos divide o consumo do orquestrador por provedor quando uma IA assume o turno de outra.

## 2.23.3

- Agentes delegados pelas pontes do Claude e do GPT passam a ter limites padrão de 60 chamadas de ferramenta e 120 mil tokens de contexto. A ponte do Claude aplica a proteção durante a execução, preserva os arquivos salvos e devolve o último relato disponível ao atingir o limite.
- A síntese mantém os relatórios pendentes até receber uma resposta final. Quando outro provedor retoma o turno, o histórico conserva o gasto já registrado e detalha quanto cada provedor processou.
- O histórico registra mudanças no tamanho do contexto ao longo do turno. O índice local deixa de agendar trabalho pendente depois de ser desligado.
- O Git Graph reaproveita os dados do repositório ao filtrar branches e usa a referência exata no checkout. A barra do chat e os controles do grafo se ajustam a janelas estreitas.

## 2.23.2

- O botão Instalar do Codex no Linux e no WSL usa o instalador nativo da OpenAI. A IDE encontra o binário Linux na pasta do usuário assim que a instalação termina.
- No WSL, a detecção deixa de selecionar atalhos do Windows trazidos pelo PATH. A conta distingue um CLI com falha de inicialização de um CLI aguardando login.

## 2.23.1

- Consultar a descrição de uma ferramenta no Antigravity aparece como leitura, sem gerar um cartão de agente concluído.
- O fluxo mostra quando o orquestrador está procurando no projeto, preparando a resposta ou juntando resultados de agentes.
- A porta prioriza o projeto mencionado na conversa. A resposta distingue o que foi localizado, conferido em arquivo e executado.

## 2.23.0

- A porta de entrada responde dúvidas gerais e usa trechos recentes da conversa para preparar pedidos que dependem do projeto.
- A IDE cria um índice local por perfil para encontrar arquivos, símbolos e trechos úteis. A busca textual funciona enquanto a semântica é preparada em segundo plano.
- O orquestrador recebe trechos relevantes e carrega skills sob demanda. Os agentes recebem as instruções aplicáveis à tarefa delegada.
- Os instaladores incluem o modelo local e removem o cache do índice na desinstalação.

## 2.22.4

- Quando uma frente delegada falha, o orquestrador faz uma rodada de recuperação no mesmo pedido. Ele recebe o objetivo, o worktree, os arquivos e a causa da falha para retomar apenas a parte pendente.
- Caminhos de trabalho como `~/Documentos/...` e caminhos relativos ao projeto são resolvidos antes de iniciar o agente, respeitando as pastas permitidas.
- O cartão da porta de entrada mostra o motivo da falha na revisão e indica quando a IDE usou o histórico local para preparar o pedido.
- O cartão do agente mostra a causa da falha e distingue uma chamada que falhou antes de iniciar de uma execução com menos de um segundo. O diagnóstico do chat guarda essa informação.

## 2.22.3

- Investigações amplas podem crescer em uma árvore de agentes. O chat mostra o escopo de cada frente, seus filhos e a entrega consolidada.
- Leituras e edições delegadas a Claude, GPT ou Gemini são acompanhadas desde o início. Se uma frente falhar, os relatórios que já chegaram continuam disponíveis para a resposta final.
- Edições com escopos de escrita sobrepostos aguardam a liberação dos arquivos. O orquestrador agrupa mudanças de assinatura com os pontos que chamam a função e orienta a conferência antes de concluir.
- A porta de entrada usa as mensagens recentes para entender pedidos como “continua” e “pesquisa aí”. Ela consulta mais contexto quando precisa e mostra o pedido preparado no cartão da revisão.
- O chat avisa quando a IA está sem responder e encerra turnos que perderam o sinal, mesmo sem subagentes. Os arquivos salvos ficam disponíveis para retomar o trabalho.
- A IDE e os agentes Claude respeitam o limite de cota configurado quando recebem a leitura do provedor. O padrão é 95%. Se o Antigravity recusar o modo automático, a IDE tenta o modo padrão e informa a troca no chat.
- Abra os arquivos de um turno em uma visão compacta por pastas. Ordene por tipo ou tamanho e veja a prévia de código, imagens e sprites em tamanho maior.

## 2.22.2

- Quando a porta de entrada reescreve um pedido, o botão **Ver o que mudou** abre o original e a revisão lado a lado. O texto das novas revisões fica no histórico e pode ser consultado ao reabrir o chat.

## 2.22.1

- A conversa aberta em outra aba recebe o estado de instalação das IAs e registra corretamente a conclusão dos subagentes Gemini. Um relatório entregue deixa de gerar aviso de falta de sinal.
- Pedidos de log da falha recente retornam o registro da conversa sem chamar uma IA. Pedidos de explicação ou correção levam esse registro à porta de entrada e ao orquestrador.

## 2.22.0

- A porta de entrada revisa os pedidos antes do orquestrador. Ela encaminha pedidos claros, melhora a redação quando isso ajuda e pergunta quando falta uma informação essencial. Combine com o Haiku para usar um modelo econômico.
- Cada chat cuida só dos próprios agentes. Um agente em segundo plano de outro chat não segura mais a espera, não é encerrado por engano e não aparece no estado deste chat.
- Se você abrir outra conversa pelo histórico durante uma resposta, o que ainda chegar dessa resposta fica na conversa original. A conversa aberta não recebe trechos de outra.
- Com a troca automática desligada, o modo unificado respeita a escolha. Quando a IA atinge o limite, o turno para com o motivo, os arquivos alterados ficam no lugar e o pedido não passa para outra IA.
- O relatório de gastos soma os agentes junto com o orquestrador, como o histórico da conversa, e mostra o gasto de cada IA de agentes em linha própria. Pedidos em que só os agentes gastaram também entram no relatório.

## 2.21.7

- O chat encerra chamadas de agentes abandonadas durante a preparação. Se o orquestrador também perder o sinal, a IDE interrompe a espera e informa o que aconteceu.
- A espera pelos agentes tem teto de 30 minutos e a síntese tem teto de 5 minutos. Se o provedor não responder a Parar, a IDE fecha a conexão após 15 segundos. Os arquivos salvos e as respostas recebidas ficam no lugar.
- O fluxo troca o aviso de espera pelo estado final e descarta sinais atrasados dos agentes já encerrados.

## 2.21.6

- Quando um agente fica sem cota, a troca automática retoma o mesmo pedido com uma IA permitida que ainda tenha cota. A reserva recebe o contexto, os anexos e as alterações já feitas.
- Avisos atrasados de falta de cota também encerram a espera. A IDE atualiza o estado dos agentes, inclusive os que rodam em segundo plano, e encerra o processo se ele ficar preso.
- Uma chamada que não chegou a iniciar deixa de contar como agente em execução. Se um agente perder o sinal ou exceder o prazo, o chat informa a interrupção e libera a espera, preservando o que já foi salvo.
- Antes de usar o terminal, o orquestrador e os agentes recebem uma sondagem das ferramentas instaladas. Ela detecta executáveis, ambientes Python do projeto e pacotes como o `pandas` dentro do `venv`, usando metadados do sistema de arquivos.

## 2.21.5

- O modo unificado faz no máximo uma troca automática por turno. Se a reserva também falhar, o chat mostra a causa da interrupção em uma única mensagem. Quando a reserva continua o trabalho, o motivo da troca fica na dica do selo da IA.
- Se o provedor interromper o turno após uma recusa de permissão, a IDE encerra o pedido. Quando uma falha técnica ocorre no Antigravity, a reserva é escolhida em outro provedor.
- As configurações esclarecem que **Acesso total** dispensa as confirmações da IDE e preserva as regras de acesso dos provedores e do sistema.
- O histórico atualiza a lista de conversas quando outra janela exclui uma sessão no Windows.

## 2.21.4

- O botão **Trava de IAs** fica ao lado do seletor de modelo no chat, mostra quando há restrições ativas e abre direto a configuração de modelos e esforços permitidos.
- A delegação do Antigravity para o Claude usa a ponte correta, evitando o erro `unknown tool: "ask_claude"`. O orquestrador recebe instruções apenas para as pontes disponíveis na sessão.

## 2.21.3

- Os limites do Codex mostram separadamente a cota restante e o uso nas janelas de 5 horas, na semana e nos limites por modelo. O número principal e a barra indicam quanto resta, como no `/status` do Codex.

## 2.21.2

- A Apotheosys IDE e a extensão do VS Code agora compartilham a trava de modelos e esforços. As regras antigas são importadas, e a primeira ativação de uma trava exige escolher quais modelos podem rodar.
- A Central e a paleta de comandos ganharam o atalho **Modelos permitidos**. Modelos e esforços fora da lista ficam bloqueados também para agentes e trocas automáticas.
- A publicação confere se o VSIX e os instaladores incluem a versão e os arquivos da trava do mesmo código-fonte.

## 2.21.1

- A versão instalada aparece no canto inferior direito da barra de status. Clique na versão para procurar atualizações.

## 2.21.0

- A síntese aparece depois que todos os agentes do turno chegam a um estado final. A árvore mostra quem delegou cada tarefa, quanto tempo ela levou, quais ações foram executadas e onde houve falha ou interrupção.
- O chat indica quando está aguardando agentes ou sintetizando o resultado. É possível encerrar subagentes do Gemini durante a espera. As delegações têm prazos padrão de 10 minutos no Gemini e 15 no Claude e no GPT, ajustáveis para tarefas maiores.
- O histórico preserva pedidos e encerramentos ao compactar conversas grandes. O diário de retomada é salvo por sessão, com a versão da IDE e o estado de cada agente. Janelas diferentes também enxergam as conversas adicionadas ao histórico.
- A Central volta a carregar ao reabrir no Linux. Consultas automáticas de uso passam a espaçar novas tentativas quando há falha e mostram o motivo quando o provedor responde com erro.
- O Git Graph carrega históricos grandes sob demanda. A busca encontra commits fora das páginas já carregadas, e a atualização mantém o ponto de leitura e os vínculos entre as linhas.

## 2.20.0

- Trocar de branch no Git Graph mantém o HEAD ligado à branch local. Ao escolher uma remota, a IDE usa a branch local que já a acompanha ou cria uma com o upstream configurado.
- Os detalhes do commit oferecem troca de branch e criação de branch. Abrir um commit ou uma tag diretamente avisa que o HEAD ficará desanexado.

## 2.20.0-beta.3

- O Git Graph destaca o commit selecionado, o HEAD e os merges e adapta as colunas a janelas estreitas.
- Branches locais com barra no nome aparecem como locais. Os detalhes mantêm o painel aberto ao trocar de commit e mostram o erro quando a leitura falha.

## 2.20.0-beta.2

- O cartão do Claude lê as janelas de 5 horas e da semana no formato atual do comando de uso, incluindo seus horários de renovação.
- Cancelar uma busca local impede que o pedido siga para a triagem remota. Mudanças de modelo e esforço pedidas durante o trabalho aguardam o fim do turno.
- O Git Graph procura em mais páginas por vez, cancela buscas substituídas, atualiza a seleção sem recriar as linhas e agrupa alterações detectadas enquanto a aba está oculta.
- A verificação ignora scripts em modo de observação, encontra comandos no pacote pai quando necessário e conserva seu resultado ao reabrir o chat. O mapa detecta novos commits e mudanças de lockfile em monorepos.
- Painéis ocultos deixam de calcular estado repetidamente. O terminal e o navegador preservam o alvo da ação e a entrada quando uma operação falha.

## 2.20.0-beta.1

- Pedidos claros seguem direto para o modelo escolhido. Consultas de arquivos e símbolos aproveitam a busca local, e o encaminhamento preserva o progresso já feito.
- A fila preserva anexos e seleções por mensagem. O chat informa quando a verificação está em andamento, quando falha e quando é cancelada.
- As verificações usam os pacotes afetados em monorepos, reaproveitam verificações válidas e interrompem ciclos que repetem o mesmo erro. A edição inline preserva seleção, posição e finais de linha.
- O Git Graph autoral mantém as linhas do histórico conectadas, carrega páginas além de 1.000 commits e conserva o ponto de leitura ao atualizar. Busca, detalhes e worktrees respeitam o repositório ativo.
- A orquestração compartilha o progresso e reduz chamadas de status repetidas. O uso de cada conta é compartilhado entre painéis, os terminais mantêm a identidade das abas e o navegador recupera a entrada após falhas de navegação.

## 2.19.0

- Porta de entrada obrigatória: com um modelo marcado, todo pedido passa por ela (só comando e pedido interno pulam). Ela só responde sozinha pedido curto, simples e sem imagem; o resto ela encaminha, e passou de 20 s o pedido segue sem ela.
- Modo "Apotheosys (todas as IAs)": a porta escolhe qual IA conduz o pedido, entre as conectadas e com cota. A IA da conversa só troca quando a cota acaba ou o nível do pedido muda muito.
- Contas do Claude: o uso de cada conta é lido em paralelo, mostra o motivo quando falha e tem o botão "tentar de novo", em vez de ficar em "lendo o uso…".
- Troca de orquestrador retoma a sessão que a IA já tinha; a troca de modelo a quente do Gemini não perde mais o chat se falhar.
- Fim do ciclo do orquestrador: no máximo 2 chamadas de volta depois dos agentes e 3 continuações automáticas seguidas; a volta fica na IA que lançou os agentes; o prompt proíbe `schedule` e timers.
- As CLIs (Claude Code, Codex, Gemini) ficam livres e só a barreira da IDE vale. A configuração apotheosys.cli.restrict (desligada) traz as travas de volta. Guarda de leitura e orçamentos de agente passam a vir desligados.
- Instalar IA: o botão mostra "Instalando…", e ao terminar o cartão vira "Conectar" e o login já abre sozinho. No Gemini (sem instalador automático) a IDE abre a página e vigia o programa aparecer para fazer o mesmo.
- Corrigido o aviso "PreToolUse:Bash hook error" que bloqueava sed, grep e cat.

## 2.18.0

- Linux: um comando só instala e atualiza a IDE, sem sudo: `curl -fsSL https://raw.githubusercontent.com/matheusplm/apotheosys-ide/main/install.sh | bash`
- Linux: o aviso de versão nova ganhou o botão "Atualizar agora", como no Windows.

## 2.17.0

- Porta de entrada: agora dá para escolher qualquer modelo permitido (Claude, Gemini ou GPT) e o esforço dele. O Haiku vem marcado como recomendado.
- Esforço automático: na porta e no orquestrador, o esforço pode variar conforme o pedido. Quem não tinha escolhido um esforço passa a usar o automático.

## 2.16.0

- Ficou claro quando a IA está trabalhando: faixa colorida acima da caixa de texto (trabalhando, esperando você, pronto, parado ou erro), borda animada na caixa e texto avisando que o que for mandado entra na fila. "Pronto" fica na tela até a próxima mensagem.
- Barra de status da IDE mostra trabalhando (com os minutos), esperando você ou pronto, em qualquer aba.
- Com a janela sem foco, uma notificação avisa quando a IA termina ou precisa da sua permissão (apotheosys.notify.enabled).
- Trabalhando sem nenhum sinal da IA por 5 minutos, a faixa avisa e oferece gerar o diagnóstico.
- Fim de cada resposta: lista "Arquivos alterados" com ver o diff (antes e depois) e desfazer arquivo por arquivo, e o que entrou no pedido (regras, memórias, skills).
- Corrigido: agente que deixava um processo em segundo plano (servidor, comando com &) prendia a chamada até o tempo limite; o orquestrador ficava consultando ask_status por muito tempo depois de o agente terminar.
- Orquestrador mais esperto (benchmark de decisão): pergunta antes de agir em pedido vago, busca um nome direto sem criar agente, nunca coloca dois agentes editando o mesmo arquivo ao mesmo tempo. Fora do Acesso total, mostra o que será perdido e espera OK antes de apagar; no Acesso total apaga direto, avisando em uma linha. Redesenho de tela vai para a camada de construção.
- Cada agente no desenho mostra o motivo da escolha ("por quê: log grande, Gemini leve lê barato").
- Rodapé da resposta mostra a economia: quanto os agentes mais baratos pouparam do orquestrador, ou que a porta de entrada respondeu sem chamá-lo.
- Configurações → Regras e Skills marcam o que merece revisão: criado pela IA, regra que cita skill inexistente ou desligada, regras e skills repetidas.
- Erro inesperado dentro da Apotheosys vai para o log e avisa no chat, em vez de sumir em silêncio.
- npm run bench: benchmark de decisão do orquestrador (só planeja, não executa nada).

## 2.15.2

- A porta de entrada agora aparece no desenho do fluxo: o pedido passa por ela, com o modelo, o tempo e o caminho escolhido. Quando ela responde sozinha, o orquestrador fica apagado ("não foi chamado").

## 2.15.1

- Gemini com Acesso total: um pedido de edição comum (`edit`) agora já roda sem as travas do agy. Antes ele só gravava dentro da pasta do projeto e negava o resto, e o orquestrador só descobria depois de gastar uma chamada ("Tente de novo com mode auto"). Nos outros níveis a edição continua restrita ao projeto.
- Seletor de modelo: a "Porta de entrada" e o "Esforço" agora ficam num rodapé fixo, sempre à vista. Na 2.15.0 a linha da porta ficava no fim da lista e só aparecia depois de rolar até o final.

## 2.15.0

**Porta de entrada: um modelo barato lê os pedidos simples antes do orquestrador**
- Novo no seletor de modelo: "Porta de entrada" (Desligada, Haiku ou Sonnet; começa desligada). Com ela ligada, um pedido simples passa primeiro por um modelo barato do Claude, sem ferramentas e com um prompt de poucas linhas. Ele escolhe: **responder** sozinho (conversa e perguntas de conhecimento geral), **subir** (o orquestrador faz direto, sem plano nem agentes) ou **orquestrar** (fluxo de sempre). Na dúvida, orquestra.
- Quando a porta responde, o orquestrador nem é chamado. O rodapé da resposta mostra "Porta de entrada · haiku". Na mensagem seguinte o orquestrador recebe a troca que a porta respondeu, então a conversa não perde o fio.
- Pedidos de construção, arquitetura, revisão, longos, com imagem, comandos (/...) e continuações de uma tarefa em andamento não passam pela porta: vão direto ao orquestrador. Se a porta falhar (sem cota, sem Claude), o pedido segue normalmente.
- Medição: uma pergunta simples custou 5,7 mil tokens pela porta contra 69 mil no caminho completo (Haiku nos dois), cerca de 15 vezes menos. Cada consulta leva 3,5 a 4,5 s.
- Configuração: `apotheosys.gate.model`.

**Motor do Claude:** uma lista vazia de ferramentas agora desliga todas (`--tools ""`). Antes era ignorada e rodava com todas.

## 2.14.2

**Pasta fora do projeto com Acesso total**
- Com o nível Acesso total, o Gemini, o Claude e o GPT chamados pelas pontes (`ask_gemini`, `ask_claude`, `ask_gpt`) aceitam qualquer pasta que exista, como um projeto irmão do que está aberto ("Jogo 2" com o "Jogo 1" aberto). Antes, eles recusavam com "A pasta ... está fora do projeto e das pastas liberadas pelo usuário", mesmo o orquestrador já podendo mexer nela.
- Nos outros níveis a restrição continua. O erro agora diz onde liberar a pasta (Configurações do chat → Acesso → Onde podem mexer) e pede para a IA avisar o usuário em vez de tentar outro caminho.

## 2.14.1

**Contribuição:** Gabriel (@devGabrielCosta), [PR #1](https://github.com/matheusplm/apotheosys-ide/pull/1). Inclui:
- GPT pelo Codex nativo;
- agentes do GPT visíveis;
- chats em paralelo, com pausa e retomada;
- limites de modelos por provedor;
- credenciais autorizadas no chat;
- correções para Windows e WSL.

- Aba **Modelos** nas configurações do chat: permite restringir modelos e níveis de raciocínio por provedor (Claude, GPT/Codex e Gemini/outros via Antigravity) a partir do catálogo registrado, com atualização da lista, salvar em lote e descartar o rascunho. Por exemplo: Luna somente xhigh/max, Sol low/medium e Astra bloqueado. Provedores sem descoberta dinâmica usam o catálogo conhecido pela extensão, sem inventar esforços não anunciados.
- A lista permitida vale para seleção manual, orquestrador automático, fallback, escalonamento, pontes e tarefas internas. Modelos novos ficam bloqueados quando o provedor está restrito; nenhum modelo ou esforço permitido resulta em bloqueio claro, sem usar o padrão oculto do CLI. A configuração `models.policy` é de máquina, desligada por padrão, e mudanças salvas aguardam o fim do turno ativo.
- Com restrições em um provedor, a delegação usa as pontes validadas do Apotheosys, inclusive para a própria IA. Lançadores nativos de subagentes desse provedor são desabilitados nas execuções controladas para evitar escolhas fora da lista. Não é um bloqueio global de outros aplicativos/CLIs iniciados fora do Apotheosys.

- Opção `security.allowChatCredentials`, desligada por padrão, permite usar credenciais fornecidas pelo usuário no chat para autenticação na demanda e no destino autorizados, sem exigir o cofre. Disponível em Acesso → Credenciais; propaga a permissão ao navegador e às pontes e atualiza a orientação de sessões retomadas. Desligar revoga a permissão nos pedidos seguintes. Credenciais literais em variáveis de ambiente de secure_exec são mascaradas na saída, sem cadastro persistente no cofre.

- A árvore acompanha agentes nativos do Codex no chat direto e via ask_gpt: pai/filhos, nome, modelo real quando informado, andamento, conclusão, erro e interrupção. O histórico preserva a árvore ao reabrir. A telemetria usa os eventos nativos e os registros dos filhos da própria thread; não mistura outras conversas nem soma telemetria aos recibos de tokens.
- O prompt orienta o Codex a dividir tarefas substanciais em frentes independentes com escopos e arquivos separados, aguardar os agentes e consolidar. A escolha de outro modelo usa sessão sem herdar o histórico completo quando suportado. Tarefas pequenas continuam diretas.
- Chamadas GPT simultâneas não retomam a mesma thread em uso.

- Cada chat oferece Pausar execução / Continuar execução. A pausa interrompe o turno, guarda pedido e fila local e conserva o progresso no histórico; a retomada fica disponível após reabrir/recarregar a conversa. Não congela processos no meio de um comando e não cancela outros chats.

- A fila do projeto executa cada aba na sessão da própria conversa. Restauração de histórico antigo recupera pedidos e respostas pelos eventos visíveis e reconstrói um Livro separado, preservando os arquivos originais e evitando retomar threads compartilhadas. Pedidos remotos sem contexto isolado falham explicitamente em vez de usar a conversa de outra janela.
- Chats executam de forma independente e simultânea por padrão. A fila única da pasta aberta passa a ser opcional (`orchestrator.singlePerProject`, desativada por padrão), sem bloquear demandas em conjuntos de repositórios diferentes.

**Codex nativo, modelos reais, consumo dos agentes e execução sem consoles no Windows/WSL**
- GPT direto e modo unificado usam o Codex CLI nativo; codex-acp deixa de ser necessário.
- Modelos e esforços vêm de `model/list` da conta ativa, incluindo Luna, Sol, Astra, max e ultra quando disponíveis.
- Roteamento GPT escolhe Luna para leitura, Sol para construção e Astra para tarefas críticas, respeitando o catálogo disponível e a escolha manual.
- Execuções não interativas aplicam política explícita inclusive ao retomar sessões: leitura/edição mantêm sandbox sem pedidos humanos; automático usa revisão automática; acesso total continua sendo escolha explícita.
- Falhas de aprovação, interrupção de processo e autenticação têm mensagens distintas. Falhas genéricas não repetem automaticamente tarefas de agentes.
- No WSL, instalação nativa tem prioridade sobre shims Windows herdados do PATH. Mapeamentos opcionais de unidades traduzem caminhos antigos sem ampliar acesso.
- Imagens anexadas chegam ao GPT nativo e são removidas da pasta temporária ao terminar o turno.
- Agentes contabilizam o modelo real e descartam arquivos de resposta antigos antes de uma nova execução.
- O lançador reconhece a instalação oficial npm do Codex e executa diretamente seu binário nativo com janela oculta. O wrapper JavaScript abria um segundo processo sem ocultação, fazendo aparecer terminais durante agentes e consultas periódicas de cota/modelos.
- A resolução respeita a arquitetura x64/ARM64, dependências nativas e instalações antigas com vendor embutido; preserva os metadados de instalação usados pelo Codex.
- Wrappers personalizados, instalações incompletas e execução Linux/WSL conservam o caminho de execução existente.
- O painel soma o consumo dos agentes das pontes ao do orquestrador e preserva o nome do modelo, inclusive ao reabrir a conversa e em turnos com erro que tiveram consumo de agentes.
- Registros antigos sem nome do modelo aparecem identificados como modelo não registrado, sem atribuição inventada. O gasto por conversa continua contando cada recibo uma única vez.
- Estimativa de custo ausente não é tratada como custo zero; o painel informa quando o valor em dólares é parcial.

## 2.14.0

**Cota do GPT visível e agentes GPT com orçamento: bem menos token gasto à toa**
- A cota do ChatGPT aparece no painel de uso: janela de 5h, semana e plano, lidas direto do Codex. Antes o GPT ficava "sem leitura" e o Apotheosys só descobria que a cota tinha acabado quando dava erro. Agora uma trava falsa de "GPT sem cota" cai sozinha quando a leitura mostra cota sobrando.
- O "5h %" ao lado do botão de enviar mostra a cota da IA que está respondendo, com o nome dela. Antes era sempre a do Claude, mesmo com o Codex respondendo e o Claude desligado.
- O uso por modelo mostra o modelo GPT de verdade (ex.: `gpt-6.2-sol`), em vez de juntar tudo como "codex".
- O contexto do Codex mostra o tamanho real da conversa. Antes ele somava todos os passos do turno, parecia sempre perto do limite e fazia o Apotheosys renovar a sessão quase a cada mensagem, jogando o cache fora.
- Agentes GPT (`ask_gpt`) agora respeitam o orçamento de passos, contexto e tempo (`apotheosys.agents.budget.*`), como os do Claude. Passou do orçamento, o agente para e entrega um resumo do que já fez e do que faltou. Antes ele podia rodar até 60 minutos sem limite de passos, e uma revisão com vários agentes chegava a dezenas de milhões de tokens.
- Agente GPT com conversa grande (mais de 60 mil tokens) não é mais continuado: a próxima chamada começa limpa, porque cada passo de uma sessão grande reenviava o histórico inteiro.
- O pedido aos agentes GPT pede para ficar no escopo da tarefa (buscar o trecho em vez de abrir o arquivo inteiro), e não mais para "investigar o que mais precisar".
- Com uma única IA ajudante, o orquestrador abre no máximo 2 frentes em vez de 2 a 4, porque todas saem da mesma cota. Agente que voltou com erro ou parou no orçamento não é relançado com a tarefa inteira.
- O Codex que responde "thread/resume failed: list_turns is not supported yet" não trava mais a conversa: o Apotheosys abre uma sessão nova com o histórico e segue.
- Botão Instalar funciona sem ser administrador. O Claude Code agora é instalado de verdade, pelo instalador oficial que grava na pasta do usuário; antes o botão só abria o site. O Codex, se o npm não tiver permissão na pasta global (Linux/WSL sem sudo), é instalado em `~/.local`. Se ainda assim falhar, o aviso mostra o comando certo, com um botão para copiar.
- "Suas IAs" diz com clareza o que falta: "Falta instalar o Claude Code (programa de terminal do Claude)", em vez de "Claude Code não encontrado".
- Conectado ao WSL (ou SSH), o aviso de versão nova oferece "Atualizar agora" com a extensão (.vsix), que é o que roda lá. Antes ele oferecia o pacote da IDE para Linux, que não atualizava nada.
- O gasto por conversa mostra quanto foi "novo" e quanto veio do cache. O cache sai bem mais barato na cota, então o número grande nem sempre quer dizer cota gasta.

## 2.13.0

**Menos custo fixo e menos espera, com base num benchmark contra o Claude Code puro**
- O prompt do orquestrador ficou cerca de 35% menor (de ~17 mil para ~11 mil caracteres no caso típico). Seções repetidas foram juntadas, e as regras de IDE, navegador, segredos e Livro ficaram curtas. Isso é menos token gasto em toda sessão, até numa pergunta de uma linha.
- Verificação proporcional: quando o turno muda só 1 arquivo, com até 10 linhas, o Apotheosys não roda mais a suíte nem o build no fim. A IA confere o trecho e os diagnósticos do arquivo. Testes e build ficam para mudanças maiores.
- Leitura pesada vai para o Gemini com regras objetivas: arquivo de mais de ~800 linhas lido inteiro, 4 ou mais arquivos lidos só para entender algo, log ou saída de teste grande, busca no projeto todo e resumo de diff ou documentação usam `ask_gemini` no modo leve.
- IA sem cota ou desligada some do prompt: com a cota do Gemini zerada, ele não aparece mais como opção de delegação, revisão ou design, e a IA não perde tempo chamando uma IA que vai responder "sem cota". Vale para Claude, Gemini e GPT, e a próxima sessão ou renovação já sai certa.

## 2.12.7

**Cota acabou com agentes do Gemini rodando: para tudo em vez de travar**
- Quando a cota acaba, o Antigravity avisa só o orquestrador, e o registro do subagente continua dizendo que ele está vivo. O Apotheosys não lia esse aviso: achava que os agentes ainda rodavam, mostrava "rodando há 11 min" e segurava o chat esperando por eles para sempre.
- Agora o aviso é lido e o subagente aparece como falho. Se a falha for de cota, o Apotheosys para tudo na hora: marca a IA como sem cota, solta a espera sem chamar o orquestrador de novo (ele também está sem cota), cancela o turno e libera o chat. A mensagem diz quando a cota volta, e a próxima mensagem já vai para outra IA.
- Subagente que cai por outro erro também deixa de parecer rodando, e a resposta é fechada com o que os outros entregaram.

## 2.12.6

**Ajustes vindos de testes com o Claude de verdade**
- Orçamento dos agentes: no teste real, o agente achou que o aviso de orçamento era uma tentativa de manipulação vinda de um arquivo e o ignorou. Agora o aviso diz claramente que vem do Apotheosys, e o orquestrador avisa cada agente no pacote de tarefa que essas recusas valem. No teste seguinte, o agente parou no limite, devolveu o que faltava e o orquestrador mandou um agente novo só para o resto.
- A folga depois do orçamento caiu de 8 para 4 chamadas.
- Resposta final mais curta: o resultado numa resposta só (o que mudou, o que foi verificado, o que precisa de decisão), sem relatar agente por agente. No teste, caiu de ~20 para 11 linhas.

## 2.12.5

**Regra: o orquestrador não responde com agente rodando**
- Se a resposta da IA principal acaba com agente ainda trabalhando, o chat continua ocupado (o que você mandar entra na fila). Quando os agentes terminam, a IA é chamada de volta para juntar os resultados, verificar e responder. Vale para os subagentes do Gemini, que sempre rodam soltos, e para o Claude.
- No Claude, o guarda recusa lançar agente em segundo plano: os agentes rodam em primeiro plano (vários na mesma mensagem rodam em paralelo) e a resposta só sai depois que eles entregam.
- Parar durante a espera encerra os agentes que ainda rodam e libera o chat.

**Testes**
- Os testes rodam numa pasta temporária própria, apagada no fim. Antes, pastas deixadas por eles (algumas com uma cópia do node.exe) se acumulavam a cada rodada e chegaram a encher o disco C:.

## 2.12.4

**Uma mensagem de cada vez**
- No modo unificado, se um agente do Claude terminava enquanto outra IA respondia ao seu pedido, o texto da continuação do Claude se misturava na resposta, no chat e no histórico. Agora ela espera o seu pedido terminar e aparece depois, como resposta separada.
- Se a tela achava que a IA estava livre mas ela ainda respondia, a mensagem entrava numa fila escondida e aparecia duas vezes. Agora ela sai do meio da conversa, vai para a fila visível e aparece uma vez só, quando for a vez dela.

## 2.12.3

**Agentes com começo, meio e fim**
- Quando um agente em segundo plano termina, o Claude continua sozinho (integra, verifica e responde). No modo unificado essa continuação era descartada em silêncio, e no Claude direto virava texto solto. Agora ela aparece como uma resposta de verdade: o chat mostra que está trabalhando, fecha a resposta no fim e guarda tudo no histórico e no Livro.
- O que você mandar enquanto ela roda espera a vez, em vez de se misturar e ser encerrado antes da hora. O Parar também vale para ela.
- A IA principal fala menos: não mostra mais o plano nem descreve o que cada agente vai fazer (no máximo uma linha), manda o texto de verdade só no fim, com o trabalho pronto e conferido, e não termina prometendo "quando terminarem, eu verifico".
- Agentes rodam em primeiro plano por padrão: a IA espera por eles, integra e só então responde. Segundo plano fica para quando você pedir para seguir conversando.

**Correção**
- O chat voltava a parar de descer sozinho durante a resposta. Quando o desenho do fluxo de agentes se redesenhava, a página encolhia e crescia de volta num instante, e o chat achava que você tinha rolado para cima. Agora ele só para de acompanhar quando você rola de verdade (roda do mouse, toque, teclado ou barra de rolagem).

## 2.12.2

**Correção**
- Conversa reaberta cujo último pedido não terminou (IDE fechada, janela recarregada ou IA parada no meio) ficava mostrando "rodando" para sempre, e o fluxo dizia "interrompido a pedido seu". Agora o chat explica que o pedido não terminou, que nada está rodando e como seguir ("continua"). O que estava rodando aparece como interrompido.
- Parar, erro ou limite no meio de um pedido também fecham as ferramentas que estavam rodando, em vez de deixá-las piscando.

## 2.12.1

**Correção**
- O desenho do fluxo de agentes mostrava "concluído" 6 s depois do fim da resposta, com um agente do Claude ainda rodando em segundo plano. Agora o agente aparece rodando até avisar que terminou. Se a IA que o rodava for encerrada (conversa reaberta, IA reiniciada), ele aparece como interrompido, e não rodando para sempre.

## 2.12.0

**Livro da conversa (fase 1 da memória que não se perde)**
- Cada pedido e o que foi feito (resposta, arquivos alterados, comandos) ficam gravados no disco, fora da sessão da IA. Reiniciar o PC ou trocar de IA não apaga nada.
- Estado vivo: objetivos, decisões em vigor (com a entrada de origem e os arquivos a que se aplicam), regras e pendências. Uma IA barata atualiza depois de cada pedido; uma decisão que muda fica marcada como substituída em vez de sumir.
- Ferramentas novas para qualquer IA (Claude, Gemini, GPT): `conversa_estado`, `conversa_buscar`, `conversa_ler` e `conversa_arquivo`. A IA consulta só o trecho de que precisa, em vez de reler a conversa inteira.
- `/context` mostra o tamanho do Livro e do Estado vivo. Para desligar: `apotheosys.livro.enabled`.
- A IA barata atualiza em lote: os pedidos que chegam enquanto uma atualização roda vão todos na próxima chamada, em vez de formar fila. Ela também anota palavras-chave e sinônimos de cada pedido, e a busca passa a achar um pedido feito com outras palavras.
- Apagar uma conversa apaga também o Livro dela.

**Retomar sem recomeçar (fase 2)**
- Diário do turno no disco: os passos do orquestrador e, de cada agente, a tarefa, o que já fez, os arquivos que mexeu e o resultado de quem terminou.
- Se a IDE ou o PC cair, a retomada passa esse diário para a IA: agentes que terminaram não são refeitos, os interrompidos são relançados só com o que falta, e ela confere só os arquivos alterados, sem reler o projeto.
- Na volta, a pergunta "continuar de onde parou?" ganhou "Desfazer o que ela mudou", que restaura os arquivos como estavam antes da tarefa interrompida.
- Agentes em paralelo não editam mais o mesmo arquivo ao mesmo tempo (Claude): o primeiro fica com o arquivo enquanto estiver editando, e o outro recebe a orientação de deixar a mudança descrita no resumo para o orquestrador aplicar.

**Árvore de agentes com orçamento (fase 3)**
- Cada agente do Claude tem orçamento de passos (60), de contexto (120k tokens) e de tempo (25 min), em `apotheosys.agents.budget.*`. O contexto é lido do próprio agente, da última resposta dele.
- Estourou: o agente ganha alguns passos para fechar o que está no meio e depois só pode responder, com o que ficou pronto e o que falta dividido em partes. O orquestrador cria agentes novos, de contexto limpo, para cada parte, em vez de um agente rodar 40 minutos relendo 200k tokens a cada passo.
- O orquestrador foi orientado a mandar partes que caibam no orçamento e a não relançar a tarefa inteira quando um agente volta pelo orçamento.

**Sessão rotativa (fase 4)**
- Em vez de arrastar o histórico inteiro (cada pedido relia tudo) ou pagar um resumo, o Apotheosys renova a sessão da IA depois de 10 min sem uso (passado o cache, o próximo pedido releria tudo pelo preço cheio) ou quando o contexto passa de 80 mil tokens.
- Antes de renovar, espera a atualização do Estado vivo em andamento (até 20 s), para o pacote não sair atrasado. Se você mandar algo nesse meio tempo, a renovação fica para depois. Agentes em segundo plano rodando também adiam a renovação.
- `/voltar-sessao`: se a IA se perder depois de uma renovação, retoma a sessão anterior com o histórico completo, conta a ela o que veio depois e desliga a renovação automática naquela conversa.
- A primeira mensagem da sessão nova leva o pacote do Livro: Estado vivo, resumo dos últimos pedidos, entradas antigas ligadas ao pedido atual (achadas pela busca) e a última troca completa. O resto a IA busca com `conversa_buscar`/`conversa_ler`.
- Decisões presas ao arquivo: antes da primeira edição de um arquivo, o guarda do Claude mostra as decisões em vigor da conversa para ele. Uma sessão renovada não "esquece" o que você decidiu.
- `/context` mostra quantas renovações houve e quantos tokens o primeiro pedido depois de cada uma deixou de reler. Configurável em `apotheosys.rotate.*`.
- Replay offline (`node scripts/replay-rotacao.mjs`): relê as conversas reais do Claude Code da máquina e simula a política. Nos últimos 14 dias desta máquina (60 conversas, 1.636 pedidos): custo de entrada 79% menor.

## 2.11.1

**Cotas que não se misturam**
- A cota do Claude pelo Antigravity não marca mais o Gemini como sem cota (e vice-versa): cada IA mostra "sem cota" só pela cota principal dela, e cada linha (5h e semana) mostra o próprio estado.
- A semana do Claude/GPT pelo Antigravity aparece na Central e nos cartões de conta (antes só a janela de 5h, que costuma estar vazia).
- "Sem cota" só quando a cota acaba de fato: o padrão de `apotheosys.limits.threshold` subiu de 95% para 99%. Antes, 97% já aparecia como esgotado.

## 2.11.0

**Atualizar direto da IDE**
- O aviso de versão nova tem o botão "Atualizar agora": na IDE (Windows), baixa o instalador com barra de progresso, fecha a IDE, instala e abre de novo sozinha; na extensão do VS Code, baixa e instala o .vsix e oferece recarregar a janela. Também pelo comando "Apotheosys: Procurar versão nova".

**Acompanhamento de uso confiável**
- A IDE não diz mais "sem cota" com a conta cheia de uso. Quando o Claude avisava que bateu um limite, a trava ia até o reset mais distante (até 3 dias); agora vai só até a volta da janela que estourou, e o limite só de um modelo (ex.: semana do Opus) não trava mais o Claude inteiro.
- Toda trava confere com a leitura real de uso: se a leitura nova mostra cota sobrando (por exemplo, depois de você renovar a cota), a trava cai na hora, inclusive a pausa interna do modo unificado e as contas marcadas como sem cota.
- O uso das contas não se mistura mais: a IDE parou de trocar o login do Gemini só para ler o uso de outra conta. Cada conta Google mostra o último uso lido enquanto ela estava em uso, com o horário.
- A leitura de uso acelera com o trabalho: a cada 10 s com a IA trabalhando sem parar (ajustável em `apotheosys.usage.fastestSeconds`), 20 s trabalhando, e vai desacelerando (1, 5, 15 min) até parar depois de 30 min parado. Qualquer atividade acelera de novo.
- Botão "atualizar uso" na Central para ler todas as contas na hora.

## 2.10.0

**Sem janela piscando**
- Ao abrir o Gemini (agy), uma janela de terminal piscava na tela: era o atualizador automático do agy, que abre um console separado. Agora o Apotheosys roda o agy sem essa checagem e faz a atualização dele escondida, uma vez por dia.

**As regras de economia agora valem no código, não só no prompt**
- **Guarda de leitura do Claude** (orquestrador e agentes): nega ler ou buscar arquivos pelo terminal (cat, Get-Content, grep, rg…), ler arquivo de mais de 800 linhas inteiro, reler o mesmo trecho sem mudança, abrir as pastas internas das IAs (brain, transcripts) e git diff sem --stat. A IA recebe o motivo e o caminho mais barato e segue por ele. Quando um pedido passa de 12 leituras no orquestrador, ela é lembrada de delegar. Desliga em `apotheosys.guard.enabled`.
- **Resposta dos agentes com teto:** o que o Claude, o GPT e o Gemini devolvem por `ask_*` volta com no máximo 8 mil caracteres (começo e fim), e o Gemini também passou a receber o formato curto de resposta.
- **Saídas de ferramenta com teto:** terminal e execução segura devolvem até 30 mil caracteres (começo e fim), a leitura do editor sem intervalo mostra 200 linhas, o eval do navegador e as ferramentas criadas pela IA até 20 mil, e o snapshot de página caiu de 12 para 8 mil.
- **Leitura no modelo leve:** pedidos de leitura e análise aos agentes sem modelo definido vão no Haiku, no flash do Gemini ou no esforço baixo do GPT; o escalonamento sobe se precisar. Com o Gemini orquestrando, a leitura pesada vai em subagentes flash.
- **Escalonamento mais barato:** no Claude, o modelo maior continua a mesma sessão do anterior e recebe só os achados, em vez de reler tudo do zero.
- **Memórias curtas:** cada memória entra com no máximo 300 caracteres (mais 150 de contexto).
- **Menos peso fixo no Gemini e no GPT:** os servidores do Apotheosys mostram só as ferramentas mais usadas, e as outras rodam por `ide_outras`, `browser_outras` e `apotheosys_outras`. As definições que vão em toda sessão caíram de 71 para 26 ferramentas (de ~8,9 mil para ~4,6 mil tokens). Desliga em `apotheosys.tools.lean`. O Claude já carregava as ferramentas sob demanda.
- **`/context`:** mostra o que está ocupando o contexto agora: uso da janela, prompt do orquestrador, histórico, regras, memórias enviadas, ferramentas e se o guarda está ligado.
- Memória salva pela IA tem que ser curta (até 300 caracteres e 150 de contexto); se vier longa, ela reescreve.

**Números confiáveis**
- O gasto dos agentes chamados por `ask_*` agora entra no rodapé do turno ("agentes: …") e no total da conversa, separado por IA.
- O contexto que vai para um agente só é marcado como enviado quando a chamada dá certo; antes, uma chamada que falhava fazia a próxima perder esse trecho. Mensagens repetidas ("ok", "sim") não somem mais.
- Pedido grande para um agente não leva a conversa junto de novo (ia em dobro).
- Depois de bater o limite, as pontes do Claude e do GPT esperam 30 minutos antes de tentar de novo, como o Gemini já fazia.

**Compactação**
- O resumo passa a incluir sempre o começo da conversa (o pedido original ou o resumo anterior) e todos os seus pedidos, e não só o trecho final. Antes, numa segunda compactação, as decisões antigas eram as primeiras a cair.
- `/compact <foco>` diz o que o resumo deve preservar com prioridade.
- A conversa é compactada antes de chegar ao limite de 60 mensagens, em vez de perder o começo sem resumo.

## 2.9.0

**Menos tokens por conversa**
- As ferramentas da IDE, do navegador e do Apotheosys passam a ser carregadas sob demanda pelo Claude, em vez de ocuparem o contexto o tempo todo.
- O prompt do orquestrador ficou mais enxuto, e a parte de segredos só entra quando o controle da IDE está ativo.
- Memórias não são mais repetidas a cada mensagem: cada uma entra uma vez por sessão, e só as mais relevantes (nova configuração `apotheosys.memory.minScore`, padrão 3).
- O GPT (Codex) agora continua a mesma conversa entre chamadas e recebe só o que mudou, em vez de todo o histórico de novo.
- Dá para compactar a conversa na hora: digite `/compact` (ou `/compactar`) no chat ou use o comando "Apotheosys: Compactar conversa".

## 2.8.3

**Várias contas Google no Gemini**
- Adicione quantas contas Google quiser em Contas (Central, seção IAs, ou "Conectar outra IA"). O login de cada uma é feito uma vez, no navegador, pela interface; o Apotheosys guarda cada login criptografado no cofre da IDE.
- A fila de contas Google vale para a máquina toda (o Antigravity só tem um login por máquina): quando a conta da vez bate o limite, o Apotheosys troca para a próxima sozinho e segue com o resumo da conversa. Dá para escolher a conta da vez em "Usar agora".
- Por enquanto no Windows.
- Na Central, cada IA mostra a lista das suas contas, cada uma num cartão com os limites dela (5h, semana e, no Gemini, Claude/GPT). Para mudar a ordem de uso é só arrastar os cartões; cada conta tem "usar agora" e remover, e o "+ conta" fica no topo da lista.
- O uso de todas as contas é lido ao abrir a IDE, então a lista já aparece preenchida.
- O "Usar agora" de uma conta Google troca o login na hora, e a Central mostra a conta que o Antigravity está usando de fato.

## 2.8.2

**Tudo pela interface, sem terminal**
- Conectar uma IA ou uma conta extra não abre mais terminal: o login oficial (OAuth) abre no navegador e a IDE acompanha com uma barra de progresso. Se a página mostrar um código, a IDE pede numa caixa e entrega para a IA. O Gemini usa o "Log in with Google" do próprio Antigravity.
- Instalar uma IA roda em segundo plano, com progresso, e oferece conectar no fim.
- A Central principal e o menu IAs do chat mostram a conta em uso de Claude e GPT, com o botão para adicionar outra conta ou mudar a fila.
- Desconectar sai da conta em uso naquela janela, e não sempre da conta da máquina.
- **Várias contas Google no Gemini (experimental):** dá para adicionar contas Google extras pelo mesmo menu de contas, com fila por janela. Antes de qualquer login, o Apotheosys confere se o Antigravity da máquina separa a conta nova; se não separar (o caso da versão atual do agy), ele cancela sem fazer login e nada muda na sua conta. Quando o agy ganhar esse suporte, passa a funcionar sozinho.
- Botão de fechar (×) no canto direito do chat lateral, ao lado do histórico e do menu.

## 2.8.1

**Conectar pela interface**
- "Conectar outra IA" abre um menu com o que dá para fazer com cada IA: instalar, conectar ou adicionar outra conta. Antes isso ia para o chat; agora o chat só entra se você escolher "Pedir ajuda no chat".

## 2.8.0

**Claude via Antigravity no modo unificado**
- O Antigravity tem uma cota própria para Claude (Opus 5.5 e Sonnet 5.5), separada da assinatura do Claude e da cota do Gemini. Agora o modo unificado usa essa cota como mais uma IA: entra logo depois do Claude da assinatura nas tarefas de construção e críticas, e assume a frente quando a assinatura acaba.
- Dá para chamar direto com `@agyc` no pedido, desligar em `apotheosys.unified.claudeViaAntigravity` e ajustar o peso em `apotheosys.unified.weightClaudeViaAntigravity`.

**Várias contas de Claude e GPT**
- Cadastre quantas contas quiser de Claude e de GPT em **Contas de Claude e GPT** (na Central, em IAs, ou pelo comando). Cada conta tem o próprio login dentro do Apotheosys; a conta da máquina não é tocada.
- Cada janela tem a própria fila de uso: Y primeiro, depois X, depois Z. Duas janelas podem usar contas diferentes ao mesmo tempo.
- Quando a conta da vez bate o limite, o Apotheosys segue com a próxima da fila, com o resumo da conversa, e só troca de IA quando todas as contas daquela IA acabaram.
- A Central mostra qual conta cada IA está usando nesta janela e a posição dela na fila.

**Correções**
- Agentes que o Claude lança em segundo plano apareciam como concluídos em segundos, enquanto ainda trabalhavam. Agora ficam como "rodando" no painel e no fluxo de agentes até terminarem de verdade, com o modelo exato (por exemplo "Claude Opus 5.5"), o que estão fazendo e quantos passos deram. Se o Claude fechar no meio, eles aparecem como encerrados, não como rodando para sempre.

## 2.7.1

**Correção grave**
- Com duas janelas da IDE abertas (um projeto em cada), os agentes de um projeto abriam abas do navegador integrado e mexiam na IDE (arquivos, terminal, comandos) da janela do outro projeto: a ponte da IDE agia na janela em foco. Agora cada janela manda o próprio id em todo pedido, e a ponte só age nela; se a janela não existir, recusa em vez de cair em outra.

## 2.7.0

**O orquestrador orquestra de verdade**
- Em pedidos que não são pequenos, a IA escolhida pelo roteador não faz mais tudo sozinha. Ela estuda o terreno por cima, mostra um plano com a IA, o modelo e o objetivo de cada parte e distribui para os agentes, que estendem o contexto lendo o que mais precisarem. Conversa, pergunta e ajuste pontual continuam sendo feitos direto.
- **Escalonamento:** o agente que perceber que a parte passou do alcance responde ESCALAR, e a tarefa sobe de degrau levando o que ele já descobriu (Claude haiku → sonnet → opus; Gemini leve → normal → esforço alto; GPT por esforço). O resultado mostra "[escalei de X para Y]".
- Agentes do Claude podem criar os próprios subagentes para frentes grandes dentro da parte deles.

**Roteador mais esperto**
- A intenção vem antes da palavra-chave: "explique a arquitetura" é leitura (modelo rápido), e não decisão crítica no modelo mais caro; "o teste falhou?" é pergunta, e não construção; "pode implementar o filtro?" é construção.
- Na faixa crítica, a IA com 85% ou mais da cota usada vai para o fim da fila, em vez de começar e parar no meio.
- O aprendizado do roteador também conta como falha quando a verificação de testes falha depois do turno ou quando você reclama do resultado ("não funcionou", "ainda tá errado", "refaz").

**Conversas e agentes**
- **Começar do zero nesta aba:** botão novo na barra do chat (e em Conversas salvas) que guarda a conversa atual e zera o contexto sem abrir outra aba.
- Conversas salvas mostra no topo a conversa aberta nesta aba.
- O painel de agentes mostra, ao lado do nome de cada agente, o modelo exato que está rodando, com o mesmo nome da lista do Antigravity (por exemplo "Gemini 4 Hydrogen (High)"). Enquanto o subagente não começa, aparece o que o orquestrador pediu ("pediu flash"). No topo do painel aparece também o modelo que está orquestrando o turno.

**Correções**
- Agentes criados pelo Gemini ficavam como "rodando" para sempre no painel, ao lado do mesmo agente já concluído no histórico.
- O navegador integrado deixava de funcionar para os agentes ("Não consegui localizar a ponte da Apotheosys IDE") quando outra instância da IDE abria e fechava. A IDE agora recupera a ponte sozinha em poucos segundos.
- Com o Gemini orquestrando, uma tarefa passada ao Claude ou ao GPT morria aos 3 minutos: o agy encerra qualquer chamada de ferramenta nesse prazo, e isso não é configurável. Agora, perto desse limite, a chamada responde com o código da tarefa enquanto o agente segue trabalhando, e o orquestrador busca o resultado com `ask_status` (dá para cancelar por ali também).
- Navegador integrado da IDE: as abas abertas pelos agentes usavam uma sessão só em memória, e um login feito nelas (Google, AWS, Play Console) sumia ao fechar a IDE. Agora usam a mesma sessão persistente das suas abas: logou uma vez, vale para todas as sessões. Com o filtro de rede de agentes ligado, elas continuam isoladas.
- Git Graph: a barra de comparação, o painel de detalhes vazio, o aviso de lista vazia e os contadores de Pull/Push apareciam mesmo escondidos e espremiam a lista de commits. Agora a lista ocupa a tela, as datas dizem "5 meses" em vez de "5 m" e os commits seguintes carregam sozinhos ao chegar no fim.
- A rolagem automática do chat soltava do fim quando a resposta crescia rápido, e a mensagem mais recente ficava fora da tela. Agora ela só solta quando você rola para cima, e acompanha também imagens e cartões que crescem depois.

## 2.6.1

- O aviso de versão nova só aparece quando a release está publicada, com o instalador já disponível, e traz o botão **Baixar** com o arquivo certo: o instalador no Windows, o tarball no Linux ou o `.vsix` para quem usa a extensão no VS Code.
- A checagem funciona para qualquer pessoa, sem chave SSH nem login no GitHub. Se a consulta falhar, ela não abre janela pedindo senha.
- README novo, com instalação, uso, configurações e privacidade, e o passo a passo para lançar uma versão (`docs/RELEASE.md`).

## 2.6.0

**Navegador para consoles (AWS, Google Play...)**
- `browser_upload`: a IA anexa arquivos em campos de upload, inclusive os escondidos atrás de um botão ou de uma área de arrastar (o .aab no Play Console, um .zip na AWS).
- `browser_highlight`: em vez de clicar, a IA destaca o elemento com uma borda e um balão ("Cole aqui a Access Key") para te guiar.
- `browser_handoff`: na hora da senha, do código 2FA ou de uma chave secreta, a IA passa a vez. Aparece uma faixa no topo da página com o que fazer e o botão "Pronto, pode continuar"; ela também segue sozinha quando a próxima página carrega.

**IAs trabalhando juntas**
- `ask_claude`, `ask_gemini` e `ask_gpt` levam a conversa recente com o usuário, e numa conversa reaproveitada só o que a IA consultada ainda não viu. Subagentes e tarefas isoladas passam `com_contexto: false` e mandam só o necessário.
- Modo unificado: ao reabrir uma conversa, a IA cuja sessão expirou recebe o histórico salvo em vez de recomeçar sem nada.
- Quando uma IA fica sem cota, aparece uma notificação dizendo quando ela volta e com qual IA o Apotheosys seguiu (`apotheosys.limits.notify`).

**Primeira execução**
- Numa instalação nova o passo a passo abre sozinho, agora com um passo sobre o navegador.

**Correções**
- Fechar o chat ou a IDE não deixa mais a extensão mandando mensagens para uma vista já fechada (os erros "Webview is disposed" no log), e o salvamento da sessão ao fechar não é mais interrompido.
- O teste de interface falha se o log do extension host tiver erros da extensão.

## 2.5.1

- Corrige o chat da 2.5.0, que não carregava: a seção nova da aba Limites repetia o nome de uma função e o script inteiro do chat deixava de rodar.
- Quem atualiza de uma versão anterior à 2.5.0 também vê as novidades na primeira abertura.
- Os testes conferem a sintaxe de todos os scripts, inclusive os das webviews. O teste de interface agora espera o script do chat terminar de carregar, em vez de só ver a aba abrir.

## 2.5.0

**Medir o gasto**
- Comando "Apotheosys: Relatório de gasto". Compara dois períodos: os últimos 7 dias contra os 7 anteriores, antes e depois da versão instalada, ou antes e depois de uma data. Mostra tokens por pedido (média e mediana), quanto veio do cache, ferramentas, releituras e agentes por pedido, o gasto por IA, as conversas mais caras e os arquivos mais relidos.
- Cada pedido salvo grava a hora em que terminou. Nas conversas mais antigas, o relatório usa a data da última mensagem.

**Desfazer turno**
- Em projeto sem git, o checkpoint também guarda o conteúdo anterior dos arquivos que os subagentes do Claude editam. Antes, o "Desfazer turno" não restaurava esses arquivos.

**Configurações**
- Nova seção "Economia e avisos" na aba Limites do chat, com o alerta de conversa cara, os limites da compactação logo após o turno e depois de trocar de IA, a conferência do agy e o aviso de versão nova.

**Versões**
- Aviso de versão nova uma vez por dia, a partir das tags do GitHub. Funciona com repositório privado pelo git com a sua chave SSH. Tem a opção "Ignorar esta versão" e o comando "Apotheosys: Procurar versão nova" (`apotheosys.updates.check`, `apotheosys.updates.repo`).
- Depois de atualizar, a IDE oferece uma vez as novidades da versão. Também dá para abrir pelo comando "Apotheosys: O que há de novo".

**Linux**
- O tarball do Linux sai com permissão de execução no binário e nos scripts. Antes era preciso rodar `chmod +x` para abrir a IDE.

## 2.4.0

**Economia de cota**
- `ask_gemini` e `ask_claude` continuam a mesma conversa entre chamadas seguidas e leem o histórico do cache. `nova_conversa: true` abre outra.
- `peso: "leve"` no `ask_gemini` usa o modelo flash mais barato da conta, e o orquestrador Claude ou GPT manda para ele a leitura pesada.
- Compactação, validação de regras e etiquetas de memória rodam primeiro no flash do Gemini.
- O Gemini troca de modelo sem reiniciar o processo, e o Claude só reinicia quando o esforço sobe.
- O mapa do projeto lista os arquivos grandes, e o prompt ganhou regras de economia de contexto: buscar antes de ler, não reler e delegar investigação longa.
- Alerta no chat a cada 20 milhões de tokens numa conversa (`apotheosys.spend.alertTokens`).
- Painel de uso com o gasto por conversa nos últimos 7 dias, por IA.
- Previsão na Central de quando cada janela de cota acaba no ritmo atual.
- Limites da compactação automática configuráveis (`apotheosys.compact.*`).

**Gemini (agy) com permissões de verdade**
- O modo `plan` bloqueia escrita pelas regras de permissão do agy. O `--mode plan` sozinho não impedia gravação.
- O modo `edit` grava só no projeto e nas pastas confiáveis. A regra `write_file(*)`, que liberava o disco todo, saiu.
- Comandos de terminal do Gemini rodam no `--sandbox` do agy: leem e rodam `git`, mas não gravam, não apagam e não têm rede.
- Quando o agy muda de versão, a IDE confere sozinha essas três garantias e avisa se alguma mudou (`apotheosys.gemini.probeOnUpdate`).

**Modo unificado**
- O selo da IA no chat mostra por que ela foi escolhida.
- O roteador aprende, por tipo de tarefa, qual IA resolve sem erro e sem desfazer, e ajusta os pesos.
- Failover sem perder o Parar e sem rodar dois pedidos em paralelo.

**Confiabilidade**
- Retomar tarefa: se a IDE fechar no meio de um turno, a próxima abertura oferece continuar de onde parou.
- Checkpoints sem git guardam só os arquivos que a IA vai editar, em vez de copiar o projeto a cada turno.
- Comando "Apotheosys: Gerar diagnóstico", também como botão nos erros do chat. Gera um arquivo com versões, cotas, configurações e o fim do log, sem segredos, e-mails nem caminhos do usuário.
- Sessões apagadas no `--resume` recomeçam com o histórico completo em vez de travar.
- Worktrees: varredura segura de sobras na ativação, e o fechamento não apaga trabalho não aplicado.

**Interface**
- As seções da barra lateral ficam dentro da Central, abrem no tamanho do conteúdo e têm uma rolagem só.
- Chat mais leve em conversas longas, com "Mostrar mensagens anteriores" e streaming incremental de blocos de código.
- "Ir para o fim", tempo decorrido, aviso de permissão pendente, e "Desfazer turno" com confirmação.

**Desenvolvimento**
- Workflow do GitHub Actions rodando os testes em Windows e Linux.
- `npm run test:ui` abre a IDE de verdade e confere ativação, comandos, Central, abas, Git Graph e diagnóstico.

## 2.1.0

- Aba **Ferramentas** nas configurações para gerenciar ferramentas personalizadas (Toolsmith) e servidores MCP: aprovar, ligar/desligar, abrir código e remover
- Controles de **Automação e proteção** nas configurações: roteamento inteligente, verificação automática antes de entregar (com ciclos máximos de 1 a 5) e checkpoints de desfazer turno
- Badge discreto de verificação automática diretamente no turno (`running`, `passed`, `failed`), com saída expansível
- Feedback real no chip de aprendizado em 1 clique (`learningResult`) e criação automática da bolha do usuário para mensagens vindas da fila ou redirecionamento (`userBubble`)
- Melhorias de acessibilidade e contraste: tokens `--vscode-*` calibrados para tema escuro, claro e alto contraste, foco visível em todos os campos, áreas clicáveis >= 22x22px, diálogos modais com `aria-expanded` e restauração de foco no `Escape`, sem controles interativos aninhados em Markdown ou nós estáticos do grafo
- Melhorias de performance no DOM: cache de elementos por nó no grafo de fluxo, seleção por teclado no menu `/` e `@` sem reconstruir a lista, cache do corpo de ferramentas, preservação de grupos abertos na auditoria e busca com debounce e índices `O(1)` no gerenciador de regras
- Proteção contra regras duplicadas e vazias no gerenciador de regras e abertura segura de conversas a partir da Central

## 2.0.0

- **Roteamento inteligente (Smart Routing):** orienta o orquestrador a distribuir tarefas entre camadas rápidas, de construção e críticas conforme a complexidade
- **Mapa automático do repositório (Repo Map):** resumo estrutural do projeto injetado no contexto para reduzir buscas repetitivas
- **Verificação automática antes de entregar:** incentiva testes, checagem de tipos, lint ou build com ciclos configuráveis de correção
- **Checkpoints de desfazer turno:** captura o estado antes de edições e adiciona o botão "Desfazer turno" no rodapé do turno
- **Worktrees isolados:** barra de gerenciamento de worktrees ativos para ver diff, aplicar na branch atual ou descartar
- **Fila de mensagens e redirecionamento (Steer):** envie novas instruções enquanto o orquestrador trabalha, com opção de redirecionar o turno em andamento
- **Auditoria de contexto e compactação:** chip `Ctx %` com detalhamento do orçamento de contexto, regras, memórias e skills injetadas no último turno e compactação em 1 clique
- **Aprendizado em 1 clique:** detecta regras e preferências no seu pedido e oferece salvar direto como memória ou regra
- **Streaming incremental de Markdown:** blocos fechados não são reconstruídos durante a geração, preservando seleção de texto e desempenho

## 1.2.0

- Liga e desliga cada IA sem sair da conta (painel IAs e Central). Desligada, ela não orquestra, não vira agente, não entra na reserva nem no validador. Se for a que está orquestrando, a conversa passa para outra IA com o resumo

## 1.1.1

- Indicador de subagentes rodando em segundo plano depois que o orquestrador responde, com encerrar todos
- O orquestrador fica sabendo dos subagentes em segundo plano a cada mensagem nova e decide se ainda servem
- Regras novas são repassadas também aos subagentes que já estão rodando
- Regras do usuário vencem as instruções fixas do Apotheosys (menos acesso e Só planejar)
- [autonomia] vai em toda mensagem (sobrevive a compactação)
- Pastas com vários repositórios git: o orquestrador sabe quais são e roda o git dentro de cada um
- Corrige acentos quebrados quando um caractere vinha cortado entre dois pedaços da saída das CLIs

## 1.1.0

- Subagentes do Gemini acompanhados um a um pelos arquivos do próprio Antigravity: cada nó só fecha quando aquele subagente termina, é encerrado ou falha
- Nó ao vivo: passos, contexto, tempo e a ação atual
- Botão para encerrar um subagente direto na árvore
- Limites de tempo e de passos por subagente, com aviso ou encerramento automático
- Orquestrador manda condição de parada e pastas a ignorar em toda busca

## 1.0.1

- Contas das IAs conferidas na abertura do VS Code e antes de qualquer ação que use IA (corrige "nenhuma IA disponível" fora do chat)
- Modelos prontos de regra entram direto, sem validação
- Sugestões de regras a partir do seu uso (pedidos no Claude Code e no Apotheosys)

## 1.0.0

- Central na barra de atividades com badge (permissões esperando e respostas novas), status das IAs, limites, agentes rodando e conversas
- Servidores MCP rodam com o Node embutido do editor: não precisa ter Node instalado
- Localização das CLIs no Windows, macOS e Linux, e em VS Code, Insiders, Cursor e Windsurf
- Tour de boas-vindas (Comece com o Apotheosys)
- Pastas não confiáveis: agentes só leem e propõem

## 0.11.0

- Gerenciador de regras: prévia da IA antes de salvar, edição com revalidação, prioridade, categorias, filtros, revisão de conflitos, modelos prontos, importar e exportar

## 0.10.0

- `@` para chamar agentes, IAs e skills; comandos `/` do Apotheosys; colar imagem; o que cada agente recebeu e devolveu; exportar conversa

## 0.9.0

- Regras validadas por IA, memória com etiquetas, skills no formato SKILL.md, servidor MCP do Apotheosys para todos os orquestradores

## 0.8.0

- Conversas salvas e reabertas com a árvore, retomando a sessão da IA

## 0.7.0

- GPT via Codex (conta do ChatGPT)

## 0.6.0

- Troca automática de IA quando uma bate o limite da assinatura

## 0.5.0

- Árvore de agentes na conversa, configurações de acesso, uso das assinaturas sem gastar token

## 0.1.0 a 0.4.0

- Chat na barra lateral secundária, Claude orquestrando, ponte para o Gemini, seletor de orquestrador e uso detalhado
