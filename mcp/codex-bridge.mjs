import { readFileSync, unlinkSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import policy from "../lib/codex-policy.js";
import modelPolicy from "../lib/model-policy.js";
import paths from "../lib/workspace-paths.js";
import routing from "../engines/unified.js";
import codex from "../engines/codex.js";
import agentTelemetry from "../lib/codex-agents.js";
import { budgetFromEnv, budgetWatcher, threadContext, threadTotals } from "./lib/codex-budget.mjs";
import { serve, runChild, resolveCwd, safeOption, delegationTimeout, delegationTimeLeft, MAX_TIMEOUT_S, accessLevel, validAddDirs, text, quotaError, conversationContext, executionEnvironment, CONTEXT_PARAM, ESCALATE_TAIL, ESCALATE_PARAM, escalationRequest, escalatedPrompt, prefixed, commitContext, capReply, recordUsage, contextWanted } from "./lib/server.mjs";
import { TREE_PARAM } from './lib/delegation-tree.mjs';
import { WRITE_PARAM } from './lib/agent-writes.mjs';

const CODEX = process.env.CODEX_PATH || "codex";
const DEFAULT_TIMEOUT_S = delegationTimeout(process.env.CODEX_TIMEOUT_S, 900);
const LIMIT = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|hit your (usage |rate )?limit|quota (exceeded|exhausted|reached)|exceeded (your |the )?(current )?quota|(usage|credits?) exhausted|resource_exhausted|(status|http|error|code)\W{0,3}429|429 too many|too many requests|out of (credits|usage)/i;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
const { policy: modelLimits, catalog: modelCatalog } = modelPolicy.fromEnv();
let catalog = [];
try { catalog = JSON.parse(process.env.CODEX_MODELS || "[]"); } catch {}
catalog = modelPolicy.filterChoices(catalog, modelLimits, 'gpt');
const tierModels = routing.modelsFromChoices(catalog).codex;
// depois de bater o limite, não tenta de novo até a hora de voltar (evita turnos perdidos)
const LIMIT_LOCK_MS = 30 * 60 * 1000;
let limitUntil = 0;

const REUSE_IDLE_MS = Math.max(0, Number(process.env.CODEX_REUSE_IDLE_S ?? 1800)) * 1000;
const REUSE_MAX_TURNS = Math.max(1, Number(process.env.CODEX_REUSE_MAX_TURNS ?? 8));
// sessão do agente que já passou deste contexto não é continuada: cada passo dela reenviaria o
// histórico inteiro (um agente com 150k de histórico e 50 passos gasta ~7M de tokens)
const REUSE_MAX_CTX = Math.max(10000, Number(process.env.CODEX_REUSE_MAX_CTX ?? 60000));
const sessions = new Map();
const busySessions = new Set();

// orçamento de cada agente GPT (apotheosys.agents.budget.*): ver lib/codex-budget.mjs
const BUDGET = budgetFromEnv(process.env);
const WRAP_UP = (why) =>
  `ORÇAMENTO ESGOTADO (${why}). Não use mais nenhuma ferramenta. Responda agora, só com o que já levantou, neste formato curto: ` +
  "RESUMO (até 5 linhas) · ARQUIVOS alterados · PENDÊNCIAS (o que faltou, específico o bastante para outra chamada continuar).";

function reusable(key, wantNew) {
  const c = sessions.get(key);
  if (wantNew || !c || busySessions.has(c.id)) return null;
  if (Date.now() - c.at > REUSE_IDLE_MS || c.turns >= REUSE_MAX_TURNS) {
    sessions.delete(key);
    return null;
  }
  return c;
}

function parseEvents(raw) {
  const res = { threadId: "", message: "", error: "", usage: null };
  for (const line of String(raw || "").split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("{")) continue;
    let ev;
    try {
      ev = JSON.parse(s);
    } catch {
      continue;
    }
    if (ev.type === "thread.started" && /^[\w-]{8,80}$/.test(String(ev.thread_id || ""))) res.threadId = String(ev.thread_id);
    else if (ev.type === "item.completed" && ev.item && ev.item.type === "agent_message" && typeof ev.item.text === "string") res.message = ev.item.text.trim();
    else if (ev.type === "turn.completed" && ev.usage) res.usage = ev.usage;
    else if ((ev.type === "error" || ev.type === "turn.failed") && (ev.message || (ev.error && ev.error.message))) res.error = String(ev.message || ev.error.message);
  }
  return res;
}

