'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { StringDecoder } = require('string_decoder');

const { isLimitError } = require('../limits');

const BRAIN = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');

// Quando um subagente cai (ex.: cota acabou), o agy avisa só o orquestrador, por uma mensagem do
// "system" na pasta messages. O registro do subagente continua ALIVE e o transcript dele para no
// meio, sem erro: sem ler esse aviso, ele pareceria rodando para sempre.
//   "The subagent X (self) with id "<id>" encountered an error and has either stopped or failed to
//    start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. ... Resets in 4h20m56s."
function failureDetails(error, at) {
  const limit = isLimitError(error);
  let resetAt = null;
  const r = /resets? in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?!s))?\s*(?:(\d+)\s*s)?/i.exec(error);
  if (r && (r[1] || r[2] || r[3])) {
    resetAt = Math.floor((at || Date.now()) / 1000) + (+r[1] || 0) * 3600 + (+r[2] || 0) * 60 + (+r[3] || 0);
  }
  return { error, limit, resetAt, at };
}

function subagentFailure(m) {
  if (!m || m.sender !== 'system' || typeof m.content !== 'string') return null;
  const hit = /with id ["']([^"']+)["']\s+(?:encountered an error|failed|stopped)[^:]*:\s*([\s\S]*)$/i.exec(m.content);
  if (!hit) return null;
  const role = /^The subagent\s+(.+?)\s+(?:\([^)]*\)\s+)?with id\b/i.exec(m.content)?.[1] || '';
  return { id: hit[1], role, ...failureDetails(hit[2].trim(), Date.parse(m.timestamp) || 0) };
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function describe(tc) {
  if (!tc) return '';
  const a = tc.args || {};
  const pick = a.toolSummary || a.CommandLine || a.Path || a.AbsolutePath || a.SearchPath || a.Query || a.Pattern || a.Url || '';
  const short = String(pick).replace(/\s+/g, ' ').slice(0, 90);
  return short ? `${tc.name}: ${short}` : tc.name;
}

function freshState() {
  return {
    offset: 0,
    tail: '',
    decoder: new StringDecoder('utf8'),
    steps: 0,
    startedAt: 0,
    lastAt: 0,
    activity: '',
    context: 0,
    error: '',
    errorAt: 0,
    finished: false,
    sentReport: false,
    finalText: '',
    model: '',
    info: null,
  };
}

// id do modelo no transcript -> o nome que o próprio agy mostra em "agy models":
// "gemini-4-hydrogen-tiered-high" -> "Gemini 4 Hydrogen (High)",
// "gemini-pro-orchestrator-neon" -> "Orchestrator (Neon)", "gemini-pro-orchestrator" -> "Orchestrator (Carbon)"
const cap = (w) => (w === 'xhigh' ? 'XHigh' : /^gpt$/i.test(w) ? 'GPT' : w.charAt(0).toUpperCase() + w.slice(1));
function modelLabel(id) {
  const s = String(id || '').trim().toLowerCase();
  if (!s) return '';
  const orch = /^gemini-pro-orchestrator(?:-([a-z]+))?$/.exec(s);
  if (orch) return `Orchestrator (${cap(orch[1] || 'carbon')})`;
  const m = /^(.*?)-(?:tiered-)?(low|medium|high|xhigh)$/.exec(s);
  const base = (m ? m[1] : s).replace(/-tiered$/, '');
  // claude-opus-5-5 -> Claude Opus 5.5
  const words = base.replace(/(\d+)-(\d+)(?=$|-)/g, '$1.$2').split('-').map(cap);
  return m ? `${words.join(' ')} (${cap(m[2])})` : words.join(' ');
}

function applyEvent(state, o) {
  state.steps++;
  if (!state.startedAt && o.created_at) state.startedAt = Date.parse(o.created_at) || 0;
  if (o.created_at) state.lastAt = Date.parse(o.created_at) || state.lastAt;
  if (o.tool_calls && o.tool_calls.length) {
    state.activity = describe(o.tool_calls[o.tool_calls.length - 1]);
    if (o.tool_calls.some((tc) => tc && tc.name === 'send_message')) state.sentReport = true;
  }
  if (o.type === 'PLANNER_RESPONSE' && typeof o.model === 'string' && o.model) state.model = modelLabel(o.model);
  if (o.type === 'PLANNER_RESPONSE' && (o.input_tokens || o.cache_read_tokens)) {
    state.context = (o.input_tokens || 0) + (o.cache_read_tokens || 0) + (o.output_tokens || 0);
  }
  if (o.type === 'PLANNER_RESPONSE' && !o.tool_calls && typeof o.content === 'string') {
    state.finalText = o.content;
  }
  if (o.type === 'ERROR_MESSAGE') {
    const message = [o.content, o.content?.message, o.message, o.error?.message, o.error].find(value => typeof value === 'string' && value);
    const code = o.error?.code || o.content?.code || o.code;
    state.error = [code ? `Error code ${code}` : '', message].filter(Boolean).join(': ') || 'erro';
    state.errorAt = state.lastAt;
  } else if (o.type === 'PLANNER_RESPONSE') {
    state.error = '';
    state.errorAt = 0;
    state.finished = !o.tool_calls;
  }
}

