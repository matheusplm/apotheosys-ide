'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_EVENTS_BYTES = 3 * 1024 * 1024;
const SKIP_UPDATES = /^(available_commands_update|config_option_update|current_mode_update|rate_limits|session_info_update)$/;
const INDEX = 'index.json';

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
// os modelos processaram (entrada, cache e saída): é o que pesa na cota.
function addSpend(s, ev) {
  if (!ev) return;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const sp = s.spend && typeof s.spend === 'object' ? s.spend : { tokens: 0, cacheRead: 0, turns: 0, byEngine: {} };
  const u = ev.usage;
  const tokens = u && typeof u === 'object' ? n(u.input) + n(u.cacheRead) + n(u.cacheWrite) + n(u.output) : 0;
  if (tokens) {
    sp.tokens += tokens;
    sp.cacheRead += n(u.cacheRead);
    sp.turns += 1;
    const eng = String(ev.engine || 'desconhecida');
    const be = sp.byEngine[eng] || (sp.byEngine[eng] = { tokens: 0, turns: 0 });
    be.tokens += tokens;
    be.cacheRead = (be.cacheRead || 0) + n(u.cacheRead);
    be.turns += 1;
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
  if (tokens || agentTokens) s.spend = sp;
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
  constructor(dir) {
    this.dir = dir;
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
      ...meta,
    };
  }

  record(s, ev) {
    if (!s) return;
    if (ev.type === 'update') {
      const u = ev.update || {};
      if (SKIP_UPDATES.test(u.sessionUpdate || '')) return;
      if (u.sessionUpdate === 'usage_update' || u.sessionUpdate === 'subagents_status') {
        const i = s.events.findIndex((e) => e.type === 'update' && e.update.sessionUpdate === u.sessionUpdate);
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
        return;
      }
      s.events.push({ type: 'update', update: u });
    } else {
      if (ev.type === 'turnEnd') {
        addSpend(s, ev);
        // hora do turno, para o relatório de gasto comparar antes e depois de uma data
        if (ev.at == null) ev = { ...ev, at: Date.now() };
      }
      s.events.push(ev);
    }
    s.updated = Date.now();
  }

  shrink(s) {
    let json = JSON.stringify(s);
    if (json.length <= MAX_EVENTS_BYTES) return json;
    s.events = s.events.filter((e) => !(e.type === 'update' && e.update.sessionUpdate === 'agent_thought_chunk'));
    s.events.forEach((e) => {
      if (e.type === 'update' && e.update.rawOutput) e.update = { ...e.update, rawOutput: { output: String(e.update.rawOutput.output || '').slice(0, 2000) } };
      if (e.type === 'update' && Array.isArray(e.update.content)) e.update = { ...e.update, content: undefined };
    });
    json = JSON.stringify(s);
    // Estima o tamanho subtraindo o que sai, em vez de re-serializar a sessão inteira a cada
    // fatia (antes era O(n²) em MB e travava o host de extensão em conversas longas).
    for (let round = 0; round < 5 && json.length > MAX_EVENTS_BYTES; round++) {
      let size = json.length;
      while (size > MAX_EVENTS_BYTES) {
        const i = s.events.findIndex((e) => e.type === 'update' && !/^agent_message_chunk$/.test(e.update.sessionUpdate));
        const j = i >= 0 ? i : s.events.findIndex((e) => e.type === 'update');
        if (j < 0) break;
        const removed = s.events.splice(j, Math.max(1, Math.ceil(s.events.length / 20)));
        removed.forEach((e) => (size -= JSON.stringify(e).length + 1));
      }
      json = JSON.stringify(s);
      if (!s.events.some((e) => e.type === 'update')) break;
    }
    if (json.length > MAX_EVENTS_BYTES && Array.isArray(s.transcript)) {
      s.transcript = s.transcript.slice(-20);
      json = JSON.stringify(s);
    }
    return json;
  }

  // impressão barata do que muda numa sessão; saveSession é chamado de muitos pontos
  // (fim de turno, troca de engine, abrir histórico...) e regravar MBs sem mudança é desperdício
  fingerprint(s) {
    const tr = Array.isArray(s.transcript) ? s.transcript : [];
    const lastTr = tr.length ? String((tr[tr.length - 1] && tr[tr.length - 1].text) || '').length : 0;
    return [s.updated, s.events.length, s.title, s.orchestrator, s.orchestratorName, tr.length, lastTr, JSON.stringify(s.engines || {})].join('|');
  }

  save(s) {
    if (!s || !Array.isArray(s.events) || !s.events.some((e) => e.type === 'user')) return;
    const fp = this.fingerprint(s);
    if (!this.savedPrints) this.savedPrints = new Map();
    if (this.savedPrints.get(s.id) === fp && fs.existsSync(this.file(s.id))) return;
    atomicWrite(this.file(s.id), this.shrink(s));
    this.savedPrints.set(s.id, this.fingerprint(s));
    const idx = this.loadIndex();
    idx[s.id] = metaOf(s);
    this.writeIndex();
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
    const idx = this.loadIndex();
    if (idx[id]) {
      delete idx[id];
      this.writeIndex();
    }
  }

  sessionFiles() {
    try {
      return fs.readdirSync(this.dir).filter((n) => n.endsWith('.json') && n !== INDEX);
    } catch {
      return [];
    }
  }

  loadIndex() {
    if (this.index) return this.index;
    let idx = null;
    try {
      idx = JSON.parse(fs.readFileSync(path.join(this.dir, INDEX), 'utf8'));
    } catch {
      idx = null;
    }
    if (!idx || typeof idx !== 'object' || Array.isArray(idx)) idx = {};
    const files = this.sessionFiles();
    const ids = new Set(files.map((n) => n.slice(0, -5)));
    // Só reprocessa o que diverge: entradas de arquivos que sumiram saem, e só os arquivos sem
    // entrada são abertos (antes uma única divergência fazia parsear todas as sessões, MBs cada).
    let changed = false;
    for (const id of Object.keys(idx)) {
      if (!ids.has(id) || !idx[id] || typeof idx[id] !== 'object') {
        delete idx[id];
        changed = true;
      }
    }
    for (const id of ids) {
      if (idx[id]) continue;
      changed = true;
      try {
        const s = JSON.parse(fs.readFileSync(path.join(this.dir, `${id}.json`), 'utf8'));
        // a chave é o nome do arquivo, que é o que load(id) abre
        if (s && s.id) idx[id] = { ...metaOf(s), id };
      } catch {}
    }
    this.index = idx;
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
  const flush = () => {
    if (reply) out.push({ role: 'assistant', text: reply });
    reply = '';
  };
  for (const ev of events || []) {
    if (ev.type === 'user') {
      flush();
      out.push({ role: 'user', text: String(ev.text || '') });
    } else if (ev.type === 'update' && ev.update && ev.update.sessionUpdate === 'agent_message_chunk') {
      reply += (ev.update.content && ev.update.content.text) || '';
    } else if (ev.type === 'turnEnd') flush();
  }
  flush();
  return out;
}

module.exports = { SessionStore, metaOf, addSpend, transcriptFromEvents };
