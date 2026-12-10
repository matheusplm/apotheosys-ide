'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');
const { isLimitError } = require('../limits');

const promptKey = (s) => crypto.createHash('sha256').update(String(s || '').replace(/\s+/g, ' ').trim()).digest('hex');
const clip = (s, n = 1200) => String(s || '').slice(0, n);
const stateOf = (s) => /^(completed|done)$/.test(s) ? 'completed' : /^(interrupted|shutdown|cancelled|stopped)$/.test(s) ? 'cancelled' : /^(errored|failed|not_found)$/.test(s) ? 'failed' : 'in_progress';

class JsonlTail {
  constructor() { this.offset = 0; this.partial = Buffer.alloc(0); this.skipping = false; }
  read(file, onEvent) {
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      if (size < this.offset) { this.offset = 0; this.partial = Buffer.alloc(0); this.skipping = false; }
      const buf = Buffer.alloc(Math.min(size - this.offset, 1024 * 1024));
      const read = fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += read;
      let start = 0;
      while (start < read) {
        const end = buf.indexOf(10, start);
        const stop = end < 0 || end >= read ? read : end;
        if (!this.skipping) {
          if (this.partial.length + stop - start > 1024 * 1024) { this.partial = Buffer.alloc(0); this.skipping = true; }
          else this.partial = Buffer.concat([this.partial, buf.subarray(start, stop)]);
        }
        if (stop === read) break;
        if (!this.skipping) { try { onEvent(JSON.parse(this.partial.toString('utf8'))); } catch {} }
        this.partial = Buffer.alloc(0); this.skipping = false;
        start = stop + 1;
      }
    } catch {} finally { if (fd !== undefined) fs.closeSync(fd); }
  }
}

