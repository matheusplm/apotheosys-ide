'use strict';
// Relatório de gasto: lê as conversas salvas e mede, por pedido, quantos tokens os modelos
// processaram, quanto veio do cache, quantas ferramentas rodaram e quantas leituras repetiram
// um arquivo já lido no mesmo pedido. Compara dois períodos (antes e depois de uma data) para
// saber se uma mudança de economia de contexto funcionou.
const path = require('path');

const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function readPath(u) {
  const raw = (u.rawInput && typeof u.rawInput === 'object' && u.rawInput) || (u.args && typeof u.args === 'object' && u.args) || {};
  const p = raw.file_path || raw.path || raw.Path || raw.notebook_path || raw.AbsolutePath || (Array.isArray(u.locations) && u.locations[0] && u.locations[0].path);
  return typeof p === 'string' && p ? p.replace(/\\/g, '/').toLowerCase() : null;
}

// o modo unificado chama o Gemini de "agy"; para o relatório é a mesma IA
const normEngine = (e) => (e === 'agy' ? 'gemini' : e || 'desconhecida');

// Divide os eventos de uma conversa em pedidos (do "user" até o "turnEnd").
function turnsOf(session) {
  const out = [];
  let cur = null;
  const fallbackAt = n(session.updated) || n(session.created) || 0;
  for (const e of session.events || []) {
    if (!e) continue;
    if (e.type === 'user') {
      cur = { tools: new Map(), reads: new Map(), engine: null };
      continue;
    }
    if (!cur) continue;
    if (e.type === 'update' && e.update) {
      const u = e.update;
      if (u.sessionUpdate === 'engine_selected' && u.engine) cur.engine = u.engine;
      if (/^tool_call/.test(u.sessionUpdate || '') && u.toolCallId && !cur.tools.has(u.toolCallId) && (u.kind || u.name)) {
        if (/^(agent|gemini|claude|gpt)$/.test(u.kind || '')) cur.tools.set(u.toolCallId, 'agent');
        else {
          cur.tools.set(u.toolCallId, u.kind || 'other');
          if (u.kind === 'read') {
            const p = readPath(u);
            if (p) cur.reads.set(p, (cur.reads.get(p) || 0) + 1);
          }
        }
      }
      continue;
    }
    if (e.type === 'turnEnd') {
      const us = e.usage || {};
      const ownTokens = n(us.input) + n(us.cacheRead) + n(us.cacheWrite) + n(us.output);
      // agentes das pontes (ask_claude, ask_gpt, ask_gemini): somados como no histórico da
      // conversa (sessions.addSpend), e atribuídos à IA de cada agente
      const agentSpend = {};
      let agentTokens = 0;
      let agentCache = 0;
      if (e.agents && typeof e.agents === 'object') {
        for (const [eng, a] of Object.entries(e.agents)) {
          const t = n(a && a.tokens);
          if (!t) continue;
          const key = `${normEngine(eng)} (agentes)`;
          const prev = agentSpend[key] || { tokens: 0, cacheRead: 0 };
          prev.tokens += t;
          prev.cacheRead += n(a.cacheRead);
          agentSpend[key] = prev;
          agentTokens += t;
          agentCache += n(a.cacheRead);
        }
      }
      const tokens = ownTokens + agentTokens;
      let rereads = 0;
      const reread = {};
      for (const [p, c] of cur.reads) {
        if (c > 1) {
          rereads += c - 1;
          reread[p] = c - 1;
        }
      }
      if (tokens > 0) {
        out.push({
          at: n(e.at) || fallbackAt,
          engine: normEngine(e.engine || cur.engine),
          dated: n(e.at) > 0,
          tokens,
          ownTokens,
          ownSpend: us.byEngine,
          agentSpend,
          cacheRead: n(us.cacheRead) + agentCache,
          output: n(us.output),
          tools: [...cur.tools.values()].filter((k) => k !== 'agent').length,
          agents: [...cur.tools.values()].filter((k) => k === 'agent').length,
          rereads,
          reread,
        });
      }
      cur = null;
    }
  }
  return out;
}

function median(xs) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function summarize(turns) {
  const tokens = turns.reduce((a, t) => a + t.tokens, 0);
  const cache = turns.reduce((a, t) => a + t.cacheRead, 0);
  const byEngine = {};
  const add = (key, tokens) => {
    if (!tokens) return;
    const b = byEngine[key] || (byEngine[key] = { turns: 0, tokens: 0 });
    b.turns += 1;
    b.tokens += tokens;
  };
  for (const t of turns) {
    const own = t.ownSpend || { [t.engine]: { tokens: t.ownTokens ?? t.tokens } };
    const byEngine = new Map();
    for (const [engine, usage] of Object.entries(own)) {
      const key = normEngine(engine);
      byEngine.set(key, (byEngine.get(key) || 0) + n(usage?.tokens));
    }
    for (const [key, tokens] of byEngine) add(key, tokens);
    for (const [key, a] of Object.entries(t.agentSpend || {})) add(key, a.tokens);
  }
  const k = turns.length || 1;
  return {
    turns: turns.length,
    tokens,
    meanTokens: Math.round(tokens / k),
    medianTokens: Math.round(median(turns.map((t) => t.tokens))),
    cachePct: tokens ? Math.round((cache / tokens) * 100) : 0,
    toolsPerTurn: Math.round((turns.reduce((a, t) => a + t.tools, 0) / k) * 10) / 10,
    rereadsPerTurn: Math.round((turns.reduce((a, t) => a + t.rereads, 0) / k) * 10) / 10,
    undated: turns.filter((t) => !t.dated).length,
    agentsPerTurn: Math.round((turns.reduce((a, t) => a + t.agents, 0) / k) * 10) / 10,
    byEngine,
  };
}

