# Apotheosys

**Claude, Gemini e GPT trabalhando juntos como uma IA só, dentro do seu editor.**

Você escreve o pedido uma vez. O Apotheosys escolhe a IA certa para cada parte (a mais barata para ler e resumir, a mais forte para decidir), cria agentes quando vale a pena, troca de IA sozinho quando uma cota acaba e mostra tudo o que cada um fez.

Usa as **assinaturas que você já tem** (Claude, Google/Antigravity, ChatGPT). Nada de chave de API, nada cobrado por token.

Vem de dois jeitos:

| | O que é | Para quem |
|---|---|---|
| **Apotheosys IDE** | IDE própria baseada no Code-OSS (o código aberto do VS Code), com o chat, o navegador integrado e o controle do editor embutidos | quem quer tudo pronto, Windows ou Linux |
| **Extensão Apotheosys** | a mesma extensão, instalada no seu VS Code | quem não quer trocar de editor |

---

## Sumário

- [O que ele faz](#o-que-ele-faz)
- [Instalação](#instalação)
- [Primeiros passos](#primeiros-passos)
- [Como usar](#como-usar)
- [Configurações principais](#configurações-principais)
- [Privacidade e segurança](#privacidade-e-segurança)
- [Atualizações](#atualizações)
- [Desenvolvimento](#desenvolvimento)
- [Publicar uma versão](#publicar-uma-versão)

---

## O que ele faz

- **Modo unificado.** Um roteador lê o pedido e escolhe a IA e o modelo:
  - busca, leitura e resumo vão para o mais rápido e barato;
  - implementação vai para o de construção;
  - revisão, arquitetura e decisões difíceis vão para o mais forte.

  Ele também pesa quanto de cota sobra em cada assinatura.
- **Troca automática por cota.** Quando uma IA bate o limite no meio do pedido, outra continua de onde parou, com o que já foi feito, e uma notificação diz quando a primeira volta.
- **Agentes de qualquer IA.** O Claude delega para o Gemini e o GPT, e vice-versa. Uma conversa por aba, cada uma com o seu contexto, e worktrees git isolados para trabalho em paralelo.
- **Navegador controlado pela IA.**
  - Ela abre sites, testa a sua interface, preenche formulários e envia arquivos.
  - Em consoles como AWS e Google Play, faz sozinha ou **destaca onde você deve clicar**.
  - Na hora da senha e do código 2FA, **passa a vez para você**.
- **Desfazer turno.** Todo turno que mexe em arquivos vira um checkpoint (com ou sem git). Um clique desfaz tudo o que aquele pedido mudou, inclusive o que os subagentes editaram.
- **Verificação antes de entregar.** Roda testes, lint, tipos ou build e corrige em ciclos antes de dizer que terminou.
- **Regras, memória e skills.** Regras em texto livre validadas por IA, memórias com etiquetas que entram só quando são relevantes, skills no formato `SKILL.md`.
- **Economia de tokens.**
  - Os agentes recebem só o pacote da tarefa.
  - As consultas entre IAs levam apenas o que a outra ainda não viu.
  - A conversa é compactada sozinha quando cresce.
  - Um relatório mostra onde o gasto está indo.
- **Git Graph** com a linha visual de commits e branches, e **terminal** e **controle do editor** pelas IAs (abrir arquivos, ver diagnósticos, rodar comandos).

---

## Instalação

### 1. Baixe

Na página de [Releases](../../releases/latest):

| Você usa | Baixe | Como instalar |
|---|---|---|
| Windows 10/11 x64 | `ApotheosysIDE-Setup-x64.exe` | Rode o instalador. Não precisa de administrador. |
| Linux x64 | nada: é um comando só | `curl -fsSL https://raw.githubusercontent.com/matheusplm/apotheosys-ide/main/install.sh \| bash` (sem sudo; rodar de novo atualiza). |
| Só a extensão, no seu VS Code (1.100 ou mais novo) | `apotheosys-X.Y.Z.vsix` | No VS Code: `Ctrl+Shift+P`, depois **Extensions: Install from VSIX...**, e recarregue a janela. |

### 2. Conecte pelo menos uma IA

| IA | O que instalar | Conta |
|---|---|---|
| **Claude** | [Claude Code](https://claude.com/claude-code) (extensão ou CLI `claude`), logado | assinatura Claude (Pro ou Max) |
| **Gemini** | [Antigravity](https://antigravity.google) CLI (`agy`), logado | conta Google (planos do Google AI dão mais cota) |
| **GPT** | [Codex CLI](https://learn.chatgpt.com/docs/codex/cli), pelo botão Instalar no Apotheosys | conta do ChatGPT |

Basta uma para começar. Com duas ou mais, o modo unificado divide o trabalho e troca sozinho quando uma cota acaba.

### VS Code conectado ao WSL

Instale a extensão no destino **WSL** da janela remota e use o botão **Instalar** do Codex dentro da mesma distribuição. A IDE usa o instalador nativo da OpenAI e encontra `~/.local/bin/codex` mesmo antes de reiniciar o shell. Para instalar manualmente no WSL, rode `curl -fsSL https://chatgpt.com/codex/install.sh | sh`. Confira `~/.local/bin/codex --version` e `~/.local/bin/codex login status`. O login do Windows e o do Linux podem ter estados diferentes. O GPT usa `codex exec --json`, sem precisar do adaptador `codex-acp`.

Use caminhos Linux nos pedidos, por exemplo `/home/usuario/projeto`. Se uma unidade Windows aponta para a raiz dessa distribuição, é possível traduzir referências antigas configurando, nas configurações remotas:

```json
"apotheosys.wsl.pathMappings": { "X:": "/" }
```

Só configure essa tradução se esse for o mapeamento real da unidade. Ela não libera acesso a novas pastas. `apotheosys.access.folders` continua controlando as pastas extras. Uma janela local que abre a unidade de rede não equivale a uma janela conectada ao WSL.

O catálogo e os esforços de raciocínio são consultados na conta ativa. No modo unificado e nas consultas GPT, Luna é preferido para tarefas simples, Sol para implementação e Astra para trabalho crítico, quando disponíveis. A escolha manual de modelo é respeitada. O modo automático usa revisão automática para pedidos de aprovação; leitura e edição limitadas mantêm o sandbox sem depender de confirmação humana no terminal não interativo. Uma rejeição de aprovação é reportada como tal.

No painel **IAs** da Central, cada uma tem um botão de *Instalar* ou *Conectar*. Depois do login ela aparece sozinha. Se o programa estiver num lugar fora do padrão, aponte o caminho em `apotheosys.claudePath`, `apotheosys.path` (agy) ou `apotheosys.codexPath`.

---

## Primeiros passos

Na primeira vez abre um passo a passo. Em resumo:

1. **Abra o chat**: `Ctrl+Alt+G`, ou a aba **Apotheosys** na barra lateral.
2. **Escolha quem orquestra**, embaixo do campo de mensagem. O padrão é **Apotheosys (todas as IAs)**, o modo unificado. Para fixar uma IA, escolha um modelo específico.
3. **Escolha a autonomia**, ao lado:

   | Nível | O que a IA faz sem perguntar |
   |---|---|
   | Pedir tudo | só lê; pergunta antes de cada edição e comando |
   | Editar sem pedir | edita arquivos; comandos e navegador pedem confirmação |
   | Quase tudo | edita e roda comandos; pede só o que é arriscado |
   | Acesso total | dispensa as confirmações da IDE e respeita as permissões do provedor e do sistema |

4. **Peça.** Por exemplo: *"implemente o login com Google e escreva os testes"* ou *"@browser me mostra onde configurar o CORS do bucket fotos-prod na AWS"*.

---

## Como usar

### Chat

- `@` chama uma IA, um agente ou uma skill pelo nome. `@claude`, `@gemini` e `@gpt` forçam aquela IA só neste pedido.
- **Ctrl+V** ou arrastar cola imagens (PNG, JPEG, WebP, GIF).
- O arquivo aberto (ou a seleção) vai junto; dá para desligar no chip.
- **Fila e redirecionar:** mande mensagens enquanto a IA trabalha para enfileirar, ou clique em **Redirecionar agora** para mudar o rumo sem esperar.
- **`Ctx %`** mostra quanto do contexto está ocupado e o que entrou no último turno (regras, memórias, skills). A conversa pode ser compactada em 1 clique.
- Cada conversa é salva sozinha. Ao reabrir, ela volta e a IA retoma a própria sessão.

### Comandos `/`

| Comando | O que faz |
|---|---|
| `/nova` | conversa nova |
| `/conversas` | lista de conversas salvas, com busca |
| `/regra <texto>` · `/regra-global <texto>` | cria uma regra (validada por IA) para o projeto ou para todos |
| `/regras` | gerenciador de regras |
| `/lembrar <texto>` · `/lembrar-global <texto>` | guarda uma memória |
| `/memoria [termo]` · `/memorias` | busca ou abre as memórias |
| `/skill <descrição>` · `/skills` | cria ou abre skills (`SKILL.md`) |
| `/exportar` | exporta a conversa em Markdown |
| `/config` | configurações no chat |
| `/uso` | uso, contexto e limites das assinaturas |

### Modo unificado e roteamento

O roteador classifica cada pedido em três faixas:

| Faixa | Exemplos | Vai para (padrão) |
|---|---|---|
| **rápida** | "onde está...", "resuma", "explique", "liste" | Gemini Flash, depois Claude Haiku |
| **construção** | "implemente", "corrija", "refatore", "escreva os testes" | Claude Sonnet, depois GPT, depois Gemini Pro |
| **crítica** | "revise o diff", "arquitetura", "decida entre..." | Claude Opus (esforço alto), depois GPT |

Respostas curtas ("sim", "pode fazer") continuam na faixa anterior. A escolha também pesa a cota que sobra em cada assinatura e o que vem dando certo no seu uso. Dá para dar mais peso a uma IA em `apotheosys.unified.weightGemini` / `weightClaude` / `weightGpt`.

### Agentes, abas e worktrees

- Cada aba de chat é uma conversa independente, com o próprio contexto (`Apotheosys: Nova aba de conversa`).
- O orquestrador cria agentes para partes do pedido e mostra a **árvore de agentes**. Clique num agente para ver o que ele recebeu e devolveu.
- Os agentes do projeto (`.claude/agents`) também entram.
- Com worktrees git, cada agente trabalha numa cópia isolada. Uma barra acima do campo mostra o diff e deixa aplicar ou descartar.

### Navegador

Comece o pedido com **@browser**. Onde as páginas abrem é configurável (`apotheosys.browser.target`):

- `ide`: abas do navegador integrado (na Apotheosys IDE);
- `chrome`: o seu Chrome, com os seus logins;
- `chrome-isolado`: um Chrome separado com perfil próprio.

O que a IA consegue fazer:

- **ler e agir:** abrir, clicar, digitar, rolar, tirar print, esperar algo aparecer;
- **enviar arquivos:** anexa o `.aab`/`.apk` no Play Console ou um `.zip` na AWS, mesmo quando o campo fica escondido atrás de um botão;
- **guiar:** destaca o campo com uma borda e um balão ("Cole aqui a Access Key") em vez de fazer sozinha;
- **passar a vez:** por padrão, em senha, 2FA, chave secreta, captcha ou pagamento, aparece no topo da página uma faixa com o que fazer e o botão **Pronto, pode continuar**.

Em **Configurações do chat → Acesso → Credenciais**, a opção **Permitir credenciais fornecidas no chat** (`apotheosys.security.allowChatCredentials`, desligada por padrão) permite que a IA use a conta/senha/chave que você fornecer para entrar no serviço e executar a demanda autorizados, sem exigir cadastro no cofre. A permissão é enviada também aos agentes e às ferramentas do navegador, inclusive ao retomar sessões. Ao desligar, a autorização é revogada nos pedidos seguintes. Se houver um turno ativo, a configuração das ferramentas será aplicada ao fim dele.

Com essa opção, os valores entram no contexto enviado ao provedor de IA e podem permanecer no histórico do chat. A IA é instruída a não publicar nem repetir credenciais ou guardá-las em memória, regras e código. O cofre continua disponível; a opção não substitui as políticas próprias do modelo nem as regras de confirmação de outras ações.

Antes de publicar uma versão para usuários finais, pagar, enviar mensagens ou apagar recursos, ela pede confirmação.

### Desfazer, verificar e revisar

- **Desfazer turno** aparece no rodapé quando um turno edita arquivos.
- **Verificar antes de entregar** (`apotheosys.verify.enabled`) roda os testes e o lint do projeto e corrige em até `apotheosys.verify.maxCycles` ciclos.
- **Git Graph** (`Apotheosys: Abrir Git Graph`) mostra a linha de commits, branches e o diff de cada commit.

### Regras, memória, skills e ferramentas

- **Regras:** texto livre, validado por IA antes de entrar. Têm prioridade e categorias, detecção de conflitos, modelos prontos e importação e exportação.
- **Memória:** as memórias que batem com a mensagem vão junto, e o orquestrador busca e guarda sozinho o que vale lembrar.
- **Skills:** formato `SKILL.md` do Claude Code. A IA recebe só a lista e carrega a skill quando precisa.
- **Ferramentas e MCPs:** aprove ferramentas e servidores MCP próprios na aba **Ferramentas**.

Regras e memórias de projeto ficam em `.apotheosys/` dentro do projeto. Dá para versionar e o time inteiro usar as mesmas.

### Segredos

As IAs nunca recebem o valor de uma chave:

- Ao precisar de uma, elas pedem pelo **cofre**: você digita num campo seguro.
- Comandos usam o segredo por referência (`secret:NOME`), e a saída volta com o valor apagado.

### Gasto e limites

- **Limites das assinaturas** vêm do próprio `/usage` de cada IA, sem gastar tokens (`/uso` ou a Central).
- **Alerta de conversa cara** (`apotheosys.spend.alertTokens`) e **compactação automática** (`apotheosys.compact.*`).
- **`Apotheosys: Relatório de gasto`** compara dois períodos e mostra:
  - tokens por pedido e quanto veio do cache;
  - gasto por IA;
  - as conversas mais caras e os arquivos mais relidos.

### Modelos e esforços permitidos

Abra **Modelos permitidos** na Central ou na paleta de comandos. Ative a trava do provedor, marque os modelos e os esforços que quer permitir e clique em **Salvar limites**. A primeira ativação deixa a lista vazia. Você pode, por exemplo, permitir Luna em `xhigh`/`max` e Sol em `low`/`medium`, deixando Astra desmarcado. Cada provedor tem sua própria lista. Claude e GPT oferecidos pelo Antigravity ficam no catálogo dessa conexão.

**Atualizar catálogo** consulta novamente a conexão. A tela mostra somente os modelos e níveis registrados; Claude e provedores sem descoberta dinâmica usam a lista conhecida pela extensão. Se o catálogo não informar esforço, a tela explica isso em vez de oferecer níveis inventados. Quando os limites estão ativos, modelos novos começam bloqueados e um modelo sem nenhum esforço marcado fica indisponível.

A IDE e a extensão do VS Code usam a mesma trava do usuário, guardada em `~/.apotheosys/model-policy.json`. Na primeira abertura de cada instalação, as regras existentes em `apotheosys.models.policy` são importadas. Quando duas listas antigas restringem o mesmo provedor, só ficam permitidas as combinações aceitas em ambas. A trava vale para o seletor, o roteamento, as trocas de modelo, as pontes e as tarefas internas. Se a lista de um provedor ficar vazia, ele fica indisponível. Alterações salvas durante uma execução entram em vigor no próximo turno.

Com limites ativos, o Apotheosys oferece a ponte da própria IA e usa suas chamadas validadas para dividir o trabalho. Os lançadores nativos de subagentes desse provedor são desabilitados nas execuções controladas para evitar uma escolha interna fora da lista. A restrição se aplica ao fluxo do Apotheosys; não é uma política global para outros aplicativos, ferramentas externas ou CLIs iniciados fora dele.

### Atalhos

| Atalho | O que faz |
|---|---|
| `Ctrl+Alt+G` | abre o chat |
| `Ctrl+Shift+Alt+G` | abre o chat numa aba do editor |
| `Ctrl+Alt+K` | edita o código selecionado com IA (inline) |

No menu de contexto do editor também estão **Explicar seleção**, **Refatorar seleção** e **Corrigir erro no cursor**.

---

## Configurações principais

Tudo em **Configurações → Apotheosys** (`apotheosys.*`) ou pela engrenagem no chat.

| Configuração | Padrão | O que faz |
|---|---|---|
| `apotheosys.unified.balance` | `true` | divide o gasto entre as IAs pela cota que sobra |
| `apotheosys.unified.weightGemini` / `weightClaude` / `weightGpt` | `1` | peso de cada IA no modo unificado |
| `apotheosys.routing.smart` | `true` | roteamento por faixa (rápida, construção, crítica) |
| `apotheosys.limits.autoSwitch` | `true` | troca de IA quando a cota acaba |
| `apotheosys.limits.notify` | `true` | notificação quando uma IA fica sem cota |
| `apotheosys.verify.enabled` | `true` | verifica (testes, lint) antes de entregar |
| `apotheosys.checkpoints.enabled` | `true` | checkpoint para desfazer cada turno |
| `apotheosys.compact.auto` | `true` | compacta a conversa sozinho quando cresce |
| `apotheosys.spend.alertTokens` | `20000000` | avisa a cada N tokens processados numa conversa |
| `apotheosys.browser.enabled` | `true` | deixa as IAs usarem o navegador |
| `apotheosys.browser.target` | `ide` | onde o navegador abre (`ide`, `chrome`, `chrome-isolado`) |
| `apotheosys.updates.check` | `true` | avisa quando sai versão nova |

---

## Privacidade e segurança

- **Roda na sua máquina.** O Apotheosys conversa com as CLIs oficiais (Claude Code, Antigravity, Codex) com o seu login. Não há servidor do Apotheosys no meio, e nada é enviado para outro lugar.
- **As conversas ficam no seu computador**, na pasta de dados da extensão. O **diagnóstico** (`Apotheosys: Gerar diagnóstico`) apaga e-mails, a pasta do usuário e tokens antes de mostrar o resultado.
- **Autonomia sob controle.**
  - Em pastas não confiáveis, os agentes só leem.
  - No modo "pedir tudo", toda edição e comando passa por você.
  - Os servidores de ferramentas respeitam o nível escolhido, até no navegador.
- **O controle da IDE** (Apotheosys IDE) usa um servidor local em `127.0.0.1`, com um token gerado a cada abertura e guardado com permissão só do seu usuário.
- **A única consulta externa do próprio Apotheosys** é a checagem de versão nova, uma vez por dia, na API pública do GitHub. Desligue com `apotheosys.updates.check: false`.

---

## Atualizações

- Uma vez por dia, o Apotheosys confere a última release **publicada** deste repositório.
- Quando sai uma versão nova, o aviso traz o botão **Baixar**, com o arquivo certo para você: o instalador do Windows, o tarball do Linux ou o `.vsix` se você usa a extensão no VS Code.
- Depois de atualizar, ele mostra uma vez o que mudou. Para ver de novo, use **Apotheosys: O que há de novo**.
- Para conferir na hora, use **Apotheosys: Procurar versão nova**.

---

## Desenvolvimento

### Estrutura

| Pasta | O que tem |
|---|---|
| `extension.js` | ativação, o provider do chat (sessões, turnos, failover, checkpoints, compactação) |
| `engines/` | uma engine por IA (`claude.js`, `gemini.js`, `codex.js`) e o modo unificado (`unified.js`, roteador) |
| `orchestrator/` | o prompt do orquestrador |
| `mcp/` | servidores MCP: pontes `ask_*` entre IAs, navegador (`browser-server.mjs`), controle da IDE, memória e ferramentas |
| `media/` | as webviews (chat, Central, painéis) |
| `test/` | testes (`node:test`), sem dependências |
| `ide/` | a Apotheosys IDE: patches e contribuições sobre o Code-OSS (`ide/src`) e os scripts de build (`ide/scripts`) |
| `docs/` | [arquitetura](docs/ARQUITETURA.md) e [como lançar uma versão](docs/RELEASE.md) |

A extensão não tem dependências de npm: é só Node e a API do VS Code.

### Rodar a extensão em desenvolvimento

1. Abra esta pasta no VS Code.
2. Aperte **F5**, que abre uma janela com a extensão carregada.
3. Para empacotar: `npx @vscode/vsce package --no-dependencies`.

### Testes

```bash
node test/run.js                       # suíte inteira (Windows e Linux, também no CI)
node test/integration/run.js           # abre a IDE de verdade e testa a interface
node test/integration/run.js --prompt  # idem, mandando um prompt real pelo chat (gasta um pouco de cota)
```

### Compilar a Apotheosys IDE

Precisa de Node na versão que o Code-OSS pede, Python e as ferramentas de compilação do sistema. O `check-env` confere tudo:

```bash
node ide/scripts/check-env.mjs         # confere o ambiente
node ide/scripts/clone-vscode.mjs      # baixa o Code-OSS em ide/vscode (uma vez)
node ide/scripts/build.mjs             # build completo
node ide/scripts/refresh.mjs           # atualização rápida do pacote depois de mudar a extensão
node ide/scripts/refresh.mjs --installer          # + instalador do Windows (ide/dist)
node ide/scripts/installer-linux.mjs --skip-build # tarball do Linux (ide/dist)
```

Detalhes em [ide/README.md](ide/README.md).

---

## Publicar uma versão

O passo a passo completo está em [docs/RELEASE.md](docs/RELEASE.md):

1. Atualize a versão e o CHANGELOG.
2. Compile os instaladores.
3. Envie a tag. O GitHub Actions cria o rascunho da release.
4. `node ide/scripts/publish-release.mjs --publish` sobe os instaladores e publica.
