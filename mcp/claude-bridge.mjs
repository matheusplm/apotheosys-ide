import { serve, runChild, resolveCwd, safeOption, delegationTimeout, delegationTimeLeft, MAX_TIMEOUT_S, accessLevel, validAddDirs, text, quotaError, conversationContext, executionEnvironment, CONTEXT_PARAM, ESCALATE_TAIL, ESCALATE_PARAM, escalationRequest, nextRung, escalatedPrompt, prefixed, commitContext, capReply, recordUsage, contextWanted, CLI_RESTRICT } from "./lib/server.mjs";
import { TREE_PARAM } from './lib/delegation-tree.mjs';
import { WRITE_PARAM } from './lib/agent-writes.mjs';
import { claudeAgentBudget, watchClaudeAgent } from './lib/claude-budget.mjs';

import modelPolicy from '../lib/model-policy.js';
import limits from '../limits.js';
const { policy: modelLimits, catalog: modelCatalog } = modelPolicy.fromEnv();
const allowedModels = modelPolicy.filterChoices(modelCatalog.filter(c => c.value.startsWith('claude:')), modelLimits, 'claude');
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// degraus do escalonamento: o agente que responder ESCALAR sobe um
const CLAUDE_LADDER = ["haiku", "sonnet", "opus"].filter(m => !modelPolicy.restricted(modelLimits, 'claude') || allowedModels.some(c => c.value === 'claude:' + m));

const CLAUDE = process.env.CLAUDE_PATH || "claude";
const DEFAULT_TIMEOUT_S = delegationTimeout(process.env.CLAUDE_TIMEOUT_S, 900);
const MODELS = /^(opus|sonnet|haiku|fable|claude-[\w.-]+)$/i;
// depois de bater o limite, não tenta de novo até a hora de voltar (evita turnos perdidos)
const LIMIT_LOCK_MS = 30 * 60 * 1000;
const QUOTA_THRESHOLD = Math.max(0.5, Math.min(1, Number(process.env.APO_QUOTA_THRESHOLD) || 0.95));
let limitUntil = 0;
let limitProtection = '';
const activeQuotaStops = new Set();

const LIMIT = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|hit your (usage |rate )?limit|quota (exceeded|exhausted|reached)|exceeded (your |the )?(current )?quota|(usage|credits?) exhausted|resource_exhausted|(status|http|error|code)\W{0,3}429|429 too many|too many requests|out of (credits|usage)/i;

// Sessão reaproveitada: chamadas seguidas (mesmo cwd, modo, modelo e agente) continuam a mesma
// sessão do Claude com --resume, lendo o histórico do cache em vez de recomeçar do zero.
const REUSE_IDLE_MS = Math.max(0, Number(process.env.CLAUDE_REUSE_IDLE_S ?? 1800)) * 1000;
const REUSE_MAX_TURNS = Math.max(1, Number(process.env.CLAUDE_REUSE_MAX_TURNS ?? 8));
const sessions = new Map();

function reusable(key, wantNew) {
  const c = sessions.get(key);
  if (wantNew || !c) return null;
  if (Date.now() - c.at > REUSE_IDLE_MS || c.turns >= REUSE_MAX_TURNS) {
    sessions.delete(key);
    return null;
  }
  return c;
}

function parseResult(raw) {
  for (const line of String(raw || '').trim().split(/\r?\n/).reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'result' || typeof event.result === 'string') return event;
    } catch {}
  }
  return null;
}

function quotaNotice(event) {
  if (event.type !== 'rate_limit_event') return;
  const info = event.rate_limit_info || {};
  const windows = info.unifiedWindows || { [info.rateLimitType || '']: info };
  const now = Date.now();
  for (const [key, window] of Object.entries(windows)) {
    const used = Number(window?.utilization);
    if (!key || limits.MODEL_WINDOW.test(key) || !Number.isFinite(used) || used < QUOTA_THRESHOLD || used > 1) continue;
    const resetAt = Number(window.resetsAt) * 1000;
    if (resetAt && resetAt <= now) continue;
    const label = /5|five|sess/i.test(key) ? 'janela de 5h' : 'janela semanal';
    limitUntil = resetAt || now + LIMIT_LOCK_MS;
    limitProtection = `O Claude chegou a ${Math.round(used * 100)}% da ${label}. A frente foi encerrada no limite configurado. Os arquivos já salvos foram preservados.`;
    for (const stop of activeQuotaStops) stop(limitProtection);
    return;
  }
}

