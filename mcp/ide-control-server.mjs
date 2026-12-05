import { serve, text, accessLevel, readNativeBridgeFile, withOwnWindow } from "./lib/server.mjs";

const RPC_TIMEOUT_MS = 30000;

const READ_ONLY_TOOLS = new Set([
  "ide_state",
  "ide_editor_read",
  "ide_diagnostics",
  "ide_symbols",
  "ide_terminal_list",
  "ide_config_get",
]);

const EXTENSION_FIRST = new Set(["ide_terminal_create", "ide_terminal_run"]);

const CONDITIONAL_READ_TOOLS = new Set([
  "ide_debug_breakpoints",
  "ide_command",
  "ide_theme",
  "ide_window",
]);

const ALL_TOOLS = [
  {
    name: "ide_state",
    description:
      "Lê o estado completo atual da IDE: pastas do workspace, grupos e abas abertas, editor ativo com cursor e seleção, resumo de diagnósticos, terminais, debug e tema.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ide_layout",
    description:
      "Controla o layout da IDE (sidebar, auxiliarybar, panel, statusbar, activitybar, minimap, zen, centered, fullscreen, maximizePanel, closeEditors, splitEditor, sidebarPosition, panelPosition ou viewId).",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          enum: [
            "sidebar",
            "auxiliarybar",
            "panel",
            "statusbar",
            "activitybar",
            "minimap",
            "zen",
            "centered",
            "fullscreen",
            "maximizePanel",
            "closeEditors",
            "splitEditor",
            "sidebarPosition",
            "panelPosition",
            "viewId",
          ],
          description: "Parte da interface da IDE a controlar.",
        },
        action: {
          type: "string",
          enum: ["toggle", "show", "hide", "left", "right", "bottom"],
          description: "Ação a aplicar na parte selecionada.",
        },
        viewId: { type: "string", description: "ID de uma view específica para focar (quando target for viewId)." },
      },
    },
  },
  {
    name: "ide_editor_open",
    description: "Abre um arquivo no editor da IDE, opcionalmente posicionando em linha/coluna e coluna de visualização específicas.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Caminho do arquivo (relativo ao workspace ou absoluto)." },
        line: { type: "number", description: "Linha inicial (1-based)." },
        endLine: { type: "number", description: "Linha final opcional (1-based)." },
        column: { type: "number", description: "Coluna inicial (1-based)." },
        viewColumn: { type: "string", enum: ["active", "beside", "one", "two", "three"], description: "Coluna onde abrir o editor." },
        preview: { type: "boolean", description: "true para abrir como aba de prévia." },
      },
      required: ["path"],
    },
  },
  {
    name: "ide_editor_read",
    description: "Lê o buffer vivo de um documento aberto na IDE (incluindo alterações não salvas) ou abre um arquivo do disco, com seleção atual quando ativo.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Caminho do arquivo (omite para ler o editor ativo)." },
        startLine: { type: "number", description: "Linha inicial (1-based)." },
        endLine: { type: "number", description: "Linha final (1-based)." },
      },
    },
  },
  {
    name: "ide_editor_edit",
    description: "Aplica edições atômicas no editor via WorkspaceEdit com destaque temporário das linhas alteradas e salvamento opcional.",
    inputSchema: {
      type: "object",
      properties: {
        edits: {
          type: "array",
          description: "Lista de edições a aplicar atomicamente.",
          items: {
            type: "object",
            properties: {
              path: { type: "string", description: "Caminho do arquivo (omite para editar o editor ativo)." },
              startLine: { type: "number", description: "Linha inicial (1-based)." },
              startCol: { type: "number", description: "Coluna inicial (1-based)." },
              endLine: { type: "number", description: "Linha final (1-based)." },
              endCol: { type: "number", description: "Coluna final (1-based)." },
              newText: { type: "string", description: "Novo texto a inserir/substituir." },
              replaceAll: { type: "boolean", description: "true para substituir todo o conteúdo do arquivo." },
            },
            required: ["newText"],
          },
        },
        save: { type: "boolean", description: "true para salvar os arquivos após aplicar as edições." },
      },
      required: ["edits"],
    },
  },
  {
    name: "ide_editor_diff",
    description: "Abre um diff nativo lado a lado comparando dois arquivos ou um arquivo atual contra um texto proposto.",
    inputSchema: {
      type: "object",
      properties: {
        leftPath: { type: "string", description: "Arquivo da esquerda (quando comparando dois arquivos)." },
        rightPath: { type: "string", description: "Arquivo da direita (quando comparando dois arquivos)." },
        path: { type: "string", description: "Arquivo atual a comparar contra proposedText." },
        proposedText: { type: "string", description: "Conteúdo proposto para comparação em diff." },
        title: { type: "string", description: "Título opcional da aba de diff." },
      },
    },
  },
  {
    name: "ide_editor_close",
    description: "Fecha uma aba específica por caminho, a aba ativa ou todas as abas abertas.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Caminho do arquivo cuja aba deve ser fechada." },
        active: { type: "boolean", description: "true para fechar a aba ativa." },
        all: { type: "boolean", description: "true para fechar todas as abas." },
      },
    },
  },
  {
    name: "ide_diagnostics",
    description: "Lê erros, avisos, informações e dicas dos provedores de linguagem da IDE (até 100 itens).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Filtra diagnósticos de um arquivo específico." },
        severity: { type: "string", enum: ["error", "warning", "info", "hint"], description: "Filtra por severidade." },
      },
    },
  },
  {
    name: "ide_symbols",
    description: "Lista símbolos de um arquivo (funções, classes, métodos) ou busca símbolos em todo o workspace.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Caminho do arquivo para símbolos do documento." },
        query: { type: "string", description: "Texto para buscar símbolos no workspace inteiro." },
      },
    },
  },
  {
    name: "ide_terminal_create",
    description: "Cria um novo terminal integrado na IDE com nome, diretório e comando opcional.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nome do terminal." },
        cwd: { type: "string", description: "Diretório de trabalho inicial." },
        show: { type: "boolean", description: "true para exibir o terminal. Padrão: roda escondido, sem abrir o painel." },
        command: { type: "string", description: "Comando opcional para executar ao criar." },
      },
    },
  },
  {
    name: "ide_terminal_run",
    description: "Executa um comando em um terminal integrado, capturando a saída quando shellIntegration estiver disponível.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "Comando a executar no terminal." },
        name: { type: "string", description: "Nome do terminal alvo (padrão: o terminal escondido \"Apotheosys\")." },
        cwd: { type: "string", description: "Diretório caso um novo terminal precise ser criado." },
        show: { type: "boolean", description: "true para exibir o terminal. Padrão: roda escondido, sem abrir o painel nem usar o terminal do usuário." },
        timeoutMs: { type: "number", description: "Tempo máximo em milissegundos para captura (padrão 30000)." },
      },
      required: ["command"],
    },
  },
  {
    name: "ide_terminal_list",
    description: "Lista os terminais integrados ativos na IDE.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ide_terminal_kill",
    description: "Encerra um terminal integrado pelo nome.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nome do terminal a encerrar." },
      },
      required: ["name"],
    },
  },
  {
    name: "ide_debug_start",
    description: "Inicia uma sessão de depuração na IDE por nome de configuração do launch.json ou objeto de configuração.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nome da configuração de debug." },
        configuration: { type: "object", description: "Objeto de configuração de debug completo." },
        folder: { type: "string", description: "Pasta do workspace opcional." },
      },
    },
  },
  {
    name: "ide_debug_stop",
    description: "Encerra a sessão de depuração ativa na IDE.",
    inputSchema: {
      type: "object",
      properties: {
        sessionId: { type: "string", description: "ID opcional da sessão de debug." },
      },
    },
  },
  {
    name: "ide_debug_breakpoints",
    description: "Lista, adiciona, remove ou limpa breakpoints de depuração na IDE.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "remove", "clear"], description: "Operação sobre os breakpoints." },
        path: { type: "string", description: "Caminho do arquivo (para add ou remove)." },
        line: { type: "number", description: "Linha 1-based (para add ou remove)." },
        condition: { type: "string", description: "Expressão condicional opcional do breakpoint." },
      },
    },
  },
  {
    name: "ide_command",
    description: "Lista comandos disponíveis da IDE (list: true) ou executa qualquer comando da paleta da IDE.",
    inputSchema: {
      type: "object",
      properties: {
        list: { type: "boolean", description: "true para apenas listar comandos disponíveis." },
        filter: { type: "string", description: "Filtro de texto ao listar comandos." },
        command: { type: "string", description: "ID do comando a executar." },
        args: { type: "array", items: { type: "string" }, description: "Argumentos opcionais do comando." },
      },
    },
  },
  {
    name: "ide_config_get",
    description: "Lê uma configuração da IDE por seção e chave.",
    inputSchema: {
      type: "object",
      properties: {
        section: { type: "string", description: "Seção de configuração (ex.: editor, workbench)." },
        key: { type: "string", description: "Chave dentro da seção." },
      },
    },
  },
  {
    name: "ide_config_set",
    description: "Altera uma configuração da IDE no escopo do usuário ou do workspace.",
    inputSchema: {
      type: "object",
      properties: {
        section: { type: "string", description: "Seção de configuração." },
        key: { type: "string", description: "Chave a atualizar." },
        value: {
          type: "string",
          description: 'Novo valor da configuração. Para boolean, número, array ou objeto, passe JSON válido (ex.: true, 14, ["a"], {"x":1}); textos simples são usados como string.',
        },
        target: { type: "string", enum: ["user", "workspace"], description: "Escopo da configuração (padrão user)." },
      },
      required: ["key", "value"],
    },
  },
  {
    name: "ide_theme",
    description: "Lê ou altera o tema de cores (workbench.colorTheme) e o tema de ícones (workbench.iconTheme) da IDE.",
    inputSchema: {
      type: "object",
      properties: {
        theme: { type: "string", description: "Nome do tema de cores a aplicar." },
        colorTheme: { type: "string", description: "Alias para o tema de cores." },
        iconTheme: { type: "string", description: "Nome do tema de ícones a aplicar." },
      },
    },
  },
  {
    name: "ide_notify",
    description: "Exibe uma notificação nativa na IDE (info, warning ou error).",
    inputSchema: {
      type: "object",
      properties: {
        level: { type: "string", enum: ["info", "warning", "error"], description: "Nível da notificação." },
        message: { type: "string", description: "Texto da notificação." },
      },
      required: ["message"],
    },
  },
  {
    name: "ide_window",
    description: "Obtém informações da janela da IDE ou executa controles de janela (info, reload, newWindow, closeWindow, zoomIn, zoomOut, zoomReset, fullscreen, devtools).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "Ação de janela (padrão info)." },
        bounds: { type: "object", description: "Dimensões opcionais suportadas pela ponte nativa da Apotheosys IDE." },
      },
    },
  },
];