const TOOLS = [
  {
    name: "ask_gpt",
    background: true,
    description:
      "Delega uma tarefa para um agente GPT (Codex CLI, conta do ChatGPT do usuário). Bom para código, " +
      "depuração, raciocínio e segunda opinião. Mande um pacote enxuto: objetivo, critério de pronto, caminhos " +
      "dos arquivos. mode 'plan' só lê; 'edit' pode editar arquivos e rodar comandos no projeto, se o usuário liberou.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Tarefa completa para o agente GPT." },
        cwd: { type: "string", description: "Pasta do projeto (caminho absoluto)." },
        mode: { type: "string", enum: ["plan", "edit"], description: "plan (padrão) só lê; edit pode editar." },
        model: { type: "string", description: "Modelo opcional do Codex. Padrão: o configurado no Codex." },
        effort: { type: "string", enum: EFFORTS, description: "Esforço de raciocínio opcional: low para tarefa simples, high para a difícil." },
        timeout_seconds: { type: "number", description: `Limite em segundos. Padrão: ${DEFAULT_TIMEOUT_S}. Máximo: ${MAX_TIMEOUT_S}, sujeito ao orçamento do chat.` },
        nova_conversa: {
          type: "boolean",
          description: "Por padrão chamadas seguidas continuam a mesma sessão do Codex (ele lembra o que já leu e gasta menos). Use true para uma tarefa sem relação com a anterior.",
        },
        ...CONTEXT_PARAM,
        ...ESCALATE_PARAM,
        ...TREE_PARAM,
        ...WRITE_PARAM,
      },
      required: ["prompt"],
    },
  },
];

