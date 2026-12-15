'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_EVENTS_BYTES = 3 * 1024 * 1024;
const MAX_CONTEXT_SAMPLES = 24;
const CONTEXT_SAMPLE_STEP = 4096;
const SKIP_UPDATES = /^(available_commands_update|config_option_update|current_mode_update|rate_limits|session_info_update)$/;
const INDEX = 'index.json';

function fileStamp(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch {
    return '';
  }
}

function metaOf(s) {
  return {
    id: s.id,
    title: s.title || '(sem título)',
    cwd: s.cwd,
    updated: s.updated,
    orchestratorName: s.orchestratorName || '',
    turns: (s.events || []).filter((e) => e.type === 'user').length,
    spend: s.spend || null,
  };
}

// Soma o gasto de um turno (usage do turnEnd) no total da conversa, por IA. "tokens" é tudo que
// os modelos processaram (entrada, cache e saída).
function addSpend(s, ev) {
  if (!ev) return;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const sp = s.spend && typeof s.spend === 'object' ? s.spend : { tokens: 0, cacheRead: 0, turns: 0, byEngine: {} };
  const u = ev.usage;
  const tokens = u && typeof u === 'object' ? n(u.input) + n(u.cacheRead) + n(u.cacheWrite) + n(u.output) : 0;
  if (tokens) {
    sp.tokens += tokens;
    sp.cacheRead += n(u.cacheRead);
    const byEngine = u.byEngine || { [ev.engine || 'desconhecida']: { tokens, cacheRead: u.cacheRead } };
    for (const [engine, usage] of Object.entries(byEngine)) {
      if (!n(usage.tokens)) continue;
      const be = sp.byEngine[engine] || (sp.byEngine[engine] = { tokens: 0, turns: 0 });
      be.tokens += n(usage.tokens);
      be.cacheRead = (be.cacheRead || 0) + n(usage.cacheRead);
      be.turns += 1;
    }
  }
  // agentes das pontes (ask_claude, ask_gpt, ask_gemini): entram no total, separados por IA
  const agents = ev.agents && typeof ev.agents === 'object' ? ev.agents : null;
  let agentTokens = 0;
  if (agents) {
    Object.entries(agents).forEach(([eng, a]) => {
      const t = n(a && a.tokens);
      if (!t) return;
      agentTokens += t;
      sp.tokens += t;
      sp.cacheRead += n(a.cacheRead);
      const key = `${eng} (agentes)`;
      const be = sp.byEngine[key] || (sp.byEngine[key] = { tokens: 0, turns: 0 });
      be.tokens += t;
      be.cacheRead = (be.cacheRead || 0) + n(a.cacheRead);
      be.turns += 1;
    });
  }
  if (tokens || agentTokens) {
    sp.turns += 1;
    s.spend = sp;
  }
}

function recordContextSample(events, update) {
  const bucket = (used) => Math.floor((Number(used) || 0) / CONTEXT_SAMPLE_STEP);
  const samples = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === 'user' || event.type === 'turnEnd') break;
    const last = event.type === 'update' && event.update;
    if (last?.sessionUpdate !== 'usage_update') continue;
    if (!samples.length && last.size === update.size && last.engine === update.engine && bucket(last.used) === bucket(update.used)) {
      events.splice(i, 1);
      break;
    }
    samples.push(i);
  }
  if (samples.length >= MAX_CONTEXT_SAMPLES) events.splice(samples.at(-2), 1);
  events.push({ type: 'update', update: { ...update, at: update.at ?? Date.now() } });
}

function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

class SessionStore {
  constructor(dir, { version } = {}) {
    this.dir = dir;
    this.version = version;
    this.index = null;
    fs.mkdirSync(dir, { recursive: true });
    this.cleanOrphanTmp();
  }