const CHAT_CREDENTIALS = process.env.APO_CHAT_CREDENTIALS === "1";
const SECRET_NOTE = CHAT_CREDENTIALS
  ? "Para segredos do cofre, você só vê nomes e os valores são injetados no processo filho. Credenciais fornecidas pelo usuário no chat podem ser usadas no destino e na tarefa autorizados, sem exigir cadastro no cofre. Não repita os valores em respostas, relatórios ou memória."
  : "Você NUNCA vê valores de segredos, apenas nomes. Valores são injetados só no processo filho e qualquer valor que apareça na saída é trocado por ***NOME***.";

const SECRET_ENV_PROP = {
  type: "object",
  description: "Mapa VARIAVEL_DE_AMBIENTE -> NOME_DO_SEGREDO do cofre (chaves e valores string). O valor é injetado no ambiente do processo e você nunca o vê.",
};

function execProperties(extra) {
  return {
    args: { type: "array", items: { type: "string" }, description: "Argumentos. Aceitam {{secret:NOME}}, resolvido só no processo filho." },
    cwd: { type: "string", description: "Diretório de trabalho (padrão: raiz do workspace)." },
    secretEnv: SECRET_ENV_PROP,
    env: { type: "object", description: CHAT_CREDENTIALS ? "Variáveis de ambiente como mapa chave/valor. Pode receber credenciais fornecidas pelo usuário para uso autorizado, sem gravar no cofre; prefira env ou stdin a argumentos literais." : "Variáveis de ambiente literais adicionais como mapa chave/valor string (não use para segredos)." },
    timeoutMs: { type: "number", description: "Tempo máximo em milissegundos (padrão 60000, máximo 600000)." },
    input: { type: "string", description: "Texto enviado ao stdin. Aceita {{secret:NOME}}." },
    ...extra,
  };
}

