import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { serve, runChild, clampTimeout, text, accessLevel, proc, resolveCwd } from "./lib/server.mjs";

const require = createRequire(import.meta.url);
const http = require("node:http");
const { readFileSync } = require("node:fs");
const { MemoryStore, SkillsStore, RulesStore, MEMORY_TYPES, searchSkills } = require("../knowledge.js");
const { ToolStore, McpStore } = require("../toolsmith.js");
const { WorktreeManager } = require("../worktrees.js");
const aiCatalog = require("../ai-catalog.js");
const { Ledger } = require("../lib/ledger.js");
const { inspectProjectEnvironment } = require("../lib/project-environment.js");
const { IndexClient } = require("../lib/project-index/client.js");

const HERE = dirname(fileURLToPath(import.meta.url));
const CWD = process.env.APO_CWD || process.cwd();
const STORAGE = process.env.APO_STORAGE || CWD;
const HAS_PROJECT = process.env.APO_HAS_PROJECT !== "0";
const memory = new MemoryStore(STORAGE);
const skills = new SkillsStore();
const rules = new RulesStore(STORAGE);
const tools = new ToolStore(STORAGE);
const mcps = new McpStore(STORAGE);
const aiStore = new aiCatalog.AiConnectStore(STORAGE);
const worktrees = HAS_PROJECT && process.env.APO_CWD ? new WorktreeManager(CWD) : null;
const disabledSkills = new Set((process.env.APO_DISABLED_SKILLS || "").split("|").filter(Boolean));
const flag = (k) => process.env[k] !== "0";
const IDE_URL = process.env.APO_IDE_URL || "";
const IDE_TOKEN = process.env.APO_IDE_TOKEN || "";