// exec JSONL supports collab_tool_call. Native multi-agent v2 also writes child
// session metadata; watch those files to get names, real models and terminal
// states even when a CLI version omits collab items from stdout.
class CodexAgents {
  constructor({ env, onUpdate, requestPrompt = '', now = Date.now(), sessionDirs } = {}) {
    this.env = env || {};
    this.onUpdate = onUpdate || (() => {});
    this.key = promptKey(requestPrompt);
    this.startedAt = now;
    this.root = '';
    this.nodes = new Map();
    this.files = new Map();
    this.scanned = new Set();
    this.candidates = new Map();
    this.sessionDirs = sessionDirs;
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
  }
  change(id, patch) {
    if (!/^[\w-]{4,100}$/.test(id || '') || id === this.root) return;
    const old = this.nodes.get(id) || { id, parentId: this.root, name: 'GPT', status: 'in_progress', startedAt: Date.now() };
    if (old.limit && patch.status && patch.limit !== false) return;
    if (patch.status === 'failed' && isLimitError(patch.result)) patch = { ...patch, limit: true, failedAt: Date.now() };
    const next = { ...old, ...patch };
    if (JSON.stringify(next) === JSON.stringify(old) && this.nodes.has(id)) return;
    this.nodes.set(id, next);
    try { this.onUpdate({ sessionUpdate: 'codex_agents', rootId: this.root, promptKey: this.key, list: [next] }); } catch {}
  }
  event(ev) {
    if (ev.type === 'thread.started') this.root = String(ev.thread_id || '');
    const it = ev.item;
    if (!it || it.type !== 'collab_tool_call') return;
    for (const id of it.receiver_thread_ids || []) {
      const st = (it.agents_states || {})[id];
      this.change(id, { parentId: it.sender_thread_id || this.root,
        ...(it.tool === 'spawn_agent' && it.prompt ? { task: clip(it.prompt) } : {}),
        ...(st ? { status: stateOf(st.status), result: clip(st.message, 3000) } : {}),
      });
    }
  }
  onData(chunk) {
    this.buffer += Buffer.isBuffer(chunk) ? this.decoder.write(chunk) : String(chunk);
    let i;
    while ((i = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, i); this.buffer = this.buffer.slice(i + 1);
      try { this.event(JSON.parse(line)); } catch {}
    }
    if (this.buffer.length > 1024 * 1024) this.buffer = '';
  }
  dirs() {
    if (this.sessionDirs) return this.sessionDirs;
    const home = this.env.CODEX_HOME || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    return [0, 1].map(back => {
      const d = new Date(Date.now() - back * 86400000);
      return path.join(home, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    });
  }
  inspectPrefix(file, state) {
    if (state.modelChecked || state.modelAttempts++ >= 5) return;
    let fd;
    try {
      fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 1024 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      let turn = null;
      for (const line of buf.toString('utf8').split('\n')) {
        let e; try { e = JSON.parse(line); } catch { continue; }
        const v = e.payload || {};
        if (e.type === 'session_meta' && v.id !== state.id) state.inherited = true;
        if (e.type === 'event_msg' && v.type === 'task_started' && v.turn_attribution && v.turn_attribution.initiating_agent_path === state.parentPath) {
          turn = v.turn_id; state.turns.add(turn); state.ownStarted = Date.parse(e.timestamp) || state.created;
        }
        if (e.type === 'turn_context' && v.model && ((!state.inherited && !v.turn_id) || (turn && v.turn_id === turn))) {
          this.change(state.id, { model: v.model, effort: v.effort || '' });
          state.modelChecked = true;
        }
      }
    } catch {} finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  poll() {
    if (!this.root) return;
    const pending = [];
    for (const dir of this.dirs()) {
      let names; try { names = fs.readdirSync(dir); } catch { continue; }
      for (const name of names.filter(n => n.endsWith('.jsonl'))) {
        const file = path.join(dir, name);
        if (this.scanned.has(file)) continue;
        if (this.candidates.has(file)) { pending.push(this.candidates.get(file)); continue; }
        let fd;
        try {
          fd = fs.openSync(file, 'r');
          const buf = Buffer.alloc(Math.min(fs.fstatSync(fd).size, 256 * 1024));
          fs.readSync(fd, buf, 0, buf.length, 0);
          const end = buf.indexOf(10); if (end < 0) continue;
          const ev = JSON.parse(buf.subarray(0, end).toString('utf8'));
          const m = ev.payload || {};
          const spawn = m.source && m.source.subagent && m.source.subagent.thread_spawn;
          if (!spawn || !m.id || (Date.parse(ev.timestamp || m.timestamp) || 0) < this.startedAt - 5000) { this.scanned.add(file); continue; }
          const candidate = { file, ev, m, spawn };
          this.candidates.set(file, candidate);
          pending.push(candidate);
        } catch {} finally { if (fd !== undefined) fs.closeSync(fd); }
      }
    }
    // Parent first, including grandchildren discovered in the same directory scan.
    for (let pass = 0; pass < 8; pass++) {
      let added = false;
      for (const c of pending) {
        if (this.scanned.has(c.file)) continue;
        if (c.spawn.parent_thread_id !== this.root && !this.nodes.has(c.spawn.parent_thread_id)) continue;
        this.scanned.add(c.file);
        const tail = new JsonlTail();
        try { tail.offset = Math.max(0, fs.statSync(c.file).size - 256 * 1024); } catch { continue; }
        this.files.set(c.file, { tail, id: c.m.id, created: Date.parse(c.ev.timestamp || c.m.timestamp) || this.startedAt,
          parentPath: (c.spawn.agent_path || '').split('/').slice(0, -1).join('/'), turns: new Set(), modelAttempts: 0 });
        this.change(c.m.id, { parentId: c.spawn.parent_thread_id, name: clip(c.spawn.agent_path ? c.spawn.agent_path.split('/').pop() : c.spawn.agent_nickname || 'GPT', 100), startedAt: Date.parse(c.ev.timestamp || c.m.timestamp) || this.startedAt });
        added = true;
      }
      if (!added) break;
    }
    for (const [file, state] of this.files) {
      this.inspectPrefix(file, state);
      state.tail.read(file, ev => {
      if (ev.timestamp && Date.parse(ev.timestamp) < state.created) return;
      if (state.inherited && (!state.ownStarted || (ev.timestamp && Date.parse(ev.timestamp) < state.ownStarted))) return;
      const v = ev.payload || {};
      if (ev.type === 'event_msg' && v.type === 'task_started' && (!state.inherited || (v.turn_attribution && v.turn_attribution.initiating_agent_path === state.parentPath))) {
        state.turns.add(v.turn_id);
        this.change(state.id, { status: 'in_progress', result: '', limit: false, failedAt: null });
      }
      if (ev.type === 'turn_context' && v.model) this.change(state.id, { model: v.model, effort: v.effort || '' });
      if (ev.type === 'event_msg' && v.type === 'task_complete' && (!state.inherited || state.turns.has(v.turn_id))) this.change(state.id, { status: 'completed', result: clip(v.last_agent_message, 3000) });
      if (ev.type === 'event_msg' && v.type === 'turn_aborted') this.change(state.id, { status: 'cancelled' });
      if (ev.type === 'event_msg' && /^(error|task_failed|turn_failed)$/.test(v.type)) {
        const message = v.message || v.error?.message || v.error;
        if (typeof message === 'string' && isLimitError(message)) this.change(state.id, { status: 'failed', result: clip(message, 3000) });
      }
      if (ev.type === 'response_item' && v.type === 'message' && v.role === 'assistant') {
        const answer = (v.content || []).map(c => c.text || '').join('');
        if (answer) this.change(state.id, { result: clip(answer, 3000) });
      }
      if (ev.type === 'response_item' && /tool_call|function_call/.test(v.type || '') && v.name) this.change(state.id, { activity: clip(v.name, 100) });
      });
    }
  }
  start() { this.timer = setInterval(() => { try { this.poll(); } catch {} }, 1000); if (this.timer.unref) this.timer.unref(); }
  close(reason) {
    clearInterval(this.timer);
    try { this.poll(); } catch {}
    // An unknown terminal state is interrupted, never invented as successful.
    for (const n of this.nodes.values()) if (n.status === 'in_progress') this.change(n.id, { status: reason === 'failed' ? 'failed' : 'cancelled' });
  }
}

module.exports = { CodexAgents, JsonlTail, promptKey };