function shortcutTool(name, label) {
  return {
    name,
    description: `Executa o ${label} com acesso total e segredos do cofre. ${SECRET_NOTE} Passe só os argumentos, sem o nome do programa. Use secretEnv para injetar credenciais (ex.: {"AWS_ACCESS_KEY_ID":"AWS_KEY"}).`,
    inputSchema: { type: "object", properties: execProperties({}), required: ["args"] },
  };
}

const VAULT_TOOLS = [
  {
    name: "vault_list",
    description: `Lista os segredos do cofre (apenas nome, descrição e data). ${SECRET_NOTE}`,
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "vault_request",
    description: `Pede ao usuário que digite um segredo (campo de senha na IDE) e o guarda no cofre com o nome dado. ${SECRET_NOTE} O retorno diz só se foi salvo.`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Nome do segredo: A-Z, 0-9 e sublinhado (ex.: AWS_SECRET_KEY)." },
        description: { type: "string", description: "Para que serve o segredo, mostrado ao usuário." },
      },
      required: ["name"],
    },
  },
  {
    name: "vault_delete",
    description: `Remove um segredo do cofre pelo nome. ${SECRET_NOTE}`,
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Nome do segredo a remover." } },
      required: ["name"],
    },
  },
  {
    name: "secure_exec",
    description: `Executa qualquer comando (terminal, processos, docker, aws, kubectl, git, gh, etc.) fora do terminal do usuário, com segredos do cofre injetados. ${SECRET_NOTE} Saída (stdout, stderr) vem redigida e limitada. Sem shell, passe o programa em command e os parâmetros em args. Com shell (default, powershell, pwsh, cmd, bash, sh), command é uma linha de comando e {{secret:NOME}} vira referência de variável do shell.`,
    inputSchema: {
      type: "object",
      properties: execProperties({
        command: { type: "string", description: "Programa a executar (ou linha de comando quando shell estiver ativo)." },
        shell: {
          type: "string",
          enum: ["default", "powershell", "pwsh", "cmd", "bash", "sh"],
          description: "Shell opcional: default (padrão do sistema), powershell, pwsh, cmd, bash ou sh. Omita para executar sem shell.",
        },
      }),
      required: ["command"],
    },
  },
  shortcutTool("docker", "docker"),
  shortcutTool("aws", "aws CLI"),
  shortcutTool("kubectl", "kubectl"),
  shortcutTool("git", "git"),
  shortcutTool("gh", "GitHub CLI (gh)"),
  {
    name: "ui_panels_list",
    description: "Lista os painéis de UI que a IA criou na Apotheosys.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "ui_panel_upsert",
    description: "Cria ou atualiza um painel de UI da Apotheosys. Nunca coloque valores de segredos no conteúdo do painel.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Identificador estável do painel." },
        title: { type: "string", description: "Título exibido." },
        panel: { type: "object", description: "Definição completa do painel (campos aceitos pelo registro de UI)." },
      },
      required: ["id"],
    },
  },
  {
    name: "ui_panel_remove",
    description: "Remove um painel de UI pelo id.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Id do painel." } }, required: ["id"] },
  },
  {
    name: "ui_panel_open",
    description: "Abre um painel de UI pelo id.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Id do painel." } }, required: ["id"] },
  },
  {
    name: "ide_native",
    description: "Repassa uma ação genérica para a ponte nativa da Apotheosys IDE (ações sem ferramenta própria). Informe action e params. " + (CHAT_CREDENTIALS ? "Credenciais fornecidas pelo usuário podem ser usadas somente no login e no destino autorizados; não repita os valores na saída." : "Não use para segredos."),
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "Nome da ação da ponte nativa." },
        params: { type: "object", description: "Parâmetros da ação." },
      },
      required: ["action"],
    },
  },
];