function ideRpc(action, params) {
  return new Promise((resolve, reject) => {
    if (!IDE_URL || !IDE_TOKEN) return reject(new Error("Ponte local da IDE indisponível."));
    const u = new URL("/rpc", IDE_URL);
    const payload = JSON.stringify({ action, params: params || {} });
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: "POST",
        headers: {
          Authorization: `Bearer ${IDE_TOKEN}`,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: 5000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = { raw };
          }
          if (res.statusCode >= 200 && res.statusCode < 300 && parsed && parsed.ok !== false) {
            resolve(parsed.result !== undefined ? parsed.result : parsed);
          } else {
            reject(new Error((parsed && parsed.error) || `Erro HTTP ${res.statusCode}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Tempo esgotado na ponte da IDE.")));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

const ON = {
  memory: () => flag("APO_MEMORY"),
  autoSave: () => flag("APO_MEMORY") && flag("APO_MEMORY_AUTOSAVE"),
  skills: () => flag("APO_SKILLS"),
  self: () => flag("APO_SELF") && accessLevel() !== "plan",
  ai: () => flag("APO_SELF"),
  worktrees: () => Boolean(worktrees) && ["edits", "auto", "full"].includes(accessLevel()),
  projectHub: () => HAS_PROJECT && Boolean(IDE_URL) && Boolean(IDE_TOKEN),
  index: () => HAS_PROJECT && Boolean(process.env.APO_INDEX_DATA),
};

// índice interno: só conversa com o worker que a IDE já iniciou, nunca inicia outro
let indexClient = null;
async function searchIndex(query, limit) {
  indexClient ||= new IndexClient({ dataDir: process.env.APO_INDEX_DATA, spawnWorker: false });
  const result = await indexClient.call("search", { root: CWD, query, limit }, 4000);
  const hits = result?.results || [];
  if (!hits.length) {
    const state = result?.state && result.state !== "pronto" ? ` (estado do índice: ${result.state})` : "";
    return `Nenhum trecho do índice para essa consulta${state}. Siga com busca textual e ferramentas de arquivo.`;
  }
  const head = `Trechos do índice (worktree ${result.worktree}${result.semantic ? ", com busca semântica" : ""}). Abra o arquivo atual antes de editar ou de afirmar que um trecho continua igual.`;
  return [head, ...hits.map((h) => `- ${h.path}:${h.startLine}-${h.endLine} (${(h.via || []).join(", ")})\n${h.text.split("\n").map((l) => "  " + l).join("\n")}`)].join("\n");
}
const autoApprove = () => ["auto", "full"].includes(accessLevel());
const scopeOf = (s) => (s === "project" && HAS_PROJECT ? "project" : "global");

// Livro da conversa: a extensão grava em APO_LEDGER_POINTER qual conversa está aberta ({ dir, id })
function currentLedger() {
  const ptr = process.env.APO_LEDGER_POINTER;
  if (!ptr) return null;
  try {
    const p = JSON.parse(readFileSync(ptr, "utf8"));
    return p && p.dir && p.id ? new Ledger(p.dir, p.id) : null;
  } catch {
    return null;
  }
}

const LEDGER_TOOLS = [
  {
    name: "conversa_estado",
    description:
      "Estado vivo desta conversa: objetivos em andamento, decisões em vigor (com a entrada de onde vieram), regras do projeto e pendências. Comece por aqui quando o pedido depender do que já foi combinado.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "conversa_buscar",
    description:
      "Busca no Livro desta conversa (tudo o que o usuário pediu e o que foi feito, inclusive o que já saiu do seu contexto). Use quando o pedido for curto ou depender de algo dito antes, em vez de supor ou perguntar de novo. Devolve as entradas mais relevantes com resumo; leia o detalhe com conversa_ler.",
    inputSchema: {
      type: "object",
      properties: {
        consulta: { type: "string", description: "O que você procura (ex.: anúncios entre fases, versão 1.0.4, tutorial do trio)." },
        limite: { type: "number", description: "Máximo de entradas (padrão 5)." },
      },
      required: ["consulta"],
    },
  },
  {
    name: "conversa_ler",
    description: "Lê entradas do Livro desta conversa por número (pedido completo, resposta, arquivos e comandos). Ex.: de 40 a 42.",
    inputSchema: { type: "object", properties: { de: { type: "number" }, ate: { type: "number" } }, required: ["de"] },
  },
  {
    name: "conversa_arquivo",
    description: "Tudo o que esta conversa já fez e decidiu sobre um arquivo: entradas que o alteraram ou citaram e decisões que valem para ele. Use antes de mexer num arquivo que já foi trabalhado.",
    inputSchema: { type: "object", properties: { caminho: { type: "string", description: "Caminho ou nome do arquivo." } }, required: ["caminho"] },
  },
];

function toolList() {
  const out = [{
    name: "project_environment",
    description: "Identifica comandos no PATH e em diretórios comuns de instalação, ferramentas locais e ambientes Python de uma pasta liberada. Confirma pacotes pelos metadados do próprio ambiente. Use antes de rodar ou instalar ferramentas. A inspeção usa apenas o sistema de arquivos.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Pasta a inspecionar. Por padrão usa o projeto aberto. Caminhos relativos partem do projeto." },
        commands: { type: "array", items: { type: "string" }, maxItems: 80, description: "Nomes de comandos específicos, como libreoffice ou python3." },
        pythonPackages: { type: "array", items: { type: "string" }, maxItems: 80, description: "Distribuições a confirmar no ambiente, como pandas ou openpyxl." },
        listAll: { type: "boolean", description: "Lista os comandos executáveis no PATH por páginas e inclui os pacotes descobertos nos ambientes Python." },
        offset: { type: "integer", minimum: 0, description: "Posição da próxima página do PATH, conforme nextOffset." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  }];
  if (process.env.APO_LEDGER_POINTER) out.push(...LEDGER_TOOLS);
  if (ON.memory()) {
    out.push(
      {
        name: "memory_search",
        description:
          "Busca na memória de longo prazo do usuário (preferências, decisões, armadilhas, comandos, fatos dos projetos). Use antes de tarefas que dependam de algo que o usuário já disse ou decidiu.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string", description: "Palavras-chave do que você procura (siglas como ui, db, ts valem)." },
            tags: { type: "array", items: { type: "string" }, description: "Etiquetas exatas (veja memory_topics)." },
            types: { type: "array", items: { type: "string", enum: MEMORY_TYPES }, description: "Filtra por tipo." },
            limit: { type: "number", description: "Máximo de resultados (padrão 6)." },
          },
        },
      },
      { name: "memory_topics", description: "Lista as etiquetas da memória com a contagem de cada uma.", inputSchema: { type: "object", properties: {} } }
    );
    if (ON.autoSave())
      out.push({
        name: "memory_save",
        description:
          "Guarda algo durável na memória: preferência do usuário, decisão de arquitetura, armadilha que já custou tempo, comando útil, fato do projeto. NÃO guarde coisas temporárias da tarefa. Curta: até 300 caracteres no texto e 150 no contexto. scope 'global' vale para todos os projetos; 'project' só para este.",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string", description: "A memória, numa frase clara e autossuficiente." },
            tags: { type: "array", items: { type: "string" }, description: "2 a 6 etiquetas curtas, sem acento, com hífen." },
            context: { type: "string", description: "Em que situação essa memória vai ser útil." },
            scope: { type: "string", enum: ["global", "project"] },
            type: { type: "string", enum: MEMORY_TYPES, description: "preferencia, arquitetura, armadilha, comando ou fato." },
            confidence: { type: "number", description: "0 a 1: quão certo você está disso." },
          },
          required: ["text", "tags", "scope"],
        },
      });
  }
  if (ON.index())
    out.push({
      name: "projeto_buscar",
      description: "Busca no índice interno do projeto aberto (texto, símbolos, rotas e semântica). Devolve caminhos, linhas e recortes curtos. Use para localizar código durante a investigação; abra o arquivo atual antes de editar.",
      inputSchema: {
        type: "object",
        properties: {
          consulta: { type: "string", description: "Nomes exatos, símbolos, rotas ou a pergunta em linguagem natural." },
          limite: { type: "number", description: "Quantos trechos (1 a 12, padrão 6)." },
        },
        required: ["consulta"],
      },
    });
  if (ON.skills())
    out.push(
      {
        name: "skill_search",
        description: "Procura skills pelo nome e pela descrição. Devolve só nome e descrição; carregue a que se aplicar com skill_load.",
        inputSchema: { type: "object", properties: { consulta: { type: "string", description: "Palavras do assunto da tarefa." } }, required: ["consulta"] },
      },
      {
        name: "skill_load",
        description: "Carrega as instruções completas de uma skill indicada pela IDE ou achada com skill_search. Use quando a tarefa bater com a descrição da skill.",
        inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      }
    );
  if (ON.self()) {
    out.push(
      {
        name: "skill_save",
        description:
          "Cria ou melhora uma skill (instruções reutilizáveis em Markdown) para você mesmo e para os agentes. Use quando perceber um procedimento que vai se repetir, ou quando uma skill sua estiver errada ou incompleta. Só reescreve skills criadas pelo Apotheosys.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Nome curto com hífens, ex.: publicar-extensao." },
            description: { type: "string", description: "O QUE a skill faz e QUANDO usar, numa frase." },
            instructions: { type: "string", description: "Passo a passo em Markdown, direto e verificável." },
            scope: { type: "string", enum: ["global", "project"] },
            overwrite: { type: "boolean", description: "true para atualizar uma skill sua que já existe." },
          },
          required: ["name", "description", "instructions", "scope"],
        },
      },
      {
        name: "rule_add",
        description:
          "Adiciona uma regra de trabalho que você aprendeu (ex.: depois de uma correção do usuário). A regra fica marcada como criada pela IA, o usuário vê e pode desligar. Use com parcimônia: só para o que o usuário deixou claro que quer sempre.",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string", description: "A regra, no imperativo, curta e verificável." },
            reason: { type: "string", description: "Por que essa regra existe (o que o usuário disse ou corrigiu)." },
            scope: { type: "string", enum: ["global", "project"] },
            category: { type: "string" },
          },
          required: ["text", "reason", "scope"],
        },
      },
      {
        name: "tool_create",
        description:
          "Cria uma ferramenta em script (módulo ES do Node) para automatizar algo que você faz muito, deixando você mais rápido. O código precisa ter `export default async function (args, ctx) { ... return resultado }`. ctx tem cwd, path(p), read(p), write(p, data), exists(p), list(p) e exec(comando, args, {timeoutMs, input}). Depois rode com tool_run. Se o usuário não liberou acesso automático, ele aprova antes do primeiro uso.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Nome curto com hífens." },
            description: { type: "string", description: "O que a ferramenta faz e quais argumentos recebe." },
            code: { type: "string", description: "Código do módulo ES completo." },
            input_schema: { type: "object", description: "JSON Schema dos argumentos (opcional)." },
            scope: { type: "string", enum: ["global", "project"] },
          },
          required: ["name", "description", "code", "scope"],
        },
      },
      {
        name: "tool_list",
        description: "Lista as ferramentas em script que existem (suas e do usuário), com descrição e se já estão aprovadas.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "tool_run",
        description: "Roda uma ferramenta em script já aprovada, passando os argumentos em JSON.",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" }, args: { type: "object" }, timeout_seconds: { type: "number" } },
          required: ["name"],
        },
      },
      {
        name: "mcp_add",
        description:
          "Registra um servidor MCP (stdio) para dar ferramentas novas a você e aos agentes nas próximas conversas. Pode ser um servidor publicado (ex.: npx -y pacote) ou um script que você mesmo escreveu no projeto. O usuário aprova antes de ativar, a não ser que tenha liberado acesso automático.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            command: { type: "string", description: "Executável, ex.: npx, node, uvx." },
            args: { type: "array", items: { type: "string" } },
            env: { type: "object", description: "Variáveis de ambiente (nunca coloque segredos que você inventou)." },
            description: { type: "string" },
            scope: { type: "string", enum: ["global", "project"] },
          },
          required: ["name", "command", "description", "scope"],
        },
      },
      {
        name: "self_inventory",
        description: "Mostra tudo que você já criou para se aperfeiçoar: skills, regras da IA, ferramentas e MCPs, com status. Use antes de criar algo novo para não duplicar.",
        inputSchema: { type: "object", properties: {} },
      }
    );
  }
  if (ON.ai()) {
    const provider = { type: "string", description: "Id do provedor (veja ai_providers)." };
    out.push(
      { name: "ai_providers", description: "Lista os provedores de IA conectáveis (Claude, Gemini, Codex, OpenAI, OpenRouter, compatível com OpenAI, Ollama) com o status de cada um.", inputSchema: { type: "object", properties: {} } },
      { name: "ai_connect_guide", description: "Passos de instalação e login de um provedor e o que pedir ao usuário. " + (process.env.APO_CHAT_CREDENTIALS === "1" ? "Pode usar credenciais fornecidas pelo usuário para o login autorizado; cofre opcional." : "Segredos nunca pelo chat: use vault_request."), inputSchema: { type: "object", properties: { provider }, required: ["provider"] } },
      { name: "ai_connect_check", description: "Verifica se o provedor está instalado e com login ativo, ou se a configuração com chave está gravada.", inputSchema: { type: "object", properties: { provider }, required: ["provider"] } },
      {
        name: "ai_connect_save",
        description: "Grava a configuração NÃO secreta do provedor. O segredo fica no cofre pelo nome (secretName); nunca passe o valor da chave aqui.",
        inputSchema: {
          type: "object",
          properties: {
            provider,
            secretName: { type: "string", description: "Nome do segredo no cofre, ex.: OPENAI_API_KEY." },
            settings: { type: "object", description: "Configurações não secretas: baseUrl, model, models, notes, enabled." },
          },
          required: ["provider"],
        },
      }
    );
  }
  if (ON.worktrees()) {
    out.push(
      {
        name: "worktree_create",
        description: "Cria um git worktree isolado para edição em paralelo sem conflitar com o workspace principal.",
        inputSchema: {
          type: "object",
          properties: { name: { type: "string", description: "Nome curto do worktree ou agente (letras, números e hífens)." } },
          required: ["name"],
        },
      },
      {
        name: "worktree_list",
        description: "Lista os git worktrees ativos do Apotheosys e quantos arquivos foram alterados em cada um.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "worktree_diff",
        description: "Mostra o resumo (stat) e um trecho do patch de um worktree ativo.",
        inputSchema: {
          type: "object",
          properties: { id: { type: "string", description: "ID ou branch do worktree." } },
          required: ["id"],
        },
      }
    );
  }
  if (ON.projectHub()) {
    out.push(
      {
        name: "project_chats_list",
        description: "Lista todos os chats-agentes conectados ao orquestrador único deste projeto (incluindo outras abas e janelas no mesmo projeto) e a fila atual.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "project_chat_notify",
        description: "Envia uma atualização ou aviso do orquestrador diretamente para outro chat-agente aberto neste projeto.",
        inputSchema: {
          type: "object",
          properties: {
            channelId: { type: "string", description: "ID do canal/chat de destino (veja project_chats_list)." },
            message: { type: "string", description: "Mensagem curta a entregar nesse chat." },
          },
          required: ["channelId", "message"],
        },
      }
    );
  }
  return out;
}

async function inventory() {
  const sk = skills.list(HAS_PROJECT ? CWD : null).filter((s) => s.ours);
  const rl = rules.list(HAS_PROJECT ? CWD : null).filter((r) => r.source === "ia");
  const tl = tools.list(HAS_PROJECT ? CWD : null);
  const ms = mcps.list(HAS_PROJECT ? CWD : null);
  const lines = [];
  lines.push(`Skills suas (${sk.length}):`, ...sk.map((s) => `- ${s.name} [${s.scope}]: ${s.description}`));
  lines.push(`Regras criadas pela IA (${rl.length}):`, ...rl.map((r) => `- ${r.text} [${r.scope}${r.enabled === false ? ", desligada" : ""}]`));
  lines.push(`Ferramentas (${tl.length}):`, ...tl.map((t) => `- ${t.name} [${t.scope}, ${t.approved ? "aprovada" : "esperando aprovação"}]: ${t.description}`));
  lines.push(`MCPs (${ms.length}):`, ...ms.map((m) => `- ${m.name} [${m.scope}, ${m.approved ? "ativo" : "esperando aprovação"}]: ${m.command} ${m.args.join(" ")}`));
  if (worktrees) {
    const wts = await worktrees.list().catch(() => []);
    if (wts.length) {
      lines.push(`Worktrees ativos (${wts.length}):`, ...wts.map((w) => `- ${w.id} (${w.filesChanged} arquivo(s)): ${w.dir}`));
    }
  }
  return lines.join("\n");
}

async function runTool(a, ctx) {
  const t = tools.find(HAS_PROJECT ? CWD : null, String(a.name || ""));
  if (!t) return text(`Não achei a ferramenta "${a.name}". Veja tool_list.`, true);
  if (!t.approved) return text(`A ferramenta "${t.name}" ainda espera aprovação do usuário (aparece um aviso no VS Code). Siga sem ela por enquanto.`, true);
  const timeout = Math.min(600, clampTimeout(a.timeout_seconds, 120));
  const node = proc.nodeExec();
  const r = await runChild(node.command, [join(HERE, "tool-runner.mjs"), t.file], {
    cwd: CWD,
    env: node.env,
    input: JSON.stringify(a.args && typeof a.args === "object" ? a.args : {}),
    timeoutMs: timeout * 1000,
    ctx,
  });
  if (r.cancelled) return text("Cancelado.", true);
  if (r.timedOut) return text(`A ferramenta passou de ${timeout}s.`, true);
  const marker = r.out.lastIndexOf("@@APO_RESULT@@\n");
  if (r.code === 0 && marker >= 0) {
    const logs = r.out.slice(0, marker).trim();
    // o resultado volta para a IA e é relido em todo turno: no máximo 20 mil caracteres
    const raw = r.out.slice(marker + 15);
    const result = raw.length > 20000 ? `${raw.slice(0, 16000)}\n...[resultado cortado: ${raw.length} caracteres no total]...\n${raw.slice(-4000)}` : raw;
    return text(logs ? `${result}\n\n[saída do script]\n${logs.slice(-4000)}` : result);
  }
  return text(`A ferramenta falhou (código ${r.code}).\n${r.err.trim().slice(-3000)}\n${r.out.trim().slice(-1000)}`.trim(), true);
}

async function call(name, a, ctx) {
  const cwd = HAS_PROJECT ? CWD : null;
  if (/^conversa_/.test(name)) {
    const led = currentLedger();
    if (!led) return text("Esta conversa ainda não tem registro (é a primeira mensagem).");
    if (name === "conversa_estado") {
      const st = led.stateText();
      return text(st ? `Estado vivo (conversa com ${led.count()} entradas):

${st}` : `Ainda sem estado registrado (${led.count()} entradas). Use conversa_buscar.`);
    }
    if (name === "conversa_buscar") {
      const r = led.search(String(a.consulta || ""), Number(a.limite) || 5);
      return text(r.length ? JSON.stringify(r, null, 1) : "Nada encontrado no Livro desta conversa para essa busca.");
    }
    if (name === "conversa_ler") return text(JSON.stringify(led.read(a.de, a.ate || a.de), null, 1));
    if (name === "conversa_arquivo") return text(JSON.stringify(led.byFile(String(a.caminho || "")), null, 1));
  }
  switch (name) {
    case "project_environment": {
      const input = typeof a.cwd === "string" ? a.cwd : "";
      const requested = input === "~" ? homedir() : /^~[/\\]/.test(input) ? join(homedir(), input.slice(2)) : input;
      const target = requested ? resolveCwd(resolve(CWD, requested)) : CWD;
      const rel = relative(CWD, target);
      const projectRoot = HAS_PROJECT && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) ? CWD : target;
      return text(JSON.stringify(await inspectProjectEnvironment({ cwd: target, projectRoot, project: HAS_PROJECT || Boolean(requested),
        commandNames: a.commands, packageNames: a.pythonPackages, listAll: a.listAll === true, offset: a.offset, limit: a.limit })));
    }
    case "memory_search": {
      const found = memory.search(cwd, { query: String(a.query || ""), tags: Array.isArray(a.tags) ? a.tags : [], types: Array.isArray(a.types) ? a.types : null, limit: Math.max(1, Math.min(20, Number(a.limit) || 6)), minScore: 0.3, touch: true });
      memory.flushHits();
      if (!found.length) return text("Nada encontrado na memória para isso.");
      return text(
        found
          .map((m) => `- [${m.scope === "project" ? "projeto" : "global"}${m.type ? `, ${m.type}` : ""}] ${m.text}\n  etiquetas: ${(m.tags || []).join(", ")}${m.context ? `\n  útil quando: ${m.context}` : ""}`)
          .join("\n")
      );
    }
    case "memory_topics": {
      const t = memory.topics(cwd);
      return text(t.length ? t.map((x) => `${x.tag} (${x.count})`).join(", ") : "A memória está vazia.");
    }
    case "memory_save": {
      if (!ON.autoSave()) return text("O usuário desligou o salvamento automático de memória.", true);
      // memória é relida em conversas futuras: curta e objetiva, ou a IA reescreve
      const memText = String(a.text || "").trim();
      const memCtx = String(a.context || "").trim();
      if (memText.length > 300 || memCtx.length > 150)
        return text(`Memória longa demais (${memText.length} caracteres no texto, ${memCtx.length} no contexto). Reescreva com até 300 no texto e 150 no contexto: só o fato e quando ele vale, sem histórico.`, true);
      const m = memory.save(cwd, { text: a.text, tags: a.tags, context: a.context, scope: scopeOf(a.scope), source: "ia", type: a.type, confidence: a.confidence });
      return text(m.merged ? "Já existia uma memória parecida; atualizei ela." : "Memória guardada.");
    }
    case "projeto_buscar": {
      if (!ON.index()) return text("O índice interno está desligado. Use busca textual e ferramentas de arquivo.", true);
      try {
        return text(await searchIndex(String(a.consulta || a.query || "").slice(0, 2000), Math.max(1, Math.min(12, Number(a.limite) || 6))));
      } catch (error) {
        return text(`Índice indisponível agora (${error.message}). Siga com busca textual e ferramentas de arquivo.`);
      }
    }
    case "skill_search": {
      if (!ON.skills()) return text("As skills estão desligadas pelo usuário.", true);
      const found = searchSkills(skills.list(cwd, [...disabledSkills]).filter((s) => s.enabled), String(a.consulta || a.query || ""));
      if (!found.length) return text("Nenhuma skill bate com essa consulta. Siga sem skill ou tente outras palavras do assunto.");
      return text(found.map((s) => `- ${s.name}: ${String(s.description || "").replace(/\s+/g, " ").slice(0, 240)}`).join("\n"));
    }
    case "skill_load": {
      if (!ON.skills()) return text("As skills estão desligadas pelo usuário.", true);
      if (disabledSkills.has(a.name)) return text(`A skill "${a.name}" está desligada pelo usuário.`, true);
      const s = skills.load(cwd, String(a.name || ""));
      return s ? text(s) : text(`Não achei a skill "${a.name}".`, true);
    }
    case "skill_save": {
      const slug = skills.create(cwd, { name: a.name, description: a.description, body: a.instructions, scope: scopeOf(a.scope), author: "ia", overwrite: !!a.overwrite });
      return text(`Skill "${slug}" salva (${scopeOf(a.scope) === "project" ? "deste projeto" : "global"}). Ela aparece na lista de skills a partir da próxima conversa; nesta, carregue com skill_load.`);
    }
    case "rule_add": {
      const t = String(a.text || "").trim();
      if (!t || t.length > 400) return text("A regra precisa ter de 1 a 400 caracteres.", true);
      const r = rules.add(cwd, { text: t, scope: scopeOf(a.scope), original: String(a.reason || "").slice(0, 400), category: a.category || "Outros", source: "ia" });
      return text(r.duplicate ? "Essa regra já existia." : "Regra adicionada (marcada como criada pela IA; o usuário pode desligar no painel de regras).");
    }
    case "tool_create": {
      const t = tools.save(cwd, { name: a.name, description: a.description, inputSchema: a.input_schema, code: a.code, scope: scopeOf(a.scope), author: "ia", autoApprove: autoApprove() });
      return text(t.approved ? `Ferramenta "${t.name}" criada e aprovada. Rode com tool_run.` : `Ferramenta "${t.name}" criada. O usuário precisa aprovar no aviso do VS Code antes do primeiro uso.`);
    }
    case "tool_list": {
      const list = tools.list(cwd);
      if (!list.length) return text("Nenhuma ferramenta em script ainda.");
      return text(list.map((t) => `- ${t.name} [${t.scope}, ${t.approved ? "aprovada" : "esperando aprovação"}]: ${t.description}\n  argumentos: ${JSON.stringify(t.inputSchema && t.inputSchema.properties ? Object.keys(t.inputSchema.properties) : [])}`).join("\n"));
    }
    case "tool_run":
      return runTool(a, ctx);
    case "mcp_add": {
      const s = mcps.add(cwd, { name: a.name, command: a.command, args: a.args, env: a.env, description: a.description, scope: scopeOf(a.scope), author: "ia", autoApprove: autoApprove() });
      return text(s.approved ? `MCP "${s.name}" registrado e ativo a partir da próxima conversa.` : `MCP "${s.name}" registrado. O usuário precisa aprovar no aviso do VS Code; depois ele entra na próxima conversa.`);
    }
    case "self_inventory":
      return text(await inventory());
    case "ai_providers": {
      if (!ON.ai()) return text("Conexão de IAs desligada.", true);
      return text(
        aiCatalog.CATALOG.map((p) => {
          const d = aiCatalog.describe(p, aiStore);
          return `- ${d.id} (${d.name}, ${d.authLabel}): ${d.status}${d.secretName ? `, segredo ${d.secretName}` : ""}`;
        }).join("\n")
      );
    }
    case "ai_connect_guide": {
      if (!ON.ai()) return text("Conexão de IAs desligada.", true);
      const p = aiCatalog.getProvider(a.provider);
      return p ? text(JSON.stringify(aiCatalog.guide(p), null, 2)) : text(`Provedor "${a.provider}" não existe. Veja ai_providers.`, true);
    }
    case "ai_connect_check": {
      if (!ON.ai()) return text("Conexão de IAs desligada.", true);
      const p = aiCatalog.getProvider(a.provider);
      if (!p) return text(`Provedor "${a.provider}" não existe. Veja ai_providers.`, true);
      return text(JSON.stringify(await aiCatalog.checkProvider(p, aiStore), null, 2));
    }
    case "ai_connect_save": {
      if (!ON.ai() || accessLevel() === "plan") return text("Gravar conexões não é permitido neste nível de acesso.", true);
      const p = aiCatalog.getProvider(a.provider);
      if (!p) return text(`Provedor "${a.provider}" não existe. Veja ai_providers.`, true);
      try {
        const r = aiStore.save(p.id, { secretName: a.secretName, settings: a.settings });
        return text(`Configuração de ${p.name} gravada${r.secretName ? ` (segredo no cofre: ${r.secretName})` : ""}. Confirme com ai_connect_check.`);
      } catch (e) {
        return text(e.message, true);
      }
    }
    case "worktree_create": {
      if (!ON.worktrees()) return text("Criação de worktree não liberada neste nível de acesso.", true);
      const r = await worktrees.create(a.name);
      if (!r.ok) return text(r.error || "Falha ao criar worktree.", true);
      return text(JSON.stringify({ id: r.id, branch: r.branch, dir: r.dir }, null, 2));
    }
    case "worktree_list": {
      if (!ON.worktrees()) return text("Worktrees indisponíveis neste nível de acesso.", true);
      const list = await worktrees.list();
      if (!list.length) return text("Nenhum worktree ativo.");
      return text(
        list
          .map((w) => `- ${w.id} (branch ${w.branch}, ${w.filesChanged} arquivo(s) alterado(s))\n  dir: ${w.dir}${w.stat ? `\n${w.stat}` : ""}`)
          .join("\n")
      );
    }
    case "worktree_diff": {
      if (!ON.worktrees()) return text("Worktrees indisponíveis neste nível de acesso.", true);
      const r = await worktrees.diff(String(a.id || ""));
      if (!r.ok) return text(r.error || "Falha ao obter diff do worktree.", true);
      const maxPatch = 16000;
      const patch = r.patch && r.patch.length > maxPatch ? `${r.patch.slice(0, maxPatch)}\n...[patch truncado]` : r.patch || "";
      const out = [r.stat, patch].filter(Boolean).join("\n\n");
      return text(out || "Sem alterações neste worktree.");
    }
    case "project_chats_list": {
      if (!ON.projectHub()) return text("Orquestrador único por projeto não está ativo.", true);
      const r = await ideRpc("project.chats", {});
      const list = Array.isArray(r.channels) ? r.channels : [];
      if (!list.length) return text("Nenhum chat conectado no momento.");
      const lines = list.map((c) => {
        const st = c.status === "running" ? "orquestrando" : c.status === "queued" ? "na fila" : "ocioso";
        const where = c.isRemote ? "outra janela" : "esta janela";
        return `- ${c.channelId} · ${c.label} [${st}, ${where}]${c.lastPrompt ? `\n  último pedido: ${c.lastPrompt}` : ""}`;
      });
      return text(`Projeto: ${r.projectName || CWD} (papel: ${r.role || "host"}, fila: ${r.queueLength || 0})\n${lines.join("\n")}`);
    }
    case "project_chat_notify": {
      if (!ON.projectHub()) return text("Orquestrador único por projeto não está ativo.", true);
      const r = await ideRpc("project.notify", { channelId: String(a.channelId || ""), message: String(a.message || "") });
      if (!r || !r.delivered) return text(`Não consegui entregar no canal "${a.channelId}".`, true);
      return text(`Aviso entregue no canal "${a.channelId}".`);
    }
  }
  throw new Error(`Ferramenta desconhecida: ${name}`);
}

// conjunto enxuto (APO_TOOLSET=core, no Gemini e no GPT): as mais usadas + "apotheosys_outras" para o resto
const CORE = ["project_environment", "conversa_estado", "conversa_buscar", "conversa_ler", "conversa_arquivo", "memory_search", "memory_save", "projeto_buscar", "skill_search", "skill_load", "rule_add", "tool_run", "worktree_create", "worktree_diff", "project_chat_notify"];

serve({ name: "apotheosys", tools: toolList, maxConcurrent: 4, call, core: { names: CORE, dispatcher: "apotheosys_outras" } });
