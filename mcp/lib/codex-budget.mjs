// Orçamento dos agentes GPT (ask_gpt). Antes só os agentes do Claude tinham orçamento (hook
// PreToolUse do Claude Code); os do GPT rodavam sem teto de passos, contexto ou tempo, e uma
// revisão com 2 a 4 agentes chegava a gastar milhões de tokens. Aqui o --json do Codex é
// acompanhado enquanto roda: passou do orçamento, a ponte para o processo.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let rollout = null;
try {
  rollout = require("../../engines/codex.js");
} catch {}

const STEP_TYPES = new Set(["command_execution", "file_change", "mcp_tool_call", "web_search"]);

function budgetNum(v, d) {
  const n = Number(v ?? d);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// apotheosys.agents.budget.* chega por env; 0 desliga aquele limite
export function budgetFromEnv(env) {
  const e = env || {};
  return {
    steps: budgetNum(e.APO_AGENT_STEPS, 0),
    ctx: budgetNum(e.APO_AGENT_CTX, 0),
    minutes: budgetNum(e.APO_AGENT_MIN, 0),
  };
}

function info(threadId) {
  if (!rollout || !threadId) return null;
  try {
    const file = rollout.findRollout(threadId, process.env);
    return file ? rollout.rolloutInfo(file) : null;
  } catch {
    return null;
  }
}

// contexto ocupado pela thread agora (último pedido ao modelo), pelo rollout do Codex
export function threadContext(threadId) {
  const i = info(threadId);
  return i ? i.context : null;
}

// soma da thread inteira: { input, cached, output }
export function threadTotals(threadId) {
  const i = info(threadId);
  return i ? i.totals : null;
}

// acompanha o --json do Codex: conta os passos (ferramentas) e confere o contexto a cada 3 passos.
// Estourou: chama stop(motivo). Guarda a thread e a última mensagem do agente.
export function budgetWatcher(limits, contextOf = threadContext) {
  let buf = "";
  const st = { steps: 0, threadId: "", lastMessage: "" };
  st.onData = (chunk, stop) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("{")) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      if (ev.type === "thread.started" && ev.thread_id) st.threadId = String(ev.thread_id);
      if (ev.type !== "item.completed" || !ev.item) continue;
      if (ev.item.type === "agent_message" && typeof ev.item.text === "string") st.lastMessage = ev.item.text.trim();
      if (!STEP_TYPES.has(ev.item.type)) continue;
      st.steps++;
      if (limits.steps && st.steps >= limits.steps) return stop(`${st.steps} passos`);
      if (limits.ctx && st.steps % 3 === 0) {
        const c = contextOf(st.threadId);
        if (c && c > limits.ctx) return stop(`contexto de ${Math.round(c / 1000)}k tokens`);
      }
    }
  };
  return st;
}