ALL_TOOLS.push(...VAULT_TOOLS);

const SHORTCUT_COMMANDS = new Set(["docker", "aws", "kubectl", "git", "gh"]);
const EXTENSION_ONLY_ACTIONS = new Set(["secret.list", "secret.request", "secret.delete", "exec.secure", "ui.list", "ui.upsertPanel", "ui.removePanel", "ui.openPanel"]);
const USER_PROMPT_TIMEOUT_MS = 10 * 60 * 1000;

function discoverBridges() {
  const candidates = [];
  if (process.env.APO_IDE_NATIVE_URL && process.env.APO_IDE_NATIVE_TOKEN) {
    candidates.push({
      url: String(process.env.APO_IDE_NATIVE_URL),
      token: String(process.env.APO_IDE_NATIVE_TOKEN),
      kind: "native",
    });
  } else if (process.env.APO_IDE_NATIVE !== "0") {
    const fromFile = readNativeBridgeFile();
    if (fromFile) candidates.push(fromFile);
  }
  if (process.env.APO_IDE_URL && process.env.APO_IDE_TOKEN) {
    candidates.push({
      url: String(process.env.APO_IDE_URL),
      token: String(process.env.APO_IDE_TOKEN),
      kind: "extension",
    });
  }
  return candidates;
}