const TOOLS = [
  {
    name: "ask_claude",
    background: true,
    description:
      "Delega uma tarefa para um agente Claude (Claude Code). Bom para implementar código, refatorar, depurar e " +
      "raciocínio longo com ferramentas. Mande um pacote enxuto: objetivo, critério de pronto, caminhos dos arquivos. " +
      "O agente devolve um resumo. mode 'plan' só lê e propõe; 'edit' pode editar arquivos.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Tarefa completa para o agente Claude." },
        cwd: { type: "string", description: "Pasta do projeto (caminho absoluto)." },
        mode: { type: "string", enum: ["plan", "edit"], description: "plan (padrão) só lê; edit pode editar arquivos." },
        model: { type: "string", description: "opus, sonnet (padrão) ou haiku." },
        effort: { type: 'string', enum: CLAUDE_EFFORTS, description: 'Esforço permitido nas configurações de modelos.' },
        agent: { type: "string", description: "Nome opcional de um agente de .claude/agents para assumir a tarefa." },
        nova_conversa: {
          type: "boolean",
          description: "Abre uma sessão nova por padrão. Use false somente para continuar a mesma frente com o histórico anterior.",
        },
        ...CONTEXT_PARAM,
        ...ESCALATE_PARAM,
        ...TREE_PARAM,
        ...WRITE_PARAM,
        timeout_seconds: { type: "number", description: `Limite em segundos. Padrão: ${DEFAULT_TIMEOUT_S}. Máximo: ${MAX_TIMEOUT_S}, sujeito ao orçamento do chat.` },
      },
      required: ["prompt"],
    },
  },
];

