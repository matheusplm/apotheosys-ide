import { createRequire } from "node:module";
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { runDelegationTree } from './delegation-tree.mjs';
import { reserveAgentWrites, writeScopes } from './agent-writes.mjs';
import { openTurnBudget, TURN_BUDGET_CODE } from './turn-budget.mjs';

const require = createRequire(import.meta.url);
const proc = require("../../lib/proc.js");
const { credentialGuidance } = require("../../lib/credential-policy.js");
const { projectEnvironmentNote } = require("../../lib/project-environment.js");
const { redactAll } = require('../../diagnostics.js');
const modelPolicy = require('../../lib/model-policy.js');
const { promptKey } = require('../../lib/codex-agents.js');

const MAX_LINE = 4 * 1024 * 1024;
export const CLI_RESTRICT = process.env.APO_CLI_RESTRICT === "1";
export const MAX_TIMEOUT_S = CLI_RESTRICT ? 3600 : 14400;

export { proc };

export const text = (t, isError) => ({ content: [{ type: "text", text: String(t) }], isError: !!isError });

export const quotaError = (message, key, untilMs, protection = false) => ({ ...text(message, true),
  _meta: { apotheosysQuota: { key, resetAt: Math.ceil(untilMs / 1000), ...(protection ? { protection: true } : {}) } },
});

// ---------- contexto da conversa para as consultas entre IAs (ask_*) ----------
// O chat grava em APO_CONTEXT_FILE a conversa recente com o usuário ({ id, entries: [{ role, text }] }).
// Quem consulta é o orquestrador: a IA consultada recebe essa conversa, e numa conversa reaproveitada
// só o que ela ainda não viu. Subagentes passam com_contexto: false e mandam só o que a tarefa precisa.
const CTX_MAX = 12000;
const CTX_ENTRY = 2000;
const ctxSeen = new Map();
// o que foi montado para a chamada em curso; só vira "visto" quando a chamada dá certo
const ctxPending = new Map();

// chave por mensagem: papel + texto + qual ocorrência (dois "ok" seguidos são duas mensagens)
function keyed(entries) {
  const count = new Map();
  return entries.map((e) => {
    const base = `${e.role}\u0000${e.text}`;
    const n = (count.get(base) || 0) + 1;
    count.set(base, n);
    return { e, key: `${base}\u0000${n}` };
  });
}

// Junta a conversa? Se o orquestrador já mandou um pacote grande (provavelmente com o histórico
// colado), não manda a conversa de novo: ia em dobro. com_contexto: true força.
export const PACK_MAX = 6000;
export function contextWanted(a) {
  if (a.com_contexto === true) return true;
  if (a.com_contexto === false) return false;
  return String(a.prompt || "").length < PACK_MAX;
}

// marca como visto o que a última chamada mandou (chame só quando a IA respondeu)
export function commitContext(convKey) {
  const p = ctxPending.get(convKey);
  if (!p) return;
  ctxPending.delete(convKey);
  ctxSeen.set(convKey, p);
}

// ---------- teto da resposta das pontes ----------
// A resposta de um ask_* volta para o orquestrador e é relida em todo turno seguinte: uma volta de
// 40 mil caracteres custa ~11 mil tokens por turno. Acima do teto fica o começo e o fim.
export const REPLY_MAX = Math.max(2000, Number(process.env.APO_REPLY_MAX) || (CLI_RESTRICT ? 8000 : 12000));

export function capReply(text, max = REPLY_MAX) {
  const s = String(text || "");
  if (s.length <= max) return s;
  const notice = `\n\n[… resposta cortada: ${s.length} caracteres no total. Se precisar de um ponto específico, pergunte só sobre ele …]\n\n`;
  const remaining = max - notice.length;
  if (remaining <= 0) return notice.slice(0, max);
  const head = Math.floor(remaining * 0.8);
  return `${s.slice(0, head)}${notice}${s.slice(-(remaining - head))}`;
}

// ---------- gasto das pontes ----------
// Cada ponte grava o uso da chamada em APO_USAGE_FILE (uma linha JSON); a extensão soma no turno e
// no gasto da conversa, por IA. Sem isso o que os agentes gastam ficava invisível.
export function recordUsage(rec, ctx, liveTokens = 0) {
  const file = process.env.APO_USAGE_FILE;
  if (!rec) return;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const line = {
    at: Date.now(),
    engine: String(rec.engine || ""),
    model: rec.model ? String(rec.model) : "",
    input: n(rec.input),
    output: n(rec.output),
    cacheRead: n(rec.cacheRead),
    cacheWrite: n(rec.cacheWrite),
    costUsd: rec.costUsd == null ? null : n(rec.costUsd),
  };
  const total = line.input + line.output + line.cacheRead + line.cacheWrite;
  ctx?.turnBudget?.add(total - liveTokens);
  if (!file || !total) return;
  try {
    appendFileSync(file, JSON.stringify(line) + "\n");
  } catch {}
}

// parâmetros comuns das pontes ask_*
export const CONTEXT_PARAM = {
  motivo: {
    type: "string",
    description: 'Em até 8 palavras, por que esta IA e este modelo para esta parte (ex.: "log grande: Gemini leve lê barato"). O usuário vê no desenho do fluxo.',
  },
  com_contexto: {
    type: "boolean",
    description:
      "Padrão true: junta a conversa recente do usuário com o orquestrador (só o que esta IA ainda não viu), para ela entender o pedido sem você repetir tudo. Subagentes e tarefas isoladas: passe false e descreva só o que a tarefa precisa (objetivo, arquivos, critério de pronto).",
  },
};