function isAllowedInPlan(name, args) {
  if (READ_ONLY_TOOLS.has(name)) return true;
  const a = args && typeof args === "object" ? args : {};
  if (name === "ide_debug_breakpoints") return !a.action || a.action === "list";
  if (name === "ide_command") return a.list === true;
  if (name === "ide_theme") return !a.theme && !a.colorTheme && !a.iconTheme;
  if (name === "ide_window") return !a.action || a.action === "info";
  return false;
}

function toolList() {
  if (accessLevel() === "plan") {
    return ALL_TOOLS.filter((t) => READ_ONLY_TOOLS.has(t.name) || CONDITIONAL_READ_TOOLS.has(t.name));
  }
  return ALL_TOOLS;
}

async function rpcCall(bridge, action, params, timeoutMs) {
  params = withOwnWindow(bridge, action, params);
  const endpoint = `${bridge.url.replace(/\/+$/, "")}/rpc`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${bridge.token}`,
    },
    body: JSON.stringify({ action, params }),
    signal: AbortSignal.timeout(timeoutMs || RPC_TIMEOUT_MS),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok || !payload || payload.ok === false) {
    const message = (payload && payload.error) || `Falha HTTP ${res.status} na ponte da IDE.`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return payload.result;
}

function secretEnvToEnv(args) {
  const env = {};
  const literal = args.env && typeof args.env === "object" && !Array.isArray(args.env) ? args.env : {};
  for (const key of Object.keys(literal)) env[key] = String(literal[key]);
  const secret = args.secretEnv && typeof args.secretEnv === "object" && !Array.isArray(args.secretEnv) ? args.secretEnv : {};
  for (const key of Object.keys(secret)) env[key] = `secret:${String(secret[key]).replace(/^secret:/, "")}`;
  return env;
}

function execParams(args, command, shell) {
  const out = { command, args: Array.isArray(args.args) ? args.args : [], env: secretEnvToEnv(args) };
  if (args.cwd) out.cwd = args.cwd;
  if (args.timeoutMs) out.timeoutMs = args.timeoutMs;
  if (args.input !== undefined) out.input = args.input;
  if (shell) out.shell = shell;
  return out;
}

function execTimeout(a) {
  const n = Number(a.timeoutMs);
  const base = Number.isFinite(n) && n > 0 ? Math.min(600000, n) : 60000;
  return base + 15000;
}

function parseConfigValue(v) {
  if (typeof v !== "string") return v;
  const trimmed = v.trim();
  if (!trimmed) return v;
  if (trimmed === "true" || trimmed === "false" || trimmed === "null") return JSON.parse(trimmed);
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) return Number(trimmed);
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return v;
    }
  }
  return v;
}

function resolveRequest(name, args) {
  const a = args && typeof args === "object" ? args : {};
  switch (name) {
    case "ide_config_set":
      return { action: name, params: { ...a, value: parseConfigValue(a.value) } };
    case "vault_list":
      return { action: "secret.list", params: {}, extensionOnly: true };
    case "vault_request":
      return { action: "secret.request", params: { name: a.name, description: a.description }, extensionOnly: true, timeoutMs: USER_PROMPT_TIMEOUT_MS };
    case "vault_delete":
      return { action: "secret.delete", params: { name: a.name }, extensionOnly: true };
    case "secure_exec":
      return { action: "exec.secure", params: execParams(a, a.command, a.shell), extensionOnly: true, timeoutMs: execTimeout(a) };
    case "ui_panels_list":
      return { action: "ui.list", params: {}, extensionOnly: true };
    case "ui_panel_upsert": {
      const panel = a.panel && typeof a.panel === "object" ? a.panel : {};
      return { action: "ui.upsertPanel", params: { ...panel, id: a.id, ...(a.title ? { title: a.title } : {}) }, extensionOnly: true };
    }
    case "ui_panel_remove":
      return { action: "ui.removePanel", params: { id: a.id }, extensionOnly: true };
    case "ui_panel_open":
      return { action: "ui.openPanel", params: { id: a.id }, extensionOnly: true };
    case "ide_native": {
      const action = String(a.action || "").trim();
      if (!action) throw new Error('Informe "action".');
      if (EXTENSION_ONLY_ACTIONS.has(action)) throw new Error(`A ação "${action}" não é da ponte nativa. Use a ferramenta própria.`);
      return { action, params: a.params && typeof a.params === "object" ? a.params : {}, nativeOnly: true };
    }
    default:
      if (SHORTCUT_COMMANDS.has(name)) return { action: "exec.secure", params: execParams(a, name, false), extensionOnly: true, timeoutMs: execTimeout(a) };
      return { action: name, params: a };
  }
}

async function call(name, args) {
  if (accessLevel() === "plan" && !isAllowedInPlan(name, args)) {
    return text(`Ação "${name}" bloqueada no modo somente planejamento (plan).`, true);
  }
  let req;
  try {
    req = resolveRequest(name, args);
  } catch (err) {
    return text(err.message, true);
  }
  let bridges = discoverBridges();
  if (EXTENSION_FIRST.has(name)) bridges = [...bridges.filter((b) => b.kind === "extension"), ...bridges.filter((b) => b.kind !== "extension")];
  if (req.extensionOnly) bridges = bridges.filter((b) => b.kind === "extension");
  if (req.nativeOnly) bridges = bridges.filter((b) => b.kind === "native");
  if (!bridges.length) {
    if (req.extensionOnly) return text("A ponte da extensão Apotheosys não está ativa. Cofre, execução segura e painéis só existem no VS Code com a extensão em execução.", true);
    if (req.nativeOnly) return text("A ponte nativa da Apotheosys IDE não está ativa.", true);
    return text("Nenhuma ponte de controle da IDE está ativa. Verifique se o Apotheosys está em execução no VS Code ou na Apotheosys IDE.", true);
  }
  let lastError = null;
  for (let i = 0; i < bridges.length; i++) {
    const bridge = bridges[i];
    try {
      const result = await rpcCall(bridge, req.action, req.params || {}, req.timeoutMs);
      return text(typeof result === "string" ? result : JSON.stringify(result, null, 2));
    } catch (err) {
      lastError = err;
      const canFallback = i + 1 < bridges.length && (err.status === 404 || /desconhecida|não suportada|fetch failed|ECONNREFUSED/i.test(String(err.message || "")));
      if (!canFallback) break;
    }
  }
  return text((lastError && lastError.message) || "Erro ao comunicar com a ponte da IDE.", true);
}

// conjunto enxuto (APO_TOOLSET=core, no Gemini e no GPT): as mais usadas + "ide_outras" para o resto
const CORE = ["ide_state", "ide_editor_open", "ide_editor_read", "ide_diagnostics", "ide_terminal_run", "ide_command", "secure_exec", "vault_list", "ide_notify"];

serve({ name: "apotheosys-ide", tools: toolList, maxConcurrent: 4, call, core: { names: CORE, dispatcher: "ide_outras" } });