async function askClaude(a, ctx, budget = claudeAgentBudget()) {
  if (!a.prompt || typeof a.prompt !== "string") return text("Falta o 'prompt'.", true);
  const cwd = resolveCwd(a.cwd);
  if (Date.now() < limitUntil) {
    if (limitProtection) return quotaError(limitProtection, 'claude', limitUntil, true);
    const mins = Math.ceil((limitUntil - Date.now()) / 60000);
    return quotaError(`LIMITE: o Claude atingiu o limite de uso da conta há pouco (tento de novo em ~${mins} min). Delegue esta parte para outra IA conectada.`, 'claude', limitUntil);
  }
  // sem modelo pedido: leitura e análise (mode plan) vão no degrau leve; o ESCALAR sobe se não der
  let model = safeOption(a.model, "model") || (a.mode === "edit" ? "sonnet" : "haiku");
  let effort = safeOption(a.effort, 'effort');
  const choice = modelCatalog.find(c => c.value === 'claude:' + model);
  if (effort && !(choice && choice.efforts && choice.efforts.length ? choice.efforts : CLAUDE_EFFORTS).includes(effort)) return text(`Esforço inválido para Claude: ${effort}.`, true);
  try { ({ model, effort } = modelPolicy.resolve('claude', model, effort, modelCatalog, modelLimits, { explicitModel: !!a.model, explicitEffort: !!a.effort })); }
  catch (e) { return text(e.message, true); }
  if (!MODELS.test(model)) return text(`Modelo desconhecido: ${model}. Use opus, sonnet ou haiku.`, true);
  const agent = safeOption(a.agent, "agent");
  if (agent && modelPolicy.restricted(modelLimits, 'claude')) return text('Com limites de modelos ativos, envie o pacote no prompt sem escolher um agente nativo com configuração própria.', true);
  const timeout = delegationTimeout(a.timeout_seconds, DEFAULT_TIMEOUT_S);
  const timeLeft = delegationTimeLeft(ctx, timeout);
  if (!timeLeft()) return text(`Tempo esgotado (${timeout}s).`, true);
  const access = accessLevel();
  const editing = a.mode === "edit" && access !== "plan" && access !== "ask";
  let permission = "plan";
  // Task: o agente pode dividir em subagentes dele (pesquisa paralela, frentes independentes)
  let tools = "Read,Glob,Grep,Task";
  if (editing) {
    permission = access === "full" ? "bypassPermissions" : access === "auto" ? "auto" : "acceptEdits";
    tools = access === "full" || access === "auto" ? "Read,Edit,Write,Glob,Grep,Bash,PowerShell,Task" : "Read,Edit,Write,Glob,Grep,Task";
  }
  const key = [cwd, permission, tools, model, effort || '', agent || ""].join("|");
  // escalonamento: o modelo maior continua a MESMA sessão (já tem o que o anterior leu)
  const prev = a._resumeId ? { id: a._resumeId, turns: 1 } : reusable(key, a.nova_conversa !== false);
  const argsFor = (resume) => {
    const args = ["-p", "--output-format", "stream-json", "--verbose", "--model", model, "--permission-mode", permission];
    if (ctx.treeWorker || CLI_RESTRICT) args.push("--strict-mcp-config", "--disable-slash-commands", "--tools", ctx.treeWorker ? "Read,Glob,Grep" : tools);
    if (effort) args.push('--effort', effort);
    if (ctx.treeWorker || modelPolicy.restricted(modelLimits, 'claude')) args.push('--disallowedTools', 'Agent,Task,TeamCreate');
    if (resume) args.push("--resume", resume);
    validAddDirs().forEach((d) => args.push("--add-dir", d));
    if (agent) args.push("--agent", agent);
    // guarda de economia (o mesmo do orquestrador) também nos agentes
    if (process.env.APO_GUARD_SETTINGS) args.push("--settings", process.env.APO_GUARD_SETTINGS);
    return args;
  };
  const canEscalate = a.escalar !== false && !!nextRung(CLAUDE_LADDER, model.toLowerCase());
  const tail = ctx.treeWorker ? '' :
    "\n\nO pacote acima é o ponto de partida: leia e investigue o que mais precisar no projeto para fazer bem feito. " +
    (modelPolicy.restricted(modelLimits, 'claude') ? 'Execute somente este pacote, sem subagentes nativos. Devolva pendências específicas para o orquestrador dividir pelas pontes validadas.' : "Se a tarefa tiver frentes grandes e independentes, use a ferramenta Task para criar subagentes.") +
    (canEscalate ? ESCALATE_TAIL : "") +
    "\n\nNo final, responda só neste formato curto: RESUMO (até 5 linhas) · ARQUIVOS alterados · PENDÊNCIAS.";
  const note = a.mode === "edit" && !editing ? "\n\n[O usuário não liberou edição agora: só leia e proponha.]" : "";
  const environment = ctx.treeWorker ? '' : await executionEnvironment(cwd);
  ctx.progress(prev ? "Claude trabalhando (continuando a sessão)" : "Claude trabalhando");
  const run = async (resume) => {
    if (limitProtection && Date.now() < limitUntil) return { quota: limitProtection };
    let stopQuota;
    let quota;
    let liveTokens = 0;
    const watch = watchClaudeAgent(budget, event => {
      quotaNotice(event);
      return !!quota;
    }, ctx.turnBudget && (delta => {
      liveTokens += delta;
      ctx.turnBudget.add(delta);
    }));
    try {
      const result = await runChild(CLAUDE, argsFor(resume), {
        cwd,
        env: modelPolicy.restricted(modelLimits, 'claude') ? { CLAUDE_CODE_EFFORT_LEVEL: effort || '' } : undefined,
        input: (a._resumeId ? "" : conversationContext(key, { fresh: !resume, enabled: contextWanted(a) })) + a.prompt + environment + note + tail,
        timeoutMs: Math.max(1, timeLeft()),
        ctx,
        onStdout(chunk, stop) {
          if (!stopQuota) {
            stopQuota = (reason) => {
              quota = reason;
              stop(reason);
            };
            activeQuotaStops.add(stopQuota);
          }
          if (limitProtection && Date.now() < limitUntil) {
            stopQuota(limitProtection);
            return;
          }
          watch.onData(chunk, stop);
        },
      });
      const final = parseResult(result.out);
      const usage = final?.usage || watch.partialUsage();
      recordUsage({ engine: 'claude', model: Object.keys(final?.modelUsage || {})[0] || model, input: usage.input_tokens,
        output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens, cacheWrite: usage.cache_creation_input_tokens, costUsd: final?.total_cost_usd }, ctx, liveTokens);
      return { ...result, final, quota: result.cancelled ? null : quota, partial: watch.lastText() };
    } finally {
      if (stopQuota) activeQuotaStops.delete(stopQuota);
    }
  };
  let r = await run(prev && prev.id);
  let resumed = !!prev;
  // sessão antiga sumiu ("No conversation found"): recomeça uma vez do zero em vez de falhar
  if (prev && timeLeft() >= 1000 && !r.quota && !r.budget && !r.cancelled && !r.timedOut && !r.spawnError && r.code !== 0 && /no conversation found|session not found/i.test(r.err + r.out) && !LIMIT.test(r.err + r.out)) {
    sessions.delete(key);
    resumed = false;
    r = await run(null);
  }
  if (r.quota) return quotaError(r.quota, 'claude', limitUntil, true);
  if (r.cancelled) return text("Cancelado.", true);
  if (r.budget) {
    if (prev && sessions.get(key)?.id === prev.id) sessions.delete(key);
    const progress = r.partial ? `\n\nÚltimo relato do agente:\n${capReply(r.partial)}` : '';
    if (r.turnBudget) return text(r.budget + progress, true);
    ctx.failureCode = 'APO_AGENT_BUDGET';
    return text(`O agente Claude parou no orçamento (${r.budget}). Os arquivos já salvos foram preservados. Confira o que ficou pronto e, se ainda houver trabalho, delegue só a pendência com escopo menor.${progress}`, true);
  }
  if (r.timedOut) return text(`Tempo esgotado (${timeout}s). Os arquivos já salvos foram preservados.`, true);
  if (r.spawnError) return text(`Falha ao iniciar o Claude (${CLAUDE}): ${r.err}`, true);
  const json = r.final;
  if (!ctx.treeWorker && json && json.session_id && /^[\w-]{8,80}$/.test(String(json.session_id))) {
    sessions.set(key, { id: String(json.session_id), at: Date.now(), turns: resumed && prev ? prev.turns + 1 : 1 });
  }
  // sem JSON (versão antiga do claude ou saída inesperada) usa o texto cru
  const out = (json ? String(json.result || "") : r.out.trimStart().startsWith('{') ? '' : r.out).trim();
  const failed = json ? json.is_error === true : false;
  if (r.code === 0 && out && !failed) {
    if (!ctx.treeWorker) commitContext(key);
    const esc = a.escalar !== false ? escalationRequest(out) : null;
    if (esc !== null) {
      const next = nextRung(CLAUDE_LADDER, model.toLowerCase());
      if (!next) return text(`[O agente (${model}) pediu um modelo maior, mas este já é o maior. O que ele disse:]\n\n${capReply(esc)}`);
      ctx.progress(`Claude ${model} pediu escalonamento: subindo para ${next}`);
      // retoma a mesma sessão no modelo maior: manda só os achados, não o pacote e o contexto de novo
      const sid = json && json.session_id && /^[\w-]{8,80}$/.test(String(json.session_id)) ? String(json.session_id) : null;
      const upArgs = sid
        ? {
            ...a,
            model: next,
            _resumeId: sid,
            prompt: `[Você assumiu esta tarefa no lugar do modelo ${model}, que pediu um modelo maior. O que ele já descobriu (confira antes de confiar; continue de onde ele parou, sem refazer):]\n${String(esc).slice(0, 6000)}\n\nTermine a tarefa original.`,
          }
        : { ...a, model: next, nova_conversa: true, prompt: escalatedPrompt(a.prompt, `o modelo ${model}`, esc) };
      const up = await askClaude(upArgs, ctx, budget);
      return prefixed(up, `[escalei de ${model} para ${next}: ${esc.split(/\r?\n/)[0].slice(0, 200)}]\n\n`);
    }
    const cont = resumed ? "[continuei a sessão anterior com o Claude; use nova_conversa: true para uma tarefa nova]\n\n" : "";
    return text(cont + capReply(out));
  }
  const failure = `Claude saiu com código ${r.code}.\n${capReply(out)}\n${r.err.trim().slice(-2000)}`.trim();
  if (!LIMIT.test(r.err + out)) return text(failure, true);
  limitUntil = Date.now() + LIMIT_LOCK_MS;
  limitProtection = '';
  return quotaError(`${failure}\n\nLIMITE: o Claude atingiu o limite de uso da conta. Delegue esta parte para outra IA conectada.`, 'claude', limitUntil);
}

serve({ name: "claude-bridge", tools: TOOLS, maxConcurrent: 3, delegationTimeoutS: DEFAULT_TIMEOUT_S, call: (name, args, ctx) => askClaude(args, ctx) });