export function conversationContext(convKey, options = {}) {
  const limits = modelPolicy.fromEnv();
  return modelPolicy.guidance(limits.policy, limits.catalog) + credentialGuidance(process.env.APO_CHAT_CREDENTIALS === "1") + baseConversationContext(convKey, options);
}

export async function executionEnvironment(cwd) {
  const root = process.env.APO_CWD || cwd;
  const projectRoot = within(cwd, root) ? root : cwd;
  return `\n\n${await projectEnvironmentNote(cwd, { projectRoot })}\n\n`;
}

function baseConversationContext(convKey, { fresh, enabled } = {}) {
  const file = process.env.APO_CONTEXT_FILE;
  if (enabled === false || !file) return "";
  let data;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return "";
  }
  const entries = (Array.isArray(data && data.entries) ? data.entries : []).filter((e) => e && typeof e.text === "string" && e.text.trim());
  const id = String((data && data.id) || "");
  const prev = ctxSeen.get(convKey);
  const seen = !fresh && prev && prev.id === id ? prev.keys : new Set();
  const fresh_ = keyed(entries).filter((x) => !seen.has(x.key));
  if (!fresh_.length) return "";
  const lines = [];
  const sent = new Set(seen);
  let size = 0;
  // do mais novo para o mais antigo, sem passar do teto; só o que entrou conta como enviado
  for (let i = fresh_.length - 1; i >= 0; i--) {
    const { e, key } = fresh_[i];
    const t = e.text.trim();
    const who = e.current ? "Usuário (pedido atual)" : e.role === "user" ? "Usuário" : "Orquestrador";
    const line = `${who}: ${t.length > CTX_ENTRY ? t.slice(0, CTX_ENTRY) + "…" : t}`;
    if (size + line.length > CTX_MAX && lines.length) break;
    size += line.length;
    lines.unshift(line);
    sent.add(key);
  }
  ctxPending.set(convKey, { id, keys: sent });
  const what = seen.size ? "o que mudou na conversa desde a sua última consulta" : "a conversa recente do usuário com o orquestrador";
  return `[Contexto (${what}). Serve para entender o pedido; não responda a isto diretamente:]\n${lines.join("\n")}\n[Fim do contexto]\n\n`;
}

// ---------- escalonamento: o agente pede um modelo maior ----------
// O agente que perceber que a tarefa passou do alcance dele (contexto complexo demais, várias
// tentativas sem sair do lugar) responde começando com "ESCALAR:" + motivo + o que já descobriu.
// A ponte roda de novo no próximo degrau (ex.: haiku -> sonnet -> opus), já com esses achados.
export const ESCALATE_TAIL =
  "\n\nSe perceber que a tarefa está além do que você consegue resolver bem (contexto complexo demais, causa que você não acha, " +
  "decisão de arquitetura arriscada), NÃO entregue um resultado fraco: responda começando exatamente com \"ESCALAR:\", " +
  "depois o motivo em uma linha e o que você já descobriu (arquivos, hipóteses, o que tentou). Um modelo maior continua de onde você parou.";

export const ESCALATE_PARAM = {
  escalar: {
    type: "boolean",
    description: "Padrão true: se o agente responder ESCALAR (tarefa complexa demais para o modelo), a ponte repete com o modelo/esforço seguinte, levando os achados dele. false: devolve o pedido de escalonamento sem repetir.",
  },
};

export function escalationRequest(out) {
  const m = /^\s*ESCALAR:\s*([\s\S]*)$/i.exec(String(out || ""));
  return m ? m[1].trim() : null;
}

export function nextRung(ladder, current) {
  const i = ladder.indexOf(current);
  return i >= 0 && i < ladder.length - 1 ? ladder[i + 1] : null;
}

// junta um aviso antes do texto de um resultado MCP (mantém isError e o resto do conteúdo)
export function prefixed(result, note) {
  const content = Array.isArray(result && result.content) ? result.content : [];
  const hasText = !!(content[0] && content[0].type === "text");
  return { ...result, content: [{ type: "text", text: note + (hasText ? content[0].text : "") }, ...content.slice(hasText ? 1 : 0)] };
}

export function escalatedPrompt(prompt, fromLabel, findings) {
  return (
    `${prompt}\n\n[Um agente com ${fromLabel} começou esta tarefa e pediu um modelo maior. O que ele já descobriu ` +
    `(confira antes de confiar; continue de onde ele parou, sem refazer):]\n${String(findings || "").slice(0, 6000)}`
  );
}

export function clampTimeout(value, fallback) {
  const n = Number(value);
  const base = Number.isFinite(n) && n > 0 ? n : fallback;
  return Math.max(10, Math.min(MAX_TIMEOUT_S, Math.round(base)));
}

export function delegationTimeout(requested, fallback) {
  const timeout = clampTimeout(requested, fallback);
  const minutes = Number(process.env.APO_AGENT_MIN);
  return Number.isFinite(minutes) && minutes > 0 ? Math.min(timeout, minutes * 60) : timeout;
}