async function askGpt(a, ctx) {
  if (!a.prompt || typeof a.prompt !== "string") return text("Falta o 'prompt'.", true);
  const cwd = resolveCwd(a.cwd ? paths.normalizeText(a.cwd) : undefined);
  const intent = routing.classify(a.prompt).tier;
  const selected = tierModels[intent === "rapido" && a.mode === "edit" ? "construcao" : intent];
  let model = safeOption(a.model, "model") || (selected && selected.model) || null;
  const timeout = delegationTimeout(a.timeout_seconds, DEFAULT_TIMEOUT_S);
  const timeLeft = delegationTimeLeft(ctx, timeout);
  if (!timeLeft()) return text(`Tempo esgotado (${timeout}s).`, true);
  const access = accessLevel();
  const editing = a.mode === "edit" && access !== "plan" && access !== "ask";
  const outFile = join(tmpdir(), `apotheosys-gpt-${randomUUID()}.txt`);
  const sandbox = editing ? (access === "full" ? "full" : "workspace-write") : "read-only";
  if (Date.now() < limitUntil) {
    const mins = Math.ceil((limitUntil - Date.now()) / 60000);
    return quotaError(`LIMITE: o GPT atingiu o limite de uso da conta há pouco (tento de novo em ~${mins} min). Delegue esta parte para outra IA conectada.`, 'gpt', limitUntil);
  }
  // Match reasoning to the task; never inherit an expensive global effort silently.
  let effort = safeOption(a.effort, "effort") || (selected && selected.effort) || (a.mode === "edit" ? "medium" : "low");
  if (effort && !EFFORTS.includes(effort)) return text(`Esforço inválido: ${effort}.`, true);
  try { ({ model, effort } = modelPolicy.resolve('gpt', model, effort, modelCatalog, modelLimits, { explicitModel: !!a.model, explicitEffort: !!a.effort })); }
  catch (e) { return text(e.message, true); }
  const key = [cwd, sandbox, model || "", effort || ""].join("|");
  const prev = reusable(key, a.nova_conversa === true);
  if (prev) busySessions.add(prev.id);
  const argsFor = (resume) => {
    const args = ["exec", "--json", "--skip-git-repo-check", "-o", outFile];
    if (ctx.treeWorker || modelPolicy.restricted(modelLimits, 'gpt')) args.push('-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false');
    if (sandbox !== "full") args.push("-s", sandbox);
    if (model) args.push("-m", model);
    if (effort) args.push("-c", `model_reasoning_effort="${effort}"`);
    validAddDirs().forEach((d) => args.push("--add-dir", d));
    if (resume) args.push("resume", resume);
    args.push(...policy.policyArgs(editing ? access : "plan", sandbox));
    args.push("-");
    return args;
  };
  // escada de escalonamento por esforço (o modelo do Codex é o configurado nele)
  const supported = catalog.find((m) => m.value === `gpt:${model}` || Object.values(m.ids || {}).includes(model));
  // max/ultra remain available by explicit choice, never automatic escalation.
  const LADDER = (supported && supported.efforts && supported.efforts.length ? supported.efforts : ["minimal", "low", "medium", "high", "xhigh"]).filter((e) => e !== "max" && e !== "ultra");
  const at = LADDER.indexOf(effort || "medium");
  const nextEffort = a.escalar !== false && at >= 0 && at < LADDER.length - 1 ? LADDER[Math.max(at + 1, LADDER.indexOf("medium"))] : null;
  const tail = ctx.treeWorker ? '' : (modelPolicy.restricted(modelLimits, 'gpt') ? modelPolicy.guidance(modelLimits, modelCatalog) :
    "\n\nSe este pacote contiver partes independentes e substanciais, divida com seus agentes GPT nativos (spawn_agent ou equivalente disponível), até 3 frentes com nomes, critérios de pronto e arquivos distintos. " +
    "Aguarde todos e consolide os resultados; não crie agentes para uma parte pequena. Prefira Luna para leitura delimitada, Sol para código, e Astra somente quando necessário; respeite os modelos disponíveis e a escolha explícita do usuário. " +
    "Quando a ferramenta exigir, use fork_turns=none para escolher outro modelo e mande só o pacote da parte. Agentes não devem relançar a tarefa inteira nem dividir recursivamente sem necessidade.") +
    "\n\nFique no escopo do pacote acima: leia só o que a tarefa precisa (busque o trecho em vez de abrir arquivo inteiro, não rode a suíte toda sem necessidade) e pare assim que o critério de pronto for atingido." +
    (nextEffort ? ESCALATE_TAIL : "") +
    "\n\nNo final, responda só neste formato curto: RESUMO (até 5 linhas) · ARQUIVOS alterados · PENDÊNCIAS.";
  const note = a.mode === "edit" && !editing ? "\n\n[O usuário não liberou edição agora: só leia e proponha.]" : "";
  ctx.progress(prev ? "GPT trabalhando (continuando a sessão)" : "GPT trabalhando");
  const record = (u, threadId) => {
    const file = threadId && codex.findRollout(threadId);
    const info = file && codex.rolloutInfo(file);
    if (u) recordUsage({ engine: "gpt", model: (info && info.model) || model || "GPT (padrão do Codex)", input: Math.max(0, (u.input_tokens || 0) - (u.cached_input_tokens || 0)), cacheRead: u.cached_input_tokens, output: u.output_tokens });
  };
  try {
    const environment = ctx.treeWorker ? '' : await executionEnvironment(cwd);
    const run = (resume, input, limits, timeoutMs) => {
      try { unlinkSync(outFile); } catch {}
      const w = budgetWatcher(limits || BUDGET);
      const file = process.env.APO_AGENT_EVENTS_FILE;
      const tracker = file && !ctx.treeWorker ? new agentTelemetry.CodexAgents({ env: process.env, requestPrompt: a._telemetryPrompt || a.prompt,
        onUpdate: (update) => { try { appendFileSync(file, JSON.stringify(update) + "\n", { mode: 0o600 }); } catch {} },
      }) : null;
      if (tracker) tracker.start();
      return runChild(CODEX, argsFor(resume), { cwd, input, timeoutMs: Math.max(1, Math.min(timeLeft(), timeoutMs || Infinity)), ctx,
        onStdout: (chunk, stop) => { if (tracker) tracker.onData(chunk); w.onData(chunk, stop); },
      }).then((r) => ({ ...r, watch: w })).finally(() => { if (tracker) tracker.close(); });
    };
    const inputFor = (resume) => paths.normalizeText(conversationContext(key, { fresh: !resume, enabled: contextWanted(a) }) + a.prompt + note + tail) + environment;
    const before = prev ? threadTotals(prev.id) : null;
    let r = await run(prev && prev.id, inputFor(prev && prev.id));
    let resumed = !!prev;
    if (prev && timeLeft() >= 1000 && !r.budget && !r.cancelled && !r.timedOut && !r.spawnError && r.code !== 0 && /no (rollout|session|conversation|thread)[^\n]{0,40}found|thread\/resume failed|list_turns is not supported/i.test(r.err + r.out)) {
      sessions.delete(key);
      resumed = false;
      r = await run(null, inputFor(null));
    }
    if (r.cancelled) return text("Cancelado.", true);
    if (r.spawnError) return text(`Falha ao iniciar o Codex (${CODEX}): ${r.err}`, true);
    if (r.budget || r.timedOut) {
      // orçamento estourado: o processo parou sem turn.completed, então o gasto vem do rollout;
      // depois um fechamento curto na mesma thread (sem ferramentas) entrega o que já foi feito
      const why = r.budget || `${Math.round(timeout / 60)} min`;
      const tid = r.watch.threadId;
      sessions.delete(key);
      const after = threadTotals(tid);
      if (after) {
        const b = resumed && before ? before : { input: 0, cached: 0, output: 0 };
        record({ input_tokens: Math.max(0, after.input - b.input), cached_input_tokens: Math.max(0, after.cached - b.cached), output_tokens: Math.max(0, after.output - b.output) });
      }
      let partial = r.watch.lastMessage;
      if (tid && timeLeft() >= 1000) {
        ctx.progress(`GPT atingiu o orçamento (${why}); pedindo o resumo do que já fez`);
        const wrap = await run(tid, WRAP_UP(why), { steps: 2, ctx: 0 }, 180000);
        const we = parseEvents(wrap.out);
        record(we.usage, we.threadId || tid);
        let msg = "";
        try {
          msg = readFileSync(outFile, "utf8").trim();
        } catch {}
        partial = msg || we.message || wrap.watch.lastMessage || partial;
      }
      return text(`[O agente GPT parou no orçamento (${why}). Não relance a mesma tarefa inteira: se faltou algo, mande só a pendência, mais específica.]\n\n${capReply(partial || "Ele não chegou a escrever um resumo.")}`, !partial);
    }
    const events = parseEvents(r.out);
    record(events.usage, events.threadId);
    if (!ctx.treeWorker && r.code === 0 && events.usage && events.threadId) {
      // sessão grande não é continuada: a próxima chamada começa limpa (mais barato que reenviar tudo)
      const c = threadContext(events.threadId);
      if (c && c > REUSE_MAX_CTX) sessions.delete(key);
      else sessions.set(key, { id: events.threadId, at: Date.now(), turns: resumed && prev ? prev.turns + 1 : 1 });
    }
    let last = "";
    try {
      last = readFileSync(outFile, "utf8").trim();
    } catch {}
    last = last || events.message;
    if (r.code === 0 && last) {
      const out = last;
      if (!ctx.treeWorker) commitContext(key);
      const esc = a.escalar !== false ? escalationRequest(out) : null;
      if (esc === null) return text((resumed ? "[continuei a sessão anterior com o GPT; use nova_conversa: true para uma tarefa nova]\n\n" : "") + capReply(out));
      const from = effort || "medium";
      if (!nextEffort) return text(`[O GPT (esforço ${from}) pediu um modelo maior, mas este já é o esforço máximo. O que ele disse:]\n\n${esc}`);
      ctx.progress(`GPT pediu escalonamento: esforço ${from} -> ${nextEffort}`);
      const escalationModel = supported && supported.ids ? supported.ids[nextEffort] || supported.ids.default || model : model;
      const up = await askGpt({ ...a, model: escalationModel, _telemetryPrompt: a._telemetryPrompt || a.prompt, effort: nextEffort, nova_conversa: true, prompt: escalatedPrompt(a.prompt, `o GPT com esforço ${from}`, esc) }, ctx);
      return prefixed(up, `[escalei o GPT de esforço ${from} para ${nextEffort}: ${esc.split(/\r?\n/)[0].slice(0, 200)}]\n\n`);
    }
    if (LIMIT.test(r.err + r.out + last)) {
      limitUntil = Date.now() + LIMIT_LOCK_MS;
      const failure = `Codex saiu com código ${r.code}.\n${last || events.error || r.out.trim().slice(-2000)}\n${r.err.trim().slice(-2000)}`.trim();
      return quotaError(`${failure}\n\nLIMITE: o GPT atingiu o limite de uso da conta. Delegue esta parte para outra IA conectada.`, 'gpt', limitUntil);
    }
    const hint = policy.failureHint(r.err + r.out + " " + r.code);
    return text(`Codex saiu com código ${r.code}.\n${last || events.error || r.out.trim().slice(-2000)}\n${r.err.trim().slice(-2000)}${hint}`.trim(), true);
  } finally {
    if (prev) busySessions.delete(prev.id);
    try {
      unlinkSync(outFile);
    } catch {}
  }
}

serve({ name: "codex-bridge", tools: TOOLS, maxConcurrent: 3, delegationTimeoutS: DEFAULT_TIMEOUT_S, call: (name, args, ctx) => askGpt(args, ctx) });
