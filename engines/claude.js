'use strict';
const modelPolicy = require('../lib/model-policy');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSafe, guardStreams, killTree, writeSecretFile, removeQuietly } = require('../lib/proc');
const { findClaude } = require('./locate');

const MAX_BUF = 16 * 1024 * 1024;
const STALE_MCP_MS = 24 * 60 * 60 * 1000;
const RESUME_GONE = /no conversation found|(session|conversation)[^\n]{0,60}(not found|does not exist|n[aã]o encontrad)/i;

function cleanStaleMcpConfigs() {
  const dir = os.tmpdir();
  const cutoff = Date.now() - STALE_MCP_MS;
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!name.startsWith('apo-mcp-')) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(full);
    } catch {}
  }
}

const KIND = {
  Read: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Bash: 'execute',
  PowerShell: 'execute',
  Glob: 'search',
  Grep: 'search',
  WebFetch: 'fetch',
  WebSearch: 'fetch',
  Task: 'agent',
  Agent: 'agent',
};

function kindOf(name) {
  if (KIND[name]) return KIND[name];
  if (/^mcp__gemini__ask_gemini$/.test(name)) return 'gemini';
  if (/^mcp__gpt__ask_gpt$/.test(name)) return 'gpt';
  return 'other';
}

function titleOf(name, i) {
  i = i || {};
  switch (kindOf(name)) {
    case 'read':
    case 'edit':
      return i.file_path || i.notebook_path || name;
    case 'execute':
      return i.description || i.command || name;
    case 'search':
      return i.pattern ? i.pattern + (i.path ? ' em ' + i.path : '') : name;
    case 'fetch':
      return i.url || i.query || name;
    case 'agent':
      return (i.subagent_type ? i.subagent_type + ': ' : '') + (i.description || '');
    case 'gemini':
    case 'gpt':
      return String(i.prompt || '').replace(/\s+/g, ' ').slice(0, 100);
    default:
      return name.replace(/^mcp__/, '').replace(/__/g, ' · ');
  }
}

function contentOf(name, i) {
  if (!i) return undefined;
  if (name === 'Edit' && i.old_string != null) return [{ type: 'diff', path: i.file_path, oldText: i.old_string, newText: i.new_string }];
  if (name === 'Write' && i.content != null) return [{ type: 'diff', path: i.file_path, oldText: '', newText: i.content }];
  return undefined;
}

function resultText(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((x) => (x.type === 'text' ? x.text : x.type === 'image' ? '[imagem]' : '')).join('\n');
  return '';
}

function toClaudeContent(blocks) {
  return blocks.map((b) => {
    if (b.type === 'image') return { type: 'image', source: { type: 'base64', media_type: b.mimeType, data: b.data } };
    if (b.type === 'resource_link') return { type: 'text', text: `[Arquivo aberto no editor: ${b.name || b.uri}]` };
    if (b.type === 'resource') {
      const r = b.resource || {};
      return { type: 'text', text: `[Trecho selecionado de ${r.uri}]\n\`\`\`\n${r.text || ''}\n\`\`\`` };
    }
    return { type: 'text', text: b.text || '' };
  });
}

function safeArg(value, name) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value).trim();
  if (!s) return null;
  if (s.startsWith('-') || /[\r\n\0]/.test(s)) throw new Error(`Valor inválido para ${name}.`);
  return s;
}

function validDir(dir) {
  if (typeof dir !== 'string') return null;
  const s = dir.trim();
  if (!s || s.startsWith('-') || /[\r\n\0]/.test(s)) return null;
  try {
    return fs.statSync(s).isDirectory() ? s : null;
  } catch {
    return null;
  }
}

function childEnv(extra) {
  const env = { ...(extra || {}) };
  if (!process.env.ENABLE_TOOL_SEARCH && !env.ENABLE_TOOL_SEARCH) env.ENABLE_TOOL_SEARCH = 'auto';
  return env;
}

const PERMISSION_MODE ={ perguntar: 'manual', auto: 'auto', planejar: 'plan' };