export function delegationTimeLeft(ctx, seconds) {
  ctx.delegationDeadline ??= Date.now() + seconds * 1000;
  return () => Math.max(0, ctx.delegationDeadline - Date.now());
}

export function safeOption(value, name) {
  if (value === undefined || value === null || value === "") return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  if (s.startsWith("-") || /[\r\n\0]/.test(s) || s.length > 120) throw new Error(`Valor inválido para ${name}.`);
  return s;
}

function canonical(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function within(child, parent) {
  const normalize = path => process.platform === 'win32' ? path.toLowerCase() : path;
  const a = normalize(canonical(child));
  const b = normalize(canonical(parent)).replace(/[\\/]+$/, "");
  if (/^[a-z]:$/.test(b) || b === "") return a.startsWith(b);
  return a === b || a.startsWith(b + sep.toLowerCase()) || a.startsWith(b + "/");
}

export function validAddDirs() {
  return (process.env.APO_ADD_DIRS || "")
    .split("|")
    .map((d) => d.trim())
    .filter((d) => {
      if (!d || d.startsWith("-") || /[\r\n\0]/.test(d)) return false;
      try {
        return statSync(d).isDirectory();
      } catch {
        return false;
      }
    });
}

export function allowedRoots() {
  const roots = [process.env.APO_CWD || process.cwd(), ...validAddDirs()];
  const wtRoot = join(tmpdir(), "apotheosys-wt");
  try {
    if (existsSync(wtRoot) && statSync(wtRoot).isDirectory()) roots.push(wtRoot);
  } catch {}
  return roots;
}

export function resolveCwd(cwd) {
  const roots = allowedRoots();
  const root = resolve(roots[0]);
  const requested = cwd ? String(cwd) : root;
  const full = /^~(?:[\\/]|$)/.test(requested) ? resolve(homedir(), requested.slice(2)) : resolve(root, requested);
  if (!existsSync(full)) throw Object.assign(new Error(`A pasta "${requested}" não existe.`), { code: 'APO_WORKTREE_MISSING' });
  if (!statSync(full).isDirectory()) throw Object.assign(new Error(`"${requested}" não é uma pasta.`), { code: 'APO_WORKTREE_MISSING' });
  // acesso total: o usuário liberou o disco; a pasta só precisa existir (ex.: projeto irmão do aberto)
  if (accessLevel() === "full") return full;
  if (!roots.some((r) => within(full, r)))
    throw Object.assign(new Error(
      `A pasta "${cwd}" está fora do projeto e das pastas liberadas pelo usuário. ` +
        "Para trabalhar nela, o usuário precisa liberá-la em Configurações do chat → Acesso → Onde podem mexer (+ Adicionar pasta ou Computador inteiro), ou escolher o nível Acesso total. Avise o usuário em vez de tentar outro caminho."
    ), { code: 'APO_WORKTREE_DENIED' });
  return full;
}

export function accessLevel() {
  const a = process.env.APO_ACCESS || "plan";
  return ["plan", "ask", "edits", "auto", "full"].includes(a) ? a : "plan";
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === "EPERM");
  }
}

// A ponte nativa é uma só para todas as janelas da IDE: sem o id da janela dona destes agentes ela
// agia na janela em foco, que pode ser a de outro projeto. Só ide_window escolhe outra de propósito.
export function withOwnWindow(bridge, action, params, ownId = process.env.APO_IDE_WINDOW_ID) {
  const p = params && typeof params === "object" ? params : {};
  if (!bridge || bridge.kind !== "native" || !/^\d+$/.test(String(ownId || ""))) return p;
  if (action === "ide_window" && p.windowId !== undefined) return p;
  return { ...p, windowId: Number(ownId) };
}

// URL do WebSocket CDP do navegador integrado presa à janela dona destes agentes
export function windowScopedWs(url, ownId = process.env.APO_IDE_WINDOW_ID) {
  if (!url || !/^\d+$/.test(String(ownId || ""))) return url;
  const u = new URL(url);
  u.searchParams.set("window", String(ownId));
  return u.toString();
}

