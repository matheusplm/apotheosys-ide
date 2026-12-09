'use strict';
const modelPolicy = require('../lib/model-policy');
const { isLimitError } = require('../limits');

// agyc: Claude pelo Antigravity (agy com os modelos Claude, cota separada "Claude e GPT")
const MEMBER_IDS = ['claude', 'codex', 'agy', 'agyc'];
const ALIAS = { claude: 'claude', codex: 'codex', gpt: 'codex', agy: 'agy', gemini: 'agy', antigravity: 'agy', agyc: 'agyc', agy3p: 'agyc' };
const QUOTA_OF = { claude: 'claude', codex: 'gpt', agy: 'gemini', agyc: 'agy3p' };
const PROVIDER_OF = { claude: 'claude', codex: 'gpt', agy: 'gemini', agyc: 'gemini' };
const ENGINE_NAME = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', agyc: 'Claude (via Antigravity)', unified: 'Apotheosys' };
const DEFAULT_MODEL = { claude: 'sonnet', codex: null, agy: null, agyc: null };
const CLAUDE_TOOLS = ['Task', 'Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'NotebookEdit'];
const AGY_EFFORT = /-(minimal|low|medium|high|xhigh|max|ultra)$/;

function engineIdOf(id) {
  return ALIAS[String(id || '').trim().toLowerCase()] || null;
}

function envMap(env) {
  if (Array.isArray(env)) {
    const out = {};
    env.forEach((e) => {
      if (e && e.name) out[e.name] = String(e.value == null ? '' : e.value);
    });
    return out;
  }
  const out = {};
  Object.entries(env && typeof env === 'object' ? env : {}).forEach(([k, v]) => (out[k] = String(v == null ? '' : v)));
  return out;
}

function normalizeMcp(servers) {
  if (!servers) return [];
  if (!Array.isArray(servers)) {
    const map = servers.mcpServers && typeof servers.mcpServers === 'object' ? servers.mcpServers : servers;
    servers = Object.entries(map).map(([name, s]) => ({ name, ...(s || {}) }));
  }
  const seen = new Set();
  const out = [];
  servers.forEach((s) => {
    if (!s || !s.name || !s.command || seen.has(s.name)) return;
    seen.add(s.name);
    out.push({ name: String(s.name), command: String(s.command), args: Array.isArray(s.args) ? s.args.map(String) : [], env: envMap(s.env) });
  });
  return out;
}

function toClaudeMcpConfig(servers) {
  const mcpServers = {};
  normalizeMcp(servers).forEach((s) => (mcpServers[s.name] = { type: 'stdio', command: s.command, args: s.args, env: s.env }));
  return { mcpServers };
}

function toAcpMcpServers(servers) {
  return normalizeMcp(servers).map((s) => ({ name: s.name, command: s.command, args: s.args, env: Object.entries(s.env).map(([name, value]) => ({ name, value })) }));
}

function agyModel(model, effort) {
  if (!model || model === 'default') return null;
  return effort && !AGY_EFFORT.test(model) ? `${model}-${effort}` : model;
}

function textOf(u) {
  return u && u.content && u.content.type === 'text' ? u.content.text || '' : '';
}

function toEvent(u, engine) {
  const update = { ...u, engine };
  const base = { engine, update };
  switch (u && u.sessionUpdate) {
    case 'agent_message_chunk':
      return { ...base, type: 'text', text: textOf(u) };
    case 'agent_thought_chunk':
      return { ...base, type: 'thought', text: textOf(u) };
    case 'tool_call':
    case 'tool_call_update':
      return { ...base, type: 'tool', id: u.toolCallId, name: u.name, kind: u.kind, title: u.title, status: u.status };
    case 'plan':
      return { ...base, type: 'plan', entries: u.entries || [] };
    case 'usage_update':
      return { ...base, type: 'usage', used: u.used, size: u.size };
    case 'rate_limits':
      return { ...base, type: 'limit', windows: u.windows || {}, status: u.status };
    default:
      return { ...base, type: 'update' };
  }
}

function toBlocks(prompt) {
  if (Array.isArray(prompt)) return prompt.slice();
  return [{ type: 'text', text: String(prompt == null ? '' : prompt) }];
}

function defaultFactory(id) {
  if (id === 'claude') return (o) => new (require('./claude').ClaudeEngine)(o);
  if (id === 'codex') return (o) => new (require('./codex').CodexEngine)(o);
  return (o) => new (require('./gemini').GeminiEngine)(o);
}

function instanceOptions(id, req, deps, handlers) {
  const mcp = normalizeMcp(req.mcpServers);
  const common = {
    cwd: req.cwd,
    pathMappings: req.pathMappings,
    modelPolicy: req.modelPolicy,
    modelCatalog: req.modelCatalog,
    autonomy: req.autonomy || 'perguntar',
    systemPrompt: req.systemPrompt || '',
    addDirs: req.addDirs || [],
    log: deps.log || (() => {}),
    resume: req.resume || null,
    // conta da vez: CLAUDE_CONFIG_DIR / CODEX_HOME de uma conta extra (vazio = conta da máquina)
    env: (typeof deps.env === 'function' ? deps.env() : deps.env) || undefined,
    ...handlers,
  };
  if (id === 'claude') {
    const tools = req.tools || CLAUDE_TOOLS.concat(req.web ? ['WebSearch', 'WebFetch'] : []);
    return {
      ...common,
      exe: deps.exe,
      model: req.model || DEFAULT_MODEL.claude,
      effort: req.effort || null,
      permissionMode: req.permissionMode || null,
      mcpConfig: mcp.length ? toClaudeMcpConfig(mcp) : null,
      tools,
      allowedTools: req.allowedTools || mcp.map((s) => `mcp__${s.name}`),
      baseTotals: req.baseTotals || null,
      guardSettings: deps.guardSettings || null,
      restrictCli: deps.restrictCli === true,
    };
  }
  if (id === 'codex') {
    return { ...common, exe: deps.exe, model: req.model || null, effort: req.effort || null, mode: req.permissionMode || null, mcpServers: mcp };
  }
  return { ...common, kind: 'gemini', exe: deps.exe, model: agyModel(req.model, req.effort), mode: req.permissionMode || null, mcpServers: toAcpMcpServers(mcp), onModels: deps.onModels };
}

const EFFORT_RANK = { minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };

function effortRank(effort) {
  return EFFORT_RANK[String(effort || '').toLowerCase()] || 0;
}

// O Claude troca de modelo com o processo vivo (set_model), então modelo e esforço não entram
// na chave: respawnar perde o cache de prompt. O esforço do Claude só vai na linha de comando;
// o ensure respawna só quando ele sobe (descer mantém o processo e o cache).
// O Antigravity (ACP) também troca com session/set_model; no Gemini o esforço vem embutido no id
// do modelo (gemini-x-high), então os dois saem da chave e vão juntos no set_model.
const LIVE_MODEL = new Set(['claude', 'agy', 'agyc']);

function liveModelOf(id, req) {
  if (id === 'claude') return req.model || null;
  if (id === 'agy' || id === 'agyc') return agyModel(req.model, req.effort);
  return null;
}

function runKey(id, req) {
  const mcp = normalizeMcp(req.mcpServers).map((s) => [s.name, s.command, s.args.join(' ')]);
  const live = LIVE_MODEL.has(id);
  const model = live ? null : req.model || null;
  const effort = live ? null : req.effort || null;
  return JSON.stringify([req.cwd || '', model, effort, mcp, String(req.systemPrompt || '').length, (req.addDirs || []).join('|'), !!req.web, (req.allowedTools || []).join(','), req.modelPolicy || {}, modelPolicy.restricted(req.modelPolicy, id) ? req.effort : null]);
}

function looksLikeLimitReply(text, usage) {
  const t = String(text || '').trim();
  if (!t || t.length > 300 || !isLimitError(t)) return false;
  return !usage || !usage.output;
}

function contextOf(value) {
  const v = typeof value === 'function' ? value() : value;
  return v || null;
}

const RESUME_RETRY_NOTE = 'a sessão anterior não pôde ser reaberta';

class EngineRunner {
  constructor(id, deps) {
    this.id = id;
    this.name = ENGINE_NAME[id];
    this.quota = QUOTA_OF[id];
    this.provider = PROVIDER_OF[id];
    this.deps = deps || {};
    this.factory = this.deps.factory || defaultFactory(id);
    this.sessionId = this.deps.resume || null;
    this.live = null;
    this.key = null;
    this.current = null;
    this.busy = false;
    this.lastModel = null;
    this.lastMode = null;
    this.liveEffort = null;
  }

  // a engine viva começou uma sessão nova no lugar da pedida e ainda não recebeu o histórico
  get resumeFailed() {
    return !!(this.live && this.live.resumeFailed && !this.live.contextRestored);
  }

  async detect() {
    const { PROVIDERS } = require('../providers');
    const p = PROVIDERS[this.provider];
    const cfg = this.deps.config || { get: () => undefined };
    try {
      return await p.detect(this.deps.exe || p.exe(cfg), { native: this.id === 'codex', ...(this.deps.detectCtx || {}) });
    } catch (e) {
      return { status: 'disconnected', detail: e.message };
    }
  }

  // Parar a resposta que a IA começou sozinha (fora de um pedido)
  cancelIdle() {
    if (!this.current && this.live && this.live.autoTurn && typeof this.live.cancel === 'function') this.live.cancel();
  }

  async ensure(req) {
    const key = runKey(this.id, req);
    const effortUp = this.id === 'claude' && effortRank(req.effort) > effortRank(this.liveEffort);
    if (this.live && !this.live.exited && key === this.key && !effortUp) return this.live;
    if (effortUp && this.live && this.deps.log) this.deps.log(`[${this.id}] esforço subiu para ${req.effort}; reiniciando com --resume\n`);
    this.disposeLive();
    this.liveEffort = req.effort || null;
    let inst;
    const opts = instanceOptions(this.id, { ...req, resume: req.resume || this.sessionId }, this.deps, {
      // fora de um pedido (o Claude continuando sozinho depois de um agente em segundo plano), o
      // aviso vai para quem ouve a IA ociosa em vez de ser descartado
      onUpdate: (u) => (this.current ? this.current(u) : this.onIdle && this.onIdle(u)),
      onPermission: (toolCall, options) => (this.permission ? this.permission(toolCall, options) : null),
      onExit: (info) => {
        if (inst) inst.exited = true;
        if (this.live === inst) this.live = null;
        if (this.deps.log) this.deps.log(`[${this.id}] encerrou: ${info}\n`);
      },
    });
    inst = this.factory(opts);
    this.live = inst;
    this.key = key;
    this.lastModel = opts.model || null;
    this.lastMode = `${opts.autonomy}|${req.permissionMode || ''}`;
    try {
      await inst.start();
    } catch (e) {
      this.disposeLive();
      throw e;
    }
    if (inst.sessionId) this.sessionId = inst.sessionId;
    return inst;
  }

  // req.context: o que a engine perdeu desde a última vez. req.freshContext (texto ou função):
  // o histórico inteiro, usado quando a sessão antiga não reabriu e a engine começou do zero.
  async run(req) {
    const r = req || {};
    const id = this.id;
    if (modelPolicy.restricted(r.modelPolicy, id)) modelPolicy.resolve(id, r.model, r.effort, r.modelCatalog, r.modelPolicy, { explicitModel: true, explicitEffort: true });
    const emit = (ev) => {
      if (r.onEvent) r.onEvent(ev);
    };
    if (this.busy) throw new Error(`${this.name} já está respondendo`);
    if (r.signal && r.signal.aborted) return { engine: id, text: '', stopReason: 'cancelled', usage: null, sessionId: this.sessionId };
    this.busy = true;
    try {
      return await this.runOnce(r, emit, false);
    } finally {
      this.busy = false;
    }
  }

  async runOnce(r, emit, retried) {
    const id = this.id;
    let limitHit = false;
    let text = '';
    let onAbort = null;
    let inst = null;
    let retry = null;
    try {
      inst = await this.ensure(r);
      const mode = `${r.autonomy || 'perguntar'}|${r.permissionMode || ''}`;
      if (mode !== this.lastMode && inst.setAutonomy) {
        await inst.setAutonomy(r.autonomy || 'perguntar', r.permissionMode || undefined);
        this.lastMode = mode;
      }
      const wantModel = liveModelOf(id, r);
      if (wantModel && this.lastModel !== wantModel && inst.setModel) {
        try {
          await inst.setModel(wantModel);
          this.lastModel = wantModel;
        } catch (e) {
          if (this.deps.log) this.deps.log(`[${id}] não consegui trocar para o modelo ${wantModel}: ${e.message}\n`);
          if (id === 'agy' || id === 'agyc') {
            // sem set_model nesta versão do agy: volta ao jeito antigo (reabre a sessão com o modelo na linha de comando)
            this.disposeLive();
            inst = await this.ensure(r);
          }
          // no Claude não marca como aplicado: a próxima tentativa repete e o log mostra o motivo
        }
      }
      this.permission = r.onPermission || null;
      this.current = (u) => {
        const ev = toEvent(u, id);
        if (ev.type === 'text') text += ev.text;
        if (ev.type === 'limit' && ev.status === 'rejected') limitHit = true;
        emit(ev);
      };
      if (r.signal) {
        onAbort = () => inst.cancel();
        r.signal.addEventListener('abort', onAbort, { once: true });
        // o Parar pode ter chegado enquanto a engine subia: não começa o turno
        if (r.signal.aborted) return { engine: id, text: '', stopReason: 'cancelled', usage: null, sessionId: this.sessionId };
      }
      const blocks = toBlocks(r.prompt);
      // sessão nova no lugar da que não reabriu (ex.: session/load do agy falhou): manda o histórico todo uma vez
      const lost = !!inst.resumeFailed && !inst.contextRestored;
      const context = lost ? contextOf(r.freshContext) || r.context : r.context;
      if (lost) inst.contextRestored = true;
      if (context) blocks.unshift({ type: 'text', text: context });
      const res = (await inst.prompt(blocks)) || {};
      if (inst.sessionId) this.sessionId = inst.sessionId;
      // o agy às vezes fecha o turno "com sucesso" só com o aviso de cota ("Individual quota reached"):
      // sem tokens de saída e texto curto de limite, isso é limite, não resposta
      if (res.stopReason !== 'cancelled' && looksLikeLimitReply(text, res.usage)) {
        limitHit = true;
        const msg = `${this.name}: ${text.trim().slice(0, 200)}`;
        text = '';
        throw new Error(msg);
      }
      const out = { engine: id, text, stopReason: res.stopReason || 'end_turn', usage: res.usage || null, sessionId: this.sessionId, freshSession: lost || undefined };
      emit({ engine: id, type: 'done', stopReason: out.stopReason, usage: out.usage, sessionId: out.sessionId });
      return out;
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      // o CLI morreu porque a sessão do --resume não existe mais: esquece ela e tenta uma vez do zero
      if (!retried && inst && inst.resumeFailed && !inst.contextRestored && !text && !(r.signal && r.signal.aborted)) {
        if (this.deps.log) this.deps.log(`[${id}] ${RESUME_RETRY_NOTE} (${err.message}); abrindo uma sessão nova\n`);
        retry = { ...r, resume: null, context: contextOf(r.freshContext) || r.context, freshContext: null };
      } else {
        err.engine = id;
        err.limit = limitHit || isLimitError(err.message);
        err.partial = text;
        emit({ engine: id, type: 'error', message: err.message, limit: err.limit });
        throw err;
      }
    } finally {
      if (onAbort && r.signal) r.signal.removeEventListener('abort', onAbort);
      this.current = null;
      this.permission = null;
    }
    this.sessionId = null;
    this.disposeLive();
    const out = await this.runOnce(retry, emit, true);
    return { ...out, freshSession: true };
  }

  cancel() {
    if (this.live && this.live.cancel) this.live.cancel();
  }

  disposeLive() {
    const inst = this.live;
    this.live = null;
    this.key = null;
    if (!inst) return;
    try {
      inst.dispose();
    } catch {}
  }

  dispose() {
    this.disposeLive();
  }
}

function createEngine(id, deps) {
  const raw = String(id || '').trim().toLowerCase();
  if (raw === 'unified') {
    const { UnifiedEngine } = require('./unified');
    return new UnifiedEngine(deps || {});
  }
  const eid = engineIdOf(raw);
  if (!eid) throw new Error(`Engine desconhecido: ${id}`);
  return new EngineRunner(eid, deps);
}

module.exports = {
  MEMBER_IDS,
  QUOTA_OF,
  PROVIDER_OF,
  ENGINE_NAME,
  DEFAULT_MODEL,
  engineIdOf,
  normalizeMcp,
  toClaudeMcpConfig,
  toAcpMcpServers,
  agyModel,
  toEvent,
  instanceOptions,
  EngineRunner,
  createEngine,
};