const FAST_MS = 2000;
const SLOW_MS = 15000;
const IDLE_STOP_MS = 60000;
const ENDED = new Set(['done', 'failed', 'killed']);

class AgySubagentWatcher {
  constructor({ parentId, onChange, log, brain, fastMs, slowMs, idleStopMs }) {
    this.parentId = parentId;
    this.onChange = onChange;
    this.log = log || (() => {});
    this.brain = brain || BRAIN;
    this.fastMs = fastMs || FAST_MS;
    this.slowMs = slowMs || SLOW_MS;
    this.idleStopMs = idleStopMs || IDLE_STOP_MS;
    this.cache = new Map();
    this.regCache = new Map();
    this.ended = new Map();
    this.reported = new Set();
    this.failures = new Map();
    this.seenMessages = new Set();
    this.timer = null;
    this.idleSince = 0;
    this.delay = this.fastMs;
  }

  get dir() {
    return path.join(this.brain, this.parentId, '.system_generated');
  }

  // chamado de novo a cada invoke_subagent: volta para a checagem rápida
  start() {
    this.stopped = false;
    this.idleSince = 0;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.tick();
    if (this.stopped) return;
    this.delay = this.fastMs;
    this.schedule();
  }

  schedule() {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.tick();
      this.schedule();
    }, this.delay);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.stopped = true;
  }

  get running() {
    return !!this.timer;
  }

  registry(dir, f) {
    const full = path.join(dir, f);
    let st;
    try {
      st = fs.statSync(full);
    } catch {
      this.regCache.delete(f);
      return null;
    }
    const c = this.regCache.get(f);
    if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) return c.reg;
    const reg = readJson(full);
    if (reg) this.regCache.set(f, { mtimeMs: st.mtimeMs, size: st.size, reg });
    return reg;
  }

  scanMessages() {
    const dir = path.join(this.dir, 'messages');
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'read.json');
    } catch {
      return;
    }
    for (const f of files) {
      if (this.seenMessages.has(f)) continue;
      const m = readJson(path.join(dir, f));
      if (!m) continue;
      this.seenMessages.add(f);
      const fail = subagentFailure(m);
      if (fail) {
        const previous = this.failures.get(fail.id);
        if (!previous || !fail.at || fail.at >= previous.at) this.failures.set(fail.id, fail);
      }
      else if (m.sender) this.reported.add(m.sender);
    }
  }

  transcriptFile(id) {
    return path.join(this.brain, id, '.system_generated', 'logs', 'transcript.jsonl');
  }

  transcriptSize(id) {
    try {
      return fs.statSync(this.transcriptFile(id)).size;
    } catch {
      return -1;
    }
  }

  transcript(id) {
    const file = this.transcriptFile(id);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return null;
    }
    let c = this.cache.get(id);
    if (c && c.offset === st.size) return c.info;
    if (!c || st.size < c.offset) {
      c = freshState();
      this.cache.set(id, c);
    }
    const toRead = st.size - c.offset;
    let chunk = '';
    if (toRead > 0) {
      let fd;
      try {
        fd = fs.openSync(file, 'r');
        const buf = Buffer.allocUnsafe(toRead);
        let pos = 0;
        while (pos < toRead) {
          const n = fs.readSync(fd, buf, pos, toRead - pos, c.offset + pos);
          if (n <= 0) break;
          pos += n;
        }
        c.offset += pos;
        chunk = c.decoder.write(buf.subarray(0, pos));
      } catch {
        return c.info;
      } finally {
        if (fd !== undefined) {
          try {
            fs.closeSync(fd);
          } catch {}
        }
      }
    }
    const parts = (c.tail + chunk).split('\n');
    c.tail = parts.pop() || '';
    for (const l of parts) {
      const trimmed = l.trim();
      if (!trimmed) continue;
      let o;
      try {
        o = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (o && typeof o === 'object') applyEvent(c, o);
    }
    const trimmedTail = c.tail.trim();
    if (trimmedTail) {
      try {
        const o = JSON.parse(trimmedTail);
        if (o && typeof o === 'object') {
          applyEvent(c, o);
          c.tail = '';
        }
      } catch {}
    }
    c.info = {
      steps: c.steps,
      startedAt: c.startedAt,
      lastAt: c.lastAt,
      activity: c.activity,
      context: c.context,
      error: c.error,
      errorAt: c.errorAt,
      finished: c.finished,
      sentReport: c.sentReport,
      finalText: c.finalText.slice(0, 400),
      model: c.model,
    };
    return c.info;
  }

  snapshot() {
    const dir = path.join(this.dir, 'subagents');
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {}
    this.scanMessages();
    const out = [];
    const present = new Set();
    for (const f of files) {
      present.add(f);
      const reg = this.registry(dir, f);
      if (!reg || !reg.conversationId) continue;
      const id = reg.conversationId;
      // subagente que já terminou não muda mais: usa o retrato final sem reler o transcript
      // (um stat do transcript basta para notar se ele voltou a trabalhar)
      const done = this.ended.get(id);
      const known = this.failures.get(id);
      if (done && done.state === reg.state && done.failure === known && done.size === this.transcriptSize(id)) {
        out.push(done.item);
        continue;
      }
      const t = this.transcript(id) || { steps: 0, startedAt: 0, lastAt: 0, activity: '', context: 0, error: '', finished: false, sentReport: false };
      // vale até o subagente voltar a trabalhar (o orquestrador pode reenviar a tarefa a ele)
      const messageFailure = known && !(known.at && t.lastAt > known.at + 30000) ? known : null;
      const transcriptFailure = t.error ? failureDetails(t.error, t.errorAt) : null;
      const fail = messageFailure?.limit ? messageFailure : transcriptFailure?.limit ? transcriptFailure : messageFailure || transcriptFailure;
      let status = 'running';
      if (fail || /ERROR|FAILED/.test(reg.state) || t.error) status = 'failed';
      else if (this.reported.has(id) || t.sentReport || /DONE|COMPLETED|FINISHED/.test(reg.state)) status = 'done';
      else if (/KILLED/.test(reg.state)) status = t.finished ? 'done' : 'killed';
      else if (t.finished && Date.now() - t.lastAt > 15000) status = 'done';
      const item = {
        id,
        role: (reg.subagentDescriptor && reg.subagentDescriptor.role) || '',
        type: (reg.subagentDescriptor && reg.subagentDescriptor.typeName) || '',
        spawnStep: reg.spawnStepIndex,
        status,
        ...t,
        ...(fail ? { error: fail.error, limit: fail.limit, resetAt: fail.resetAt, failedAt: fail.at } : {}),
      };
      if (ENDED.has(status)) {
        const c = this.cache.get(id);
        this.ended.set(id, { state: reg.state, failure: known, size: c ? c.offset : this.transcriptSize(id), item });
        this.cache.delete(id);
      } else this.ended.delete(id);
      out.push(item);
    }
    const registered = new Set(out.map(item => item.id));
    for (const failure of this.failures.values()) {
      if (failure.limit && !registered.has(failure.id)) {
        out.push({ id: failure.id, role: failure.role, status: 'failed', error: failure.error,
          limit: true, resetAt: failure.resetAt, failedAt: failure.at });
      }
    }
    // registro que sumiu do disco: solta os caches dele
    for (const f of [...this.regCache.keys()]) if (!present.has(f)) this.regCache.delete(f);
    const live = new Set(out.map((x) => x.id));
    for (const id of [...this.cache.keys()]) if (!live.has(id)) this.cache.delete(id);
    for (const id of [...this.ended.keys()]) if (!live.has(id)) this.ended.delete(id);
    return out.sort((a, b) => (a.spawnStep || 0) - (b.spawnStep || 0) || a.startedAt - b.startedAt);
  }

  tick() {
    let list;
    try {
      list = this.snapshot();
    } catch (e) {
      this.log(`[subagentes] ${e.message}\n`);
      return;
    }
    const key = JSON.stringify(list.map((x) => [x.id, x.status, x.steps, x.activity, x.context, x.error, x.limit, x.resetAt, x.failedAt]));
    // nada mudou: espaça as checagens até slowMs; mudou: volta para fastMs
    if (key !== this.lastKey) {
      try {
        this.onChange(list);
        this.lastKey = key;
        this.delay = this.fastMs;
      } catch (e) {
        this.log(`[subagentes] ${e.message}\n`);
        this.delay = Math.min(this.slowMs, Math.round(this.delay * 1.5));
        return;
      }
    } else this.delay = Math.min(this.slowMs, Math.round(this.delay * 1.5));
    const running = list.some((x) => x.status === 'running');
    if (running) this.idleSince = 0;
    else if (!this.idleSince) this.idleSince = Date.now();
    else if (Date.now() - this.idleSince > this.idleStopMs) this.stop();
  }
}

module.exports = { AgySubagentWatcher, BRAIN, modelLabel, subagentFailure };