// sessions: conversas completas (com events). since/splitAt/until em ms.
function buildSpendReport(sessions, { since, splitAt, until = Date.now() }) {
  const before = [];
  const after = [];
  const convs = [];
  const reread = {};
  for (const s of sessions) {
    if (!s || !Array.isArray(s.events)) continue;
    const turns = turnsOf(s).filter((t) => t.at >= since && t.at <= until);
    if (!turns.length) continue;
    let convTokens = 0;
    for (const t of turns) {
      (t.at < splitAt ? before : after).push(t);
      convTokens += t.tokens;
      if (t.at >= splitAt) for (const [p, c] of Object.entries(t.reread)) reread[p] = (reread[p] || 0) + c;
    }
    convs.push({ id: s.id, title: s.title || '(sem título)', tokens: convTokens, turns: turns.length, perTurn: Math.round(convTokens / turns.length) });
  }
  return {
    since,
    splitAt,
    until,
    before: summarize(before),
    after: summarize(after),
    top: convs.sort((a, b) => b.tokens - a.tokens).slice(0, 10),
    rereadFiles: Object.entries(reread)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([p, c]) => ({ file: p, times: c })),
  };
}

const mi = (v) => (v >= 1e6 ? `${(v / 1e6).toFixed(1).replace('.', ',')} mi` : v >= 1e3 ? `${Math.round(v / 1e3)} mil` : String(v));
const dec = (v) => String(v).replace('.', ',');
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

function delta(a, b, lowerIsBetter = true) {
  if (!a || !b) return '';
  const pct = Math.round(((b - a) / a) * 100);
  if (pct === 0) return ' (igual)';
  const good = lowerIsBetter ? pct < 0 : pct > 0;
  return ` (${pct > 0 ? '+' : ''}${pct}% ${good ? 'melhor' : 'pior'})`;
}

function formatSpendReport(r, names = {}) {
  const A = r.before;
  const B = r.after;
  const L = [];
  L.push('# Relatório de gasto do Apotheosys', '');
  L.push(`Antes: ${day(r.since)} a ${day(r.splitAt)}. Depois: ${day(r.splitAt)} a ${day(r.until)}.`, '');
  L.push('"Tokens" é tudo que os modelos processaram no pedido (entrada, cache e saída): é o que pesa na cota.', '');
  L.push('| | Antes | Depois |', '|---|---|---|');
  L.push(`| Pedidos | ${A.turns} | ${B.turns} |`);
  L.push(`| Tokens no total | ${mi(A.tokens)} | ${mi(B.tokens)} |`);
  L.push(`| Tokens por pedido (média) | ${mi(A.meanTokens)} | ${mi(B.meanTokens)}${delta(A.meanTokens, B.meanTokens)} |`);
  L.push(`| Tokens por pedido (mediana) | ${mi(A.medianTokens)} | ${mi(B.medianTokens)}${delta(A.medianTokens, B.medianTokens)} |`);
  L.push(`| Vindo do cache | ${A.cachePct}% | ${B.cachePct}% |`);
  L.push(`| Ferramentas por pedido | ${dec(A.toolsPerTurn)} | ${dec(B.toolsPerTurn)}${delta(A.toolsPerTurn, B.toolsPerTurn)} |`);
  L.push(`| Releituras por pedido | ${dec(A.rereadsPerTurn)} | ${dec(B.rereadsPerTurn)}${delta(A.rereadsPerTurn, B.rereadsPerTurn)} |`);
  L.push(`| Agentes por pedido | ${dec(A.agentsPerTurn)} | ${dec(B.agentsPerTurn)} |`, '');
  if (A.undated + B.undated) L.push(`${A.undated + B.undated} pedidos são de conversas salvas antes de a hora de cada pedido ser gravada: usam a data da última mensagem da conversa.`, '');
  if (A.turns < 5 || B.turns < 5) L.push('Poucos pedidos em um dos períodos: a comparação ainda não é confiável.', '');

  const engines = [...new Set([...Object.keys(A.byEngine), ...Object.keys(B.byEngine)])];
  if (engines.length) {
    L.push('## Por IA (tokens por pedido)', '', '| IA | Antes | Depois |', '|---|---|---|');
    for (const e of engines) {
      const a = A.byEngine[e];
      const b = B.byEngine[e];
      const fmt = (x) => (x ? `${mi(Math.round(x.tokens / x.turns))} em ${x.turns} pedidos` : '-');
      const base = e.replace(/ \(agentes\)$/, '');
      const label = names[e] || (base !== e && names[base] ? `${names[base]} (agentes)` : e);
      L.push(`| ${label} | ${fmt(a)} | ${fmt(b)} |`);
    }
    L.push('');
  }
  if (r.top.length) {
    L.push('## Conversas que mais gastaram', '', '| Conversa | Tokens | Pedidos | Por pedido |', '|---|---|---|---|');
    r.top.forEach((c) => L.push(`| ${String(c.title).replace(/\|/g, '/').slice(0, 60)} | ${mi(c.tokens)} | ${c.turns} | ${mi(c.perTurn)} |`));
    L.push('');
  }
  if (r.rereadFiles.length) {
    L.push('## Arquivos mais relidos no mesmo pedido (depois)', '');
    r.rereadFiles.forEach((f) => L.push(`- ${path.posix.basename(f.file)}: ${f.times} releituras (${f.file})`));
    L.push('');
  }
  return L.join('\n');
}

module.exports = { turnsOf, buildSpendReport, formatSpendReport, summarize };