export function readNativeBridgeFile() {
  const bridgeFile = process.env.APOTHEOSYS_BRIDGE_FILE || join(homedir(), ".apotheosys-ide", "bridge.json");
  if (!existsSync(bridgeFile)) return null;
  try {
    const raw = readFileSync(bridgeFile, "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return null;
    if (!isPidAlive(data.pid)) return null;
    const url = data.url || (data.port ? `http://127.0.0.1:${data.port}` : null);
    const token = data.token ? String(data.token) : null;
    if (!url || !token) return null;
    return { url: String(url), token, kind: "native" };
  } catch {
    return null;
  }
}

function createRingBuffer(limit) {
  const half = Math.max(1, Math.floor(limit / 2));
  let head = "";
  let tail = "";
  let truncated = false;
  return {
    push(chunk) {
      if (!chunk) return;
      if (!truncated) {
        if (head.length + chunk.length <= limit) {
          head += chunk;
          return;
        }
        const combined = head + chunk;
        head = combined.slice(0, half);
        tail = combined.slice(-half);
        truncated = true;
        return;
      }
      tail += chunk;
      if (tail.length > half) tail = tail.slice(-half);
    },
    value() {
      return truncated ? `${head}\n...[saída truncada]...\n${tail}` : head;
    },
  };
}

// onStdout(chunk, stop): acompanha a saída enquanto roda; stop(motivo) encerra o processo e a
// chamada volta com { budget: motivo } (orçamento do agente estourado)
const EXIT_GRACE_MS = 2000;

function turnBudgetReason(ctx) {
  if (!ctx?.turnBudget?.exhausted()) return '';
  ctx.failureCode = TURN_BUDGET_CODE;
  return ctx.turnBudget.reason;
}

export function runChild(command, args, { cwd, env, input, timeoutMs, ctx, maxBytes, onStdout } = {}) {
  return new Promise((done) => {
    if (ctx && ctx.cancelled) return done({ code: -1, out: "", err: "", cancelled: true });
    const initialBudget = turnBudgetReason(ctx);
    if (initialBudget) return done({ code: -1, out: '', err: '', budget: initialBudget, turnBudget: true });
    const limit = maxBytes || 4 * 1024 * 1024;
    const outBuf = createRingBuffer(limit);
    const errBuf = createRingBuffer(limit);
    let finished = false;
    let child;
    let timer = null;
    let budgetPoll;
    let budget = '';
    let turnBudget = false;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      clearInterval(budgetPoll);
      if (ctx) ctx.untrack(child);
      done({ out: outBuf.value(), err: errBuf.value(), ...r, ...(budget && !r.cancelled ? { budget, turnBudget } : {}) });
    };
    try {
      child = proc.guardStreams(proc.spawnSafe(command, args, { cwd, env, group: true }));
    } catch (e) {
      return done({ code: -1, out: "", err: e.message, spawnError: true });
    }
    if (ctx && ctx.cancelled) {
      proc.killTree(child);
      return done({ code: -1, out: "", err: "", cancelled: true });
    }
    if (ctx) child.once('spawn', () => { ctx.workerStarted = true; });
    if (ctx) ctx.track(child, () => finish({ code: -1, cancelled: true }));
    timer = setTimeout(() => {
      proc.killTree(child);
      finish({ code: -1, timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const stop = (reason) => {
      if (finished || budget) return;
      budget = String(reason || "orçamento");
      proc.killTree(child);
      clearTimeout(timer);
      timer = setTimeout(() => finish({ code: -1 }), EXIT_GRACE_MS + 1500);
    };
    const checkBudget = () => {
      if (finished || budget) return;
      const reason = turnBudgetReason(ctx);
      if (reason) {
        turnBudget = true;
        stop(reason);
      }
    };
    if (ctx?.turnBudget) {
      budgetPoll = setInterval(checkBudget, 500);
      budgetPoll.unref?.();
    }
    child.stdout.on("data", (d) => {
      outBuf.push(d);
      if (onStdout && !finished) {
        try {
          onStdout(d, stop);
        } catch {}
      }
      if (ctx?.turnBudget) checkBudget();
    });
    child.stderr.on("data", (d) => errBuf.push(d));
    child.on("error", (e) => finish({ code: -1, err: e.message, spawnError: true }));
    child.on("close", (code, signal) => finish({ code, signal }));
    // O processo saiu, mas um filho que ele deixou rodando (servidor, comando em segundo plano)
    // herdou a saída e a mantém aberta: sem isto a chamada só voltava quando esse filho morresse ou
    // no tempo limite. Dá um instante para o resto da saída chegar e entrega.
    child.on("exit", (code, signal) => {
      const t = setTimeout(() => {
        if (finished) return;
        try {
          child.stdout.destroy();
          child.stderr.destroy();
        } catch {}
        finish({ code, signal, lingering: true });
      }, EXIT_GRACE_MS);
      if (t.unref) t.unref();
    });
    if (input != null) child.stdin.end(String(input));
    else child.stdin.end();
  });
}

export function sanitizeSchema(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return { type: "string" };
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === "additionalProperties" || k === "$schema") continue;
    out[k] = v;
  }
  if (Array.isArray(out.type)) {
    out.type = out.type.find((t) => typeof t === "string" && t !== "null") || "string";
  }
  if (typeof out.type !== "string" || !out.type) {
    if (out.properties && typeof out.properties === "object") out.type = "object";
    else if (out.items !== undefined) out.type = "array";
    else out.type = "string";
  }
  if (out.type === "array") {
    out.items = out.items && typeof out.items === "object" && !Array.isArray(out.items) ? sanitizeSchema(out.items) : { type: "string" };
  }
  if (out.type === "object" && out.properties && typeof out.properties === "object") {
    const props = {};
    for (const [pk, pv] of Object.entries(out.properties)) {
      props[pk] = sanitizeSchema(pv);
    }
    out.properties = props;
  }
  return out;
}

// ---------- tarefas longas com quem chama limitado no tempo ----------
// O agy (Gemini) derruba qualquer chamada MCP em 3 minutos, e isso não é configurável. Com
// APO_CALL_DEADLINE_S definido, uma ferramenta marcada com background: true que passar desse prazo
// continua rodando em segundo plano: a chamada responde logo com o código da tarefa e quem chamou
// busca o resultado com ask_status (que também espera no máximo esse prazo por vez).
export const STATUS_TOOL = "ask_status";
const JOB_KEEP_MS = 60 * 60 * 1000;

export function callDeadlineMs(env = process.env) {
  const n = Number(env.APO_CALL_DEADLINE_S);
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(3600, n)) * 1000 : 0;
}

const statusTool = (deadlineS) => ({
  name: STATUS_TOOL,
  description:
    `Busca o resultado de uma tarefa ask_* que passou de ${deadlineS}s e continuou rodando em segundo plano. ` +
    `Espera até ${deadlineS}s por vez: se ainda não terminou, chame de novo (pode fazer outras coisas entre as chamadas). ` +
    "Sem 'tarefa', lista as tarefas em andamento. cancelar: true interrompe a tarefa.",
  inputSchema: {
    type: "object",
    properties: {
      tarefa: { type: "string", description: "Código da tarefa devolvido pela chamada ask_*." },
      cancelar: { type: "boolean", description: "true interrompe a tarefa." },
    },
  },
});

const secs = (ms) => `${Math.round(ms / 1000)}s`;

export function serve({ name, version, tools, call, maxConcurrent, core, delegationTimeoutS = 900, deadlineMs = callDeadlineMs() }) {
  const send = (msg) => {
    try {
      process.stdout.write(JSON.stringify(msg) + "\n");
    } catch {}
  };
  const jobs = new Map();
  let jobSeq = 0;
  const running = new Map();
  const children = new Set();
  const closingWrites = new Set();
  const limit = Math.max(1, maxConcurrent || 3);
  let active = 0;
  const queue = [];
  let closing = false;

  const acquire = (ctx) =>
    new Promise((ok) => {
      if (ctx.cancelled) return ok(false);
      if (active < limit) {
        active++;
        return ok(true);
      }
      let timer;
      const finish = (granted) => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        if (!granted) {
          const index = queue.indexOf(finish);
          if (index !== -1) queue.splice(index, 1);
        }
        ok(granted);
      };
      const onAbort = () => finish(false);
      queue.push(finish);
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      if (ctx.delegationDeadline) {
        timer = setTimeout(onAbort, Math.max(0, ctx.delegationDeadline - Date.now()));
        timer.unref?.();
      }
    });
  const release = () => {
    const next = queue.shift();
    if (next) next(true);
    else active--;
  };

  const killAll = () => {
    const list = [...children];
    children.clear();
    list.forEach((c) => proc.killTree(c));
  };

  const shutdown = () => {
    if (closing) return;
    closing = true;
    const writes = [...closingWrites];
    killAll();
    running.forEach((r) => r.cancel());
    jobs.forEach((job) => { if (!job.done) job.cancel(); });
    killAll();
    const exit = () => {
      killAll();
      process.exit(0);
    };
    setTimeout(exit, writes.length ? 3500 : 300).unref();
    if (writes.length) void Promise.all(writes).then(exit);
  };

  const allTools = () => (typeof tools === "function" ? tools() : tools);
  // Conjunto enxuto (APO_TOOLSET=core): só as ferramentas mais usadas aparecem, mais uma "outras"
  // que roda qualquer uma das demais pelo nome. Nada fica inacessível, mas o peso fixo de cada
  // sessão (as definições de todas as ferramentas) cai bastante. Usado no Gemini e no GPT; o Claude
  // já carrega as ferramentas sob demanda.
  const lean = !!(core && core.names && core.dispatcher && process.env.APO_TOOLSET === "core");
  const others = () => allTools().filter((t) => !core.names.includes(t.name));
  const dispatcherTool = () => {
    const list = others();
    const brief = (t) => `${t.name}: ${String(t.description || "").split(/(?<=[.!?])\s/)[0].slice(0, 90)}`;
    return {
      name: core.dispatcher,
      description:
        "Roda uma das outras ferramentas deste servidor pelo nome (ficam fora da lista para economizar contexto). " +
        `Passe "ferramenta" e os "argumentos" dela. Disponíveis: ${list.map(brief).join(" | ")}`,
      inputSchema: {
        type: "object",
        properties: {
          ferramenta: { type: "string", enum: list.map((t) => t.name), description: "Nome da ferramenta." },
          argumentos: { type: "object", description: "Argumentos da ferramenta, como ela pede." },
        },
        required: ["ferramenta"],
      },
    };
  };
  const baseTools = () => (lean ? [...allTools().filter((t) => core.names.includes(t.name)), ...(others().length ? [dispatcherTool()] : [])] : allTools());
  const hasBackground = () => deadlineMs > 0 && baseTools().some((t) => t.background);
  const listTools = () =>
    [...baseTools(), ...(hasBackground() ? [statusTool(Math.round(deadlineMs / 1000))] : [])].map(({ background, ...t }) => ({
      ...t,
      inputSchema: sanitizeSchema(t.inputSchema || { type: "object", properties: {} }),
    }));
  // "outras" no modo enxuto: vira a chamada da ferramenta de verdade (com as mesmas checagens)
  const resolveCall = (toolName, args) => {
    if (!lean || toolName !== core.dispatcher) return { toolName, args };
    const inner = String((args && args.ferramenta) || "");
    if (!others().some((t) => t.name === inner)) return { toolName: null, error: `Ferramenta desconhecida em ${core.dispatcher}: ${inner || "(vazia)"}` };
    const a = args && args.argumentos && typeof args.argumentos === "object" ? args.argumentos : {};
    return { toolName: inner, args: a };
  };

  // contexto de uma execução: rastreia os processos filhos para poder cancelar
  function makeCtx(progressToken) {
    const own = new Map();
    const cancellation = new AbortController();
    let quiet = false;
    const ctx = {
      signal: cancellation.signal,
      get cancelled() {
        return cancellation.signal.aborted;
      },
      track(child, onCancel) {
        children.add(child);
        own.set(child, onCancel);
        if (ctx.writeProcesses) {
          let settled;
          const done = new Promise(resolve => { settled = resolve; });
          ctx.writeProcesses.add(done);
          closingWrites.add(done);
          child.once('close', () => {
            ctx.writeProcesses.delete(done);
            closingWrites.delete(done);
            settled();
          });
        }
      },
      untrack(child) {
        children.delete(child);
        own.delete(child);
      },
      progress(message, progress) {
        if (progressToken === undefined || ctx.cancelled || quiet) return;
        send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: progress || 0, message } });
      },
    };
    const cancel = () => {
      cancellation.abort();
      own.forEach((onCancel, child) => {
        proc.killTree(child);
        if (onCancel) onCancel();
      });
    };
    // a requisição original já respondeu: o progresso dela não vale mais
    const silence = () => (quiet = true);
    return { ctx, cancel, silence };
  }

  async function execute(toolName, args, ctx) {
    if (!await acquire(ctx)) return text(ctx.cancelled ? 'Cancelado.' : 'A frente ficou na fila até o prazo terminar.', true);
    try {
      if (ctx.cancelled) return text("Cancelado.", true);
      if (ctx.delegationDeadline && Date.now() >= ctx.delegationDeadline) return text('A frente ficou na fila até o prazo terminar.', true);
      const reason = turnBudgetReason(ctx);
      if (reason) return text(reason, true);
      ctx.onStart?.();
      return await call(toolName, args, ctx);
    } catch (e) {
      if (e?.code === 'APO_WORKTREE_MISSING' || e?.code === 'APO_WORKTREE_DENIED') ctx.failureCode = e.code;
      return text(e && e.message ? e.message : String(e), true);
    } finally {
      release();
    }
  }

  async function executeEdit(toolName, args, ctx) {
    const editing = toolName === 'ask_gemini' ? ['edit', 'accept-edits', 'auto'].includes(args.mode) : args.mode === 'edit';
    if (!editing || ['plan', 'ask'].includes(accessLevel())) return execute(toolName, args, ctx);
    let releaseWrites;
    try {
      const scopes = writeScopes(resolveCwd(args.cwd), args.arquivos);
      releaseWrites = await reserveAgentWrites(process.env.APO_AGENT_WRITES_DIR || join(tmpdir(), 'apotheosys-agent-writes'), scopes, {
        signal: ctx.signal,
        deadline: ctx.delegationDeadline,
        onWait: () => ctx.progress('aguardando outra edição nos mesmos arquivos', 0),
      });
      if (!releaseWrites) return text(ctx.cancelled ? 'Cancelado.' : 'O prazo acabou antes de liberar o escopo de escrita. Esta edição não iniciou.', true);
      ctx.progress('aguardando uma vaga na ponte', 0);
      ctx.writeProcesses = new Set();
      const scopedArgs = args.arquivos?.length && typeof args.prompt === 'string' && args.prompt.trim()
        ? { ...args, _telemetryPrompt: args.prompt,
            prompt: `${args.prompt}\n\nLimite suas alterações a estes caminhos relativos ao cwd: ${JSON.stringify(args.arquivos)}. Se outra alteração for necessária, informe a pendência ao líder.` }
        : args;
      return await execute(toolName, scopedArgs, ctx);
    } catch (error) {
      if (error?.code === 'APO_WORKTREE_MISSING' || error?.code === 'APO_WORKTREE_DENIED') ctx.failureCode = error.code;
      return text(error.message, true);
    } finally {
      if (releaseWrites) {
        if (ctx.writeProcesses?.size) await Promise.all(ctx.writeProcesses);
        releaseWrites();
      }
    }
  }

  async function waitForJob(job) {
    if (job.done) return;
    if (job.waiting) return job.waiting;
    let timer;
    job.waiting = Promise.race([
      job.promise,
      new Promise((resolve) => {
        timer = setTimeout(resolve, deadlineMs);
        timer.unref?.();
      }),
    ]).finally(() => {
      clearTimeout(timer);
      job.waiting = null;
    });
    return job.waiting;
  }

  function startJob(toolName, args, progressToken, tree) {
    const { ctx, cancel, silence } = makeCtx(progressToken);
    ctx.turnBudget = openTurnBudget();
    const job = { id: `t${++jobSeq}-${Date.now().toString(36)}`, tool: toolName, started: Date.now(), done: false, result: null, cancel, silence, ctx };
    job.agentKey = `${process.pid}-${job.id}`;
    job.promptKey = promptKey(args.prompt);
    job.title = String(args.prompt || '').replace(/\s+/g, ' ').slice(0, 150);
    job.taskKey = promptKey(JSON.stringify([job.promptKey, args.cwd || '', args.mode || 'plan', args.arquivos || []]));
    job.scope = { goal: redactAll(String(args.prompt || '').slice(0, 6400)).slice(0, 3200), cwd: typeof args.cwd === 'string' ? args.cwd.slice(0, 1024) : '',
      mode: typeof args.mode === 'string' ? args.mode.slice(0, 24) : 'plan',
      files: Array.isArray(args.arquivos) ? args.arquivos.filter(file => typeof file === 'string').slice(0, 12).map(file => file.slice(0, 256)) : [] };
    job.tree = tree;
    const timeout = tree ? Math.min(900, delegationTimeout(args.timeout_seconds, 900)) : delegationTimeout(args.timeout_seconds, delegationTimeoutS);
    const deadline = job.started + timeout * 1000;
    ctx.delegationDeadline = deadline;
    agentEvent(job, 'in_progress', tree ? 'coordenando as frentes' : 'aguardando uma vaga na ponte');
    job.heartbeat = setInterval(() => agentEvent(job, 'in_progress'), 20000);
    job.heartbeat.unref?.();
    const sendProgress = ctx.progress;
    ctx.progress = (message, progress) => {
      sendProgress(message, progress);
      const activity = String(message || '').slice(0, 180);
      if (activity !== job.activity || Date.now() - (job.progressAt || 0) >= 2000) {
        job.activity = activity;
        job.progressAt = Date.now();
        agentEvent(job, 'in_progress', activity);
      }
    };
    let run;
    if (tree) {
      run = runDelegationTree({ args, ctx, rootId: job.agentKey, deadline,
        runNode: (nodeArgs, child) => execute(toolName, nodeArgs, child),
        onState: node => writeAgentEvent({ id: node.id, parentJob: node.parentId, kind: toolName.slice(4),
          title: node.title, scope: node.scope, startedAt: node.started, deadlineAt: node.deadlineAt, status: node.status, managed: true, detached: !!job.detached,
          ...(node.status === 'failed' ? { workerStarted: !!node.workerStarted } : {}),
          ...(node.status === 'in_progress' ? { activity: node.result } : { result: node.result }) }),
      }).then(out => ({
        ...text(out.report, out.failed),
        ...(out.quota ? { _meta: { apotheosysQuota: out.quota } } : {}),
      }), error => text(error.message, true));
    } else run = executeEdit(toolName, args, ctx);
    let deadlineTimer;
    const expired = new Promise((resolve) => {
      deadlineTimer = setTimeout(() => {
        job.timedOut = true;
        cancel();
        resolve(text(`Prazo de ${timeout}s da delegação encerrado. Confira os arquivos salvos antes de retomar a frente.`, true));
      }, Math.max(0, deadline - Date.now()) + 2000);
      deadlineTimer.unref?.();
    });
    job.promise = Promise.race([run, expired]).catch(error => text(error.message, true)).then((result) => {
      clearTimeout(deadlineTimer);
      clearInterval(job.heartbeat);
      job.done = true;
      job.finished = Date.now();
      job.result = result;
      agentEvent(job, job.timedOut ? 'failed' : job.cancelled || ctx.cancelled ? 'cancelled' : result?.isError ? 'failed' : 'completed');
      // resultado nunca buscado: some depois de um tempo para não acumular
      const t = setTimeout(() => jobs.delete(job.id), JOB_KEEP_MS);
      if (t.unref) t.unref();
      return result;
    });
    return job;
  }

  function writeAgentEvent(event) {
    const file = process.env.APO_DELEGATION_EVENTS_FILE;
    if (!file) return;
    try {
      appendFileSync(file, JSON.stringify({ sessionUpdate: 'bridge_agent', at: Date.now(), ...event }) + '\n');
    } catch {}
  }

  function agentEvent(job, status, activity) {
    if (!/^ask_(claude|gpt|gemini)$/.test(job.tool)) return;
    const result = (job.result?.content || []).filter((entry) => entry.type === 'text').map((entry) => entry.text).join('\n').slice(0, job.tree ? 6400 : 2400);
    const quota = status === 'failed' ? job.result?._meta?.apotheosysQuota : undefined;
    writeAgentEvent({ id: job.agentKey, kind: job.tool.slice(4), promptKey: job.promptKey, title: job.title, startedAt: job.started,
      status, activity, result, quota, managed: true, detached: !!job.detached, deadlineAt: job.ctx.delegationDeadline,
      taskKey: job.taskKey,
      ...(status === 'failed' && !job.tree && !job.timedOut ? { recovery: { ...job.scope, failureCode: job.ctx.failureCode } } : {}),
      ...(job.tree ? { tree: true } : status === 'failed' ? { workerStarted: !!job.ctx.workerStarted } : {}) });
  }

  function pendingNote(job) {
    const d = Math.round(deadlineMs / 1000);
    return text(
      `[TAREFA EM SEGUNDO PLANO: ${job.id}] ${job.tool} passou de ${d}s e continua rodando (o agente NÃO foi interrompido). ` +
        `Use ${STATUS_TOOL} com tarefa: "${job.id}" se precisar do resultado para continuar (até ${d}s por chamada). ` +
        "Enquanto isso, você pode seguir com outras frentes que não dependem dela. Não refaça esta tarefa em outro agente."
    );
  }

  function deliver(job) {
    agentEvent(job, 'delivered');
    jobs.delete(job.id);
    return prefixed(job.result || text("", false), `[tarefa ${job.id} terminou em ${secs(job.finished - job.started)}]\n\n`);
  }

  async function status(args, requestCancelled) {
    const id = args.tarefa ? String(args.tarefa).trim() : "";
    if (!id) {
      const list = [...jobs.values()].map((j) => `${j.id} · ${j.tool} · ${j.done ? "terminou, resultado esperando" : `rodando há ${secs(Date.now() - j.started)}`}`);
      return text(list.length ? list.join("\n") : "Nenhuma tarefa em segundo plano.");
    }
    const job = jobs.get(id);
    if (!job) return text(`Tarefa "${id}" não encontrada: o resultado já foi entregue ou ela expirou.`, true);
    if (args.cancelar === true) {
      jobs.delete(id);
      job.cancelled = true;
      job.cancel();
      return text(`Tarefa ${id} cancelada depois de ${secs(Date.now() - job.started)}.`);
    }
    await waitForJob(job);
    if (requestCancelled()) return;
    if (job.cancelled) return text('A tarefa foi cancelada.');
    if (jobs.get(id) !== job) return text(`Tarefa "${id}" já foi entregue.`, true);
    if (job.done) return deliver(job);
    return text(`[TAREFA AINDA RODANDO: ${id}] há ${secs(Date.now() - job.started)}. Avance nas frentes independentes antes de consultar de novo.`);
  }

  async function handleCall(id, params) {
    const rawName = params && params.name;
    const rawArgs = (params && params.arguments && typeof params.arguments === "object" && params.arguments) || {};
    const progressToken = params && params._meta && params._meta.progressToken;
    const resolved = resolveCall(rawName, rawArgs);
    if (!resolved.toolName && resolved.error) return send({ jsonrpc: "2.0", id, result: text(resolved.error, true) });
    const toolName = resolved.toolName;
    const args = resolved.args;
    const tool = allTools().find((t) => t.name === toolName);
    const isStatus = toolName === STATUS_TOOL && hasBackground();
    if (!tool && !isStatus) return send({ jsonrpc: "2.0", id, error: { code: -32602, message: `Ferramenta desconhecida: ${toolName}` } });
    let answered = false;
    const reply = (result) => {
      if (answered) return;
      answered = true;
      send({ jsonrpc: "2.0", id, result });
    };
    if (isStatus) {
      running.set(id, { cancel: () => (answered = true) });
      try {
        reply(await status(args, () => answered));
      } finally {
        running.delete(id);
      }
      return;
    }
    const started = Date.now();
    let beatCtx = null;
    const beat = progressToken === undefined ? null : setInterval(() => beatCtx && beatCtx.progress(`rodando há ${secs(Date.now() - started)}`, Math.round((Date.now() - started) / 1000)), 15000);
    try {
      const tree = !!tool.inputSchema?.properties?.frentes && Object.hasOwn(args, 'frentes');
      if (tool.background) {
        const job = startJob(toolName, args, progressToken, tree);
        beatCtx = { progress: (m, p) => !answered && progressToken !== undefined && send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: p || 0, message: m } }) };
        // enquanto a chamada original está aberta, cancelar ela cancela a tarefa
        running.set(id, {
          cancel() {
            answered = true;
            if (!job.detached) job.cancel();
          },
        });
        if (deadlineMs > 0) await waitForJob(job);
        else await job.promise;
        if (answered) return;
        if (job.done) {
          agentEvent(job, 'delivered');
          return reply(job.result);
        }
        job.detached = true;
        job.silence();
        jobs.set(job.id, job);
        agentEvent(job, 'in_progress');
        return reply(pendingNote(job));
      }
      const { ctx, cancel } = makeCtx(progressToken);
      beatCtx = ctx;
      running.set(id, {
        cancel() {
          answered = true;
          cancel();
        },
      });
      reply(await execute(toolName, args, ctx));
    } finally {
      if (beat) clearInterval(beat);
      running.delete(id);
    }
  }

  function dispatch(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    const { id, method, params } = msg;
    if (method === "notifications/cancelled") {
      const r = params && running.get(params.requestId);
      if (r) r.cancel();
      return;
    }
    if (id === undefined || id === null || typeof method !== "string") return;
    if (method === "initialize")
      return send({
        jsonrpc: "2.0",
        id,
        result: { protocolVersion: (params && params.protocolVersion) || "2025-06-18", capabilities: { tools: { listChanged: false } }, serverInfo: { name, version: version || "2.0.0" } },
      });
    if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
    if (method === "tools/list") return send({ jsonrpc: "2.0", id, result: { tools: listTools() } });
    if (method === "tools/call") return handleCall(id, params);
    return send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Método não suportado: ${method}` } });
  }

  let buf = "";
  let discarding = false;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    if (discarding) {
      // o resto de uma linha grande demais já foi recusada: descarta até o fim dela
      const nl = chunk.indexOf("\n");
      if (nl < 0) return;
      discarding = false;
      chunk = chunk.slice(nl + 1);
    }
    buf += chunk;
    if (buf.length > MAX_LINE && buf.indexOf("\n") < 0) {
      buf = "";
      discarding = true;
      return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Mensagem grande demais" } });
    }
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/^\uFEFF/, "").trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }
      try {
        dispatch(msg);
      } catch (e) {
        send({ jsonrpc: "2.0", id: (msg && msg.id) ?? null, error: { code: -32603, message: e.message } });
      }
    }
  });
  process.stdin.on("error", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.stdout.on("error", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("disconnect", shutdown);
}