  // atomicWrite deixa um .tmp se o processo morrer entre a escrita e o rename
  cleanOrphanTmp() {
    const cutoff = Date.now() - 3600 * 1000;
    let names = [];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith('.tmp'));
    } catch {
      return;
    }
    for (const n of names) {
      const f = path.join(this.dir, n);
      try {
        if (fs.statSync(f).mtimeMs < cutoff) fs.unlinkSync(f);
      } catch {}
    }
  }

  file(id) {
    return path.join(this.dir, `${String(id).replace(/[^\w-]/g, '')}.json`);
  }

  create(meta) {
    const now = Date.now();
    return {
      id: `${new Date(now).toISOString().slice(0, 10)}-${crypto.randomBytes(4).toString('hex')}`,
      title: '',
      created: now,
      updated: now,
      engines: {},
      transcript: [],
      events: [],
      ...(this.version ? { createdWithVersion: this.version } : {}),
      ...meta,
    };
  }

  record(s, ev) {
    if (!s) return;
    if (ev.type === 'update') {
      const u = ev.update || {};
      if (SKIP_UPDATES.test(u.sessionUpdate || '')) return;
      if (u.sessionUpdate === 'usage_update') {
        recordContextSample(s.events, u);
        s.updated = Date.now();
        return;
      }
      if (u.sessionUpdate === 'subagents_status') {
        let i = s.events.length - 1;
        for (; i >= 0; i--) {
          const previous = s.events[i];
          if (previous.type === 'user' || previous.type === 'turnEnd') { i = -1; break; }
          if (previous.type === 'update' && previous.update.sessionUpdate === u.sessionUpdate) break;
        }
        if (i >= 0) s.events.splice(i, 1);
      }
      const last = s.events[s.events.length - 1];
      if (
        last &&
        last.type === 'update' &&
        /^agent_(message|thought)_chunk$/.test(u.sessionUpdate) &&
        last.update.sessionUpdate === u.sessionUpdate &&
        last.update.content &&
        u.content &&
        last.update.content.type === 'text' &&
        u.content.type === 'text'
      ) {
        last.update = { ...last.update, content: { type: 'text', text: last.update.content.text + u.content.text } };
        s.updated = Date.now();
        return;
      }
      s.events.push({ type: 'update', update: u });
    } else {
      if (ev.type === 'turnEnd' || ev.type === 'user') {
        if (ev.type === 'turnEnd') addSpend(s, ev);
        ev = {
          ...ev,
          at: ev.at ?? Date.now(),
          ...(this.version && !ev.appVersion ? { appVersion: this.version } : {}),
        };
      }
      s.events.push(ev);
    }
    s.updated = Date.now();
  }

  shrink(s) {
    let json = JSON.stringify(s);
    if (Buffer.byteLength(json) <= MAX_EVENTS_BYTES) return json;
    s.events = s.events.filter((e) => !(e.type === 'update' && e.update.sessionUpdate === 'agent_thought_chunk'));
    s.events.forEach((e) => {
      if (e.type === 'update' && e.update.rawOutput) e.update = { ...e.update, rawOutput: { output: String(e.update.rawOutput.output || '').slice(0, 2000) } };
      if (e.type === 'update' && Array.isArray(e.update.content)) e.update = { ...e.update, content: undefined };
    });
    json = JSON.stringify(s);
    let size = Buffer.byteLength(json);
    if (size <= MAX_EVENTS_BYTES) return json;

    // Mantém os marcos da árvore e tira primeiro a telemetria repetida das ferramentas.
    const agents = new Map();
    const recentUsage = new Set();
    for (const event of s.events) {
      const u = event.type === 'update' && event.update;
      if (event.type === 'user') recentUsage.clear();
      if (u?.sessionUpdate === 'usage_update') recentUsage.add(event);
      if (!u?.toolCallId) continue;
      if (/^(agent|claude|gemini|gpt)$/.test(u.kind || '') && !agents.has(u.toolCallId)) {
        agents.set(u.toolCallId, { first: event });
      }
      if (agents.has(u.toolCallId)) agents.get(u.toolCallId).last = event;
    }
    const milestones = new Set([...agents.values()].flatMap(({ first, last }) => [first, last]));
    s.events = s.events.filter((event) => {
      if (size <= MAX_EVENTS_BYTES || event.type !== 'update' || milestones.has(event) || recentUsage.has(event) ||
          /^(agent_message_chunk|engine_selected|gate_status|subagents_status|codex_agents)$/.test(event.update.sessionUpdate)) return true;
      size -= Buffer.byteLength(JSON.stringify(event)) + 1;
      return false;
    });
    if (size > MAX_EVENTS_BYTES && Array.isArray(s.transcript)) {
      const before = Buffer.byteLength(JSON.stringify(s.transcript));
      s.transcript = s.transcript.slice(-20);
      size -= before - Buffer.byteLength(JSON.stringify(s.transcript));
    }
    // Se os próprios pedidos e respostas ocuparem o arquivo, encurta respostas antigas
    // sem retirar os pedidos, os encerramentos nem a posição da resposta na conversa.
    for (const event of s.events) {
      if (size <= MAX_EVENTS_BYTES) break;
      const u = event.type === 'update' && event.update;
      const text = u?.sessionUpdate === 'agent_message_chunk' && u.content?.text;
      if (typeof text !== 'string' || text.length <= 680) continue;
      const shortened = text.slice(0, 350) + '\n[…resposta longa abreviada no histórico…]\n' + text.slice(-250);
      size -= Buffer.byteLength(JSON.stringify(text)) - Buffer.byteLength(JSON.stringify(shortened));
      event.update = { ...u, content: { ...u.content, text: shortened } };
    }
    return JSON.stringify(s);
  }

  // impressão barata do que muda numa sessão; saveSession é chamado de muitos pontos
  // (fim de turno, troca de engine, abrir histórico...) e regravar MBs sem mudança é desperdício
  fingerprint(s) {
    const tr = Array.isArray(s.transcript) ? s.transcript : [];
    const lastTr = tr.length ? String((tr[tr.length - 1] && tr[tr.length - 1].text) || '').length : 0;
    const lastChunk = s.events[s.events.length - 1]?.update?.content?.text?.length || 0;
    return [s.updated, s.events.length, lastChunk, s.title, s.orchestrator, s.orchestratorName, s.paused?.at, tr.length, lastTr, JSON.stringify(s.engines || {})].join('|');
  }

  save(s) {
    if (!s || !Array.isArray(s.events) || !s.events.some((e) => e.type === 'user')) return;
    const fp = this.fingerprint(s);
    if (!this.savedPrints) this.savedPrints = new Map();
    if (this.savedPrints.get(s.id) === fp && fs.existsSync(this.file(s.id))) return;
    atomicWrite(this.file(s.id), this.shrink(s));
    this.savedPrints.set(s.id, this.fingerprint(s));
    this.loadIndex(s);
  }

  load(id) {
    try {
      return JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
    } catch {
      return null;
    }
  }

  remove(id) {
    try {
      fs.unlinkSync(this.file(id));
    } catch {}
    this.indexStamp = null;
    this.loadIndex();
  }

  sessionFiles() {
    try {
      return fs.readdirSync(this.dir).filter((n) => n.endsWith('.json') && n !== INDEX);
    } catch {
      return [];
    }
  }

  loadIndex(saved) {
    const indexFile = path.join(this.dir, INDEX);
    const dirStamp = fileStamp(this.dir);
    const stamp = dirStamp && `${dirStamp}|${fileStamp(indexFile)}`;
    if (!saved && this.index && stamp && stamp === this.indexStamp) return this.index;
    let disk = null;
    try {
      disk = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    } catch {}
    if (!disk || typeof disk !== 'object' || Array.isArray(disk)) disk = {};
    const idx = Object.create(null);
    const files = this.sessionFiles();
    let changed = Object.keys(disk).length !== files.length;
    for (const name of files) {
      const id = name.slice(0, -5);
      const file = path.join(this.dir, name);
      const current = fileStamp(file);
      if (!current) continue;
      if (disk[id]?._stamp === current && saved?.id !== id) {
        idx[id] = disk[id];
        continue;
      }
      try {
        const s = saved?.id === id ? saved : JSON.parse(fs.readFileSync(file, 'utf8'));
        if (s && s.id) {
          idx[id] = { ...metaOf(s), id, _stamp: current };
          changed = true;
        }
      } catch {
        // Uma escrita externa incompleta não derruba o histórico da janela.
        if (disk[id] && typeof disk[id] === 'object') idx[id] = disk[id];
      }
    }
    this.index = idx;
    // A fotografia é a de antes da leitura. Uma escrita concorrente invalida o cache.
    this.indexStamp = stamp;
    if (changed) this.writeIndex();
    return idx;
  }

  writeIndex() {
    try {
      atomicWrite(path.join(this.dir, INDEX), JSON.stringify(this.index || {}));
    } catch {}
  }

  list() {
    return Object.values(this.loadIndex()).sort((a, b) => b.updated - a.updated);
  }

  // Conversas salvas antes do registro de gasto não têm "spend" no índice: recalcula uma vez a
  // partir dos turnEnd guardados nos eventos (só as atualizadas desde "since", para não abrir tudo).
  // Depois fica gravado (null quando não há consumo), então cada arquivo é lido no máximo uma vez.
  backfillSpend(since) {
    const idx = this.loadIndex();
    let changed = false;
    for (const meta of Object.values(idx)) {
      if (!meta || meta.updated < since || meta.spend !== undefined) continue;
      const s = this.load(meta.id);
      let spend = null;
      if (s && Array.isArray(s.events)) {
        if (s.spend && typeof s.spend === 'object') spend = s.spend;
        else {
          const tmp = {};
          s.events.forEach((e) => e && e.type === 'turnEnd' && addSpend(tmp, e));
          spend = tmp.spend || null;
        }
      }
      meta.spend = spend;
      changed = true;
    }
    if (changed) this.writeIndex();
    return changed;
  }
}

// The visible event stream was per channel even when old project execution
// accidentally used a different channel's native thread/transcript.
function transcriptFromEvents(events) {
  const out = [];
  let reply = '';
  const flush = (gateClarification) => {
    if (reply) out.push({ role: 'assistant', text: reply, ...(gateClarification ? { gateClarification: true } : {}) });
    reply = '';
  };
  for (const ev of events || []) {
    if (ev.type === 'user') {
      flush();
      out.push({ role: 'user', text: String(ev.text || '') });
    } else if (ev.type === 'update' && ev.update && ev.update.sessionUpdate === 'agent_message_chunk') {
      reply += (ev.update.content && ev.update.content.text) || '';
    } else if (ev.type === 'turnEnd') flush(ev.gateClarification);
  }
  flush();
  return out;
}

module.exports = { SessionStore, metaOf, addSpend, transcriptFromEvents };