function buildClaudeArgs(o, mcpConfigFile) {
  if (modelPolicy.restricted(o.modelPolicy, 'claude')) o = { ...o, ...modelPolicy.resolve('claude', o.model, o.effort, o.modelCatalog, o.modelPolicy, { explicitModel: true, explicitEffort: true }) };
  const model = safeArg(o.model, 'model');
  if (!model) throw new Error('Valor inválido para model.');
  const effort = safeArg(o.effort, 'effort');
  const resume = safeArg(o.resume, 'resume');
  const permMode = safeArg(o.permissionMode || PERMISSION_MODE[o.autonomy] || 'manual', 'permissionMode') || 'manual';
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model', model,
    '--permission-prompt-tool', 'stdio',
    '--permission-mode', permMode,
    '--append-system-prompt', o.systemPrompt || '',
  ];
  if (o.restrictCli === true) args.push('--disable-slash-commands', '--strict-mcp-config');
  if (effort) args.push('--effort', effort);
  if (modelPolicy.restricted(o.modelPolicy, 'claude')) args.push('--disallowedTools', 'Agent,Task,TeamCreate');
  (o.addDirs || []).map(validDir).filter(Boolean).forEach((d) => args.push('--add-dir', d));
  if (resume) args.push('--resume', resume);
  // lista vazia desliga todas as ferramentas (--tools ""); sem a opção, valem as padrão do Claude Code
  if (o.restrictCli === true && Array.isArray(o.tools)) args.push('--tools', o.tools.join(','));
  if (mcpConfigFile) args.push('--mcp-config', mcpConfigFile);
  if (o.allowedTools && o.allowedTools.length) args.push('--allowedTools', o.allowedTools.join(','));
  // guarda de economia (hook PreToolUse): faz cumprir no código as regras de leitura do prompt
  if (o.guardSettings) args.push('--settings', o.guardSettings);
  return args;
}

class ClaudeEngine {
  constructor(opts) {
    this.opts = opts;
    this.kind = 'claude';
    this.exe = findClaude(opts.exe);
    this.turn = null;
    this.pending = new Map();
    this.reqSeq = 0;
    this.hidden = new Set();
    this.subModels = new Map();
    this.nestedAgents = new Set();
    this.ctxSize = 200000;
    this.autonomy = opts.autonomy;
    this.lastSentAutonomy = null;
    this.sessionId = opts.resume || null;
    this.totals = opts.baseTotals || null;
    this.turnStart = 0;
    this.exited = false;
    this.buf = '';
    this.mcpConfigFile = null;
    this.stderrTail = '';
    this.initSeen = false;
    this.resumeFailed = false;
  }

  get configOptions() {
    return [];
  }

  async start() {
    cleanStaleMcpConfigs();
    const o = this.opts;
    if (modelPolicy.restricted(o.modelPolicy, 'claude')) {
      Object.assign(o, modelPolicy.resolve('claude', o.model, o.effort, o.modelCatalog, o.modelPolicy, { explicitModel: true, explicitEffort: true }));
      o.env = { ...(o.env || {}), CLAUDE_CODE_EFFORT_LEVEL: o.effort || '' };
    }
    o.env = childEnv(o.env);
    buildClaudeArgs(o, null);
    if (o.mcpConfig) this.mcpConfigFile = writeSecretFile(os.tmpdir(), 'apo-mcp', JSON.stringify(o.mcpConfig));
    const args = buildClaudeArgs(o, this.mcpConfigFile);
    const model = safeArg(o.model, 'model');
    o.log(`[claude] ${this.exe} (modelo ${model}, autonomia ${o.autonomy})\n`);
    this.proc = guardStreams(spawnSafe(this.exe, args, { cwd: o.cwd, group: true, env: o.env || undefined }));
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this.onData(d));
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d) => {
      this.stderrTail = (this.stderrTail + d).slice(-4000);
      o.log(d);
    });
    this.proc.on('error', (e) => this.onExit(e.code === 'ENOENT' ? `não achei o Claude (${this.exe})` : e.message));
    this.proc.on('close', (code, signal) => this.onExit(signal ? `sinal ${signal}` : `código ${code}`));
  }

  onExit(info) {
    removeQuietly(this.mcpConfigFile);
    this.mcpConfigFile = null;
    if (this.exited) return;
    this.exited = true;
    // --resume de uma sessão apagada: o CLI sai antes do init. Quem chamou recomeça do zero.
    if (this.opts.resume && !this.initSeen && RESUME_GONE.test(this.stderrTail)) this.resumeFailed = true;
    const why = this.resumeFailed ? `${info}; a sessão ${this.opts.resume} não existe mais` : info;
    const err = new Error(`O Claude encerrou (${why})`);
    if (this.turn) this.turn.reject(err);
    this.turn = null;
    if (this.autoTurn) {
      const a = this.autoTurn;
      this.autoTurn = null;
      this.emit({ sessionUpdate: 'autonomous_turn', phase: 'end', error: `o Claude encerrou (${why})` });
      a.waiters.forEach((w) => w());
    }
    this.pending.forEach((p) => {
      if (p.timer) clearTimeout(p.timer);
      p.reject(err);
    });
    this.pending.clear();
    this.opts.onExit(info);
  }

  onData(chunk) {
    this.buf += chunk;
    if (this.buf.length > MAX_BUF && this.buf.indexOf('\n') < 0) {
      this.opts.log('[claude] linha excedeu 16MB; descartando buffer\n');
      this.buf = '';
      return;
    }
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        this.opts.log(line + '\n');
        continue;
      }
      if (!m || typeof m !== 'object') continue;
      try {
        this.handle(m);
      } catch (e) {
        this.opts.log(`[claude] erro tratando evento: ${e.message}\n`);
      }
    }
    if (this.buf.length > MAX_BUF) {
      this.opts.log('[claude] buffer excedeu 16MB; descartando resto\n');
      this.buf = '';
    }
  }

  write(obj) {
    if (!this.exited && this.proc && this.proc.stdin && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  emit(update) {
    // tudo que sai de uma resposta que o Claude começou sozinho vai marcado (idle): a IDE separa isso
    // de um pedido do usuário que esteja rodando
    if (this.autoTurn && !this.turn && update && !update.idle) update = { ...update, idle: true };
    this.opts.onUpdate(update);
  }

  handleControlResponse(r) {
    const p = this.pending.get(r.request_id);
    if (!p) return;
    this.pending.delete(r.request_id);
    if (p.timer) clearTimeout(p.timer);
    if (r.subtype === 'error') p.reject(new Error(r.error || 'erro'));
    else p.resolve(r.response);
  }

  handle(m) {
    // Resposta que o Claude Code começa sozinho, sem pedido nosso: acontece quando um agente em
    // segundo plano termina (ele recebe o aviso e continua o trabalho). Vira uma resposta de verdade
    // para a IDE (com começo e fim), em vez de texto solto.
    if (!this.turn && !this.autoTurn && !m.parent_tool_use_id && (m.type === 'stream_event' || m.type === 'assistant')) {
      this.autoTurn = { start: Date.now(), waiters: [] };
      this.turnStart = this.autoTurn.start;
      this.emit({ sessionUpdate: 'autonomous_turn', phase: 'start' });
    }
    switch (m.type) {
      case 'system':
        if (m.subtype === 'init') {
          this.initSeen = true;
          this.sessionId = m.session_id;
        }
        else if (/^task_(started|progress|updated|notification)$/.test(m.subtype)) this.onTask(m);
        break;
      case 'rate_limit_event': {
        const info = m.rate_limit_info || {};
        const windows = info.unifiedWindows || (info.rateLimitType ? { [info.rateLimitType]: { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status } } : {});
        this.emit({ sessionUpdate: 'rate_limits', windows, status: info.status });
        break;
      }
      case 'stream_event':
        if (!m.parent_tool_use_id) this.onStream(m.event || {});
        break;
      case 'assistant':
        this.onAssistant(m);
        break;
      case 'user':
        this.onToolResults(m);
        break;
      case 'result':
        this.onResult(m);
        break;
      case 'control_request':
        this.onControlRequest(m);
        break;
      case 'control_response':
        this.handleControlResponse(m.response || {});
        break;
    }
  }

  onStream(e) {
    if (e.type === 'content_block_delta' && e.delta) {
      if (e.delta.type === 'text_delta') this.emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: e.delta.text } });
      else if (e.delta.type === 'thinking_delta' && e.delta.thinking)
        this.emit({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: e.delta.thinking } });
    } else if (e.type === 'content_block_start' && e.content_block && e.content_block.type === 'tool_use') {
      const b = e.content_block;
      if (b.name === 'TodoWrite') return;
      this.emit({ sessionUpdate: 'tool_call', toolCallId: b.id, name: b.name, title: b.name, kind: kindOf(b.name), status: 'pending' });
    }
  }

  onAssistant(m) {
    const parent = m.parent_tool_use_id;
    const msg = m.message || {};
    if (!parent && msg.model) this.leadModel = msg.model;
    if (parent && msg.model && this.subModels.get(parent) !== msg.model) {
      this.subModels.set(parent, msg.model);
      this.emit({ sessionUpdate: 'tool_call_update', toolCallId: parent, agentStats: { model: msg.model } });
    }
    if (!parent && msg.usage) {
      const u = msg.usage;
      const used = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      this.lastUsed = used;
      this.emit({ sessionUpdate: 'usage_update', used, size: this.ctxSize });
    }
    for (const b of msg.content || []) {
      if (b.type !== 'tool_use') continue;
      if (parent) {
        if (b.name === 'SubagentHandback') continue;
        const subKind = kindOf(b.name);
        const subIn = b.input || {};
        if (subKind === 'agent' || /^mcp__(gemini|gpt)__ask_/.test(b.name)) {
          this.nestedAgents.add(b.id);
          this.emit({ sessionUpdate: 'tool_call', toolCallId: b.id, name: b.name, title: titleOf(b.name, subIn),
            kind: subKind, status: 'in_progress', rawInput: subIn, nativeParentId: parent });
        }
        const upd = { sessionUpdate: 'tool_call_update', toolCallId: parent, subActivity: { kind: subKind, title: titleOf(b.name, subIn) } };
        // o tool_use do subagente chega antes de a edição rodar: o checkpoint guarda o "antes" do arquivo
        if (subKind === 'edit') {
          const files = [subIn.file_path, subIn.notebook_path].filter((f) => typeof f === 'string' && f);
          if (files.length) upd.subFiles = files;
        }
        this.emit(upd);
        continue;
      }
      if (b.name === 'TodoWrite') {
        this.hidden.add(b.id);
        const todos = (b.input && b.input.todos) || [];
        this.emit({ sessionUpdate: 'plan', entries: todos.map((t) => ({ content: t.content || t.activeForm || '', status: t.status })) });
        continue;
      }
      const input = b.input || {};
      this.emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: b.id,
        name: b.name,
        title: titleOf(b.name, input),
        kind: kindOf(b.name),
        status: 'in_progress',
        rawInput: input,
        content: contentOf(b.name, input),
        locations: input.file_path ? [{ path: input.file_path }] : undefined,
      });
    }
  }

  onTask(m) {
    const id = m.tool_use_id;
    if (!id) return;
    const u = m.usage || {};
    const stats = {};
    if (m.subagent_type) stats.agentType = m.subagent_type;
    if (m.description && m.subtype === 'task_progress') stats.activity = m.description;
    if (u.total_tokens != null) stats.tokens = u.total_tokens;
    if (u.tool_uses != null) stats.toolUses = u.tool_uses;
    if (u.duration_ms != null) stats.durationMs = u.duration_ms;
    const status = (m.patch && m.patch.status) || m.status;
    const upd = { sessionUpdate: 'tool_call_update', toolCallId: id, agentStats: stats };
    if (status === 'completed') upd.status = 'completed';
    else if (status === 'failed' || status === 'killed') {
      upd.status = 'failed';
      const error = m.error?.message || m.error || m.summary || m.patch?.summary;
      if (typeof error === 'string' && error) upd.rawOutput = { output: error.slice(0, 2400) };
    }
    this.emit(upd);
  }

  onToolResults(m) {
    const content = (m.message && m.message.content) || [];
    if (!Array.isArray(content)) return;
    const meta = m.tool_use_result || {};
    for (const b of content) {
      if (b.type !== 'tool_result' || this.hidden.has(b.tool_use_id)) continue;
      if (m.parent_tool_use_id && !this.nestedAgents.has(b.tool_use_id)) continue;
      const report = meta.handbackReport && meta.handbackReport.text;
      const text = report || resultText(b.content);
      // Agente em segundo plano: a chamada volta na hora com "Async agent launched" e o agente segue
      // trabalhando. Não é "concluído": o fim chega depois, pelas mensagens task_* (onTask).
      if (!b.is_error && /^\s*Async agent launched/i.test(text)) {
        this.emit({ sessionUpdate: 'tool_call_update', toolCallId: b.tool_use_id, status: 'in_progress', asyncAgent: true, background: true });
        continue;
      }
      this.emit({
        sessionUpdate: 'tool_call_update',
        toolCallId: b.tool_use_id,
        status: b.is_error ? 'failed' : 'completed',
        rawOutput: { output: text },
      });
      this.nestedAgents?.delete(b.tool_use_id);
    }
  }

  turnUsage(m) {
    const now = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0, costUsd: m.total_cost_usd || 0, byModel: {} };
    Object.entries(m.modelUsage || {}).forEach(([name, u]) => {
      now.input += u.inputTokens || 0;
      now.output += u.outputTokens || 0;
      now.cacheRead += u.cacheReadInputTokens || 0;
      now.cacheWrite += u.cacheCreationInputTokens || 0;
      now.thought += u.thinkingTokens || 0;
      now.byModel[name] = { tokens: (u.inputTokens || 0) + (u.outputTokens || 0) + (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0), costUsd: u.costUSD || 0 };
      if (u.contextWindow && (!this.leadModel || name === this.leadModel)) this.ctxSize = u.contextWindow;
    });
    const prev = this.totals;
    this.totals = now;
    const sub = (k) => Math.max(0, now[k] - ((prev && prev[k]) || 0));
    const byModel = {};
    Object.entries(now.byModel).forEach(([name, v]) => {
      const p = (prev && prev.byModel && prev.byModel[name]) || { tokens: 0, costUsd: 0 };
      const d = { tokens: Math.max(0, v.tokens - p.tokens), costUsd: Math.max(0, v.costUsd - p.costUsd) };
      if (d.tokens) byModel[name] = d;
    });
    return {
      input: sub('input'),
      output: sub('output'),
      cacheRead: sub('cacheRead'),
      cacheWrite: sub('cacheWrite'),
      thought: sub('thought'),
      costUsd: sub('costUsd'),
      durationMs: Date.now() - this.turnStart,
      byModel,
    };
  }

  onResult(m) {
    const usage = this.turnUsage(m);
    this.emit({ sessionUpdate: 'usage_update', used: this.lastUsed || 0, size: this.ctxSize });
    const t = this.turn;
    this.turn = null;
    if (!t) {
      const a = this.autoTurn;
      if (!a) return;
      this.autoTurn = null;
      this.emit({ sessionUpdate: 'autonomous_turn', phase: 'end', usage, error: m.is_error ? String(m.result || m.subtype || 'erro') : '' });
      a.waiters.forEach((w) => w());
      return;
    }
    if (this.cancelled) return t.resolve({ stopReason: 'cancelled', usage });
    if (m.is_error || (m.subtype && m.subtype !== 'success')) {
      const why = m.result || (m.errors && m.errors.join('; ')) || m.subtype;
      return t.reject(new Error(`Claude: ${why}`));
    }
    t.resolve({ stopReason: 'end_turn', usage });
  }

  onControlRequest(m) {
    const r = m.request || {};
    if (r.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: `não suportado: ${r.subtype}` } });
      return;
    }
    const input = r.input || {};
    const toolCall = {
      toolCallId: r.tool_use_id || 'perm-' + m.request_id,
      name: r.tool_name,
      title: titleOf(r.tool_name, input),
      kind: kindOf(r.tool_name),
      rawInput: input,
      content: contentOf(r.tool_name, input),
    };
    const options = [{ optionId: 'allow', name: 'Permitir', kind: 'allow_once' }];
    if (Array.isArray(r.permission_suggestions) && r.permission_suggestions.length)
      options.push({ optionId: 'always', name: 'Sempre permitir', kind: 'allow_always' });
    options.push({ optionId: 'deny', name: 'Negar', kind: 'reject_once' });

    Promise.resolve()
      .then(() => this.opts.onPermission(toolCall, options))
      .then((choice) => {
        let response;
        if (choice === 'allow' || choice === 'always') {
          response = { behavior: 'allow', updatedInput: input };
          if (choice === 'always') response.updatedPermissions = r.permission_suggestions;
        } else {
          response = { behavior: 'deny', message: choice ? 'O usuário negou.' : 'Cancelado pelo usuário.', interrupt: !choice };
        }
        return response;
      })
      .catch((e) => {
        this.opts.log(`[claude] erro ao validar permissão de ${r.tool_name}: ${e && e.message}\n`);
        return { behavior: 'deny', message: 'erro ao validar permissão' };
      })
      .then((response) => {
        this.write({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response } });
      });
  }

  control(subtype, extra) {
    const id = `apo_${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`sem resposta para ${subtype}`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ type: 'control_request', request_id: id, request: { subtype, ...(extra || {}) } });
    });
  }

  async prompt(blocks) {
    if (this.exited) throw new Error('O Claude não está rodando');
    if (this.turn) throw new Error('Já tem uma resposta em andamento');
    // o Claude está numa resposta que começou sozinho: o pedido espera ela acabar, senão o fim
    // dela encerraria o nosso pedido antes da hora
    if (this.autoTurn) await new Promise((r) => this.autoTurn.waiters.push(r));
    if (this.exited) throw new Error('O Claude não está rodando');
    return this.sendPrompt(blocks);
  }

  sendPrompt(blocks) {
    const content = toClaudeContent(blocks);
    if (this.autonomy && this.autonomy !== this.lastSentAutonomy) {
      content.unshift({ type: 'text', text: `[autonomia: ${this.autonomy}]` });
      this.lastSentAutonomy = this.autonomy;
    }
    this.cancelled = false;
    this.turnStart = Date.now();
    return new Promise((resolve, reject) => {
      this.turn = { resolve, reject };
      this.write({ type: 'user', message: { role: 'user', content } });
    });
  }

  cancel() {
    // Parar também vale para a resposta que o Claude começou sozinho
    if (!this.turn && this.autoTurn) {
      this.control('interrupt').catch(() => {});
      return;
    }
    if (!this.turn) return;
    this.cancelled = true;
    // se o CLI não responder ao interrupt, o turno nunca terminaria: derruba o processo
    this.control('interrupt').catch(() => {
      if (this.turn) {
        this.opts.log('[claude] interrupt sem resposta; encerrando o processo\n');
        killTree(this.proc);
      }
    });
  }

  async setAutonomy(autonomy, permissionMode) {
    await this.control('set_permission_mode', { mode: permissionMode || PERMISSION_MODE[autonomy] || 'manual' });
    this.autonomy = autonomy;
  }

  async setModel(model) {
    if (modelPolicy.restricted(this.opts.modelPolicy, 'claude')) modelPolicy.resolve('claude', model, this.opts.effort, this.opts.modelCatalog, this.opts.modelPolicy, { explicitModel: true, explicitEffort: true });
    await this.control('set_model', { model });
  }

  async setConfig() {
  }

  dispose() {
    removeQuietly(this.mcpConfigFile);
    this.mcpConfigFile = null;
    this.onExit('fechado');
    killTree(this.proc);
  }
}

module.exports = { ClaudeEngine, findClaude, buildClaudeArgs, kindOf, PERMISSION_MODE };
