'use strict';
const modelPolicy = require('../lib/model-policy');
const { AcpConnection } = require('./acp');
const { findAgy } = require('./locate');
const { AgySubagentWatcher } = require('./agy-subagents');

const CTRL_TIMEOUT_MS = 30000;
const CANCEL_GRACE_MS = 10000;
const KILL_TIMEOUT_MS = 90000;
const LATE = Symbol('late');
const MODE = { perguntar: 'default', auto: 'auto', planejar: 'plan' };
const AUTO_UNAVAILABLE = /auto mode is not available/i;
const AUTONOMY_MODE_KEY = { planejar: 'plan', perguntar: 'ask', auto: 'auto' };

const MODE_MATCH = {
  plan: /read.?only|plan/i,
  ask: /read.?only|untrusted|on.?request|ask|default/i,
  edits: /(?:accept.?edits?|workspace.?write|\bedits?\b|\bwrite\b)/i,
  auto: /(?:^auto$|\bauto\b)/i,
  full: /full|danger|bypass|yolo/i,
};

function tagBridge(u) {
  const input = u.rawInput || u.args;
  if (u.name === 'read_file') {
    u.kind = 'read';
    u.title ||= input?.Path;
    return;
  }
  if (u.name === 'call_mcp_tool') {
    if (!/^(claude|gemini|gpt)$/.test(input?.ServerName) || input.ToolName !== `ask_${input.ServerName}`) return;
    u.name = input.ToolName;
    u.rawInput = input.Arguments || {};
    u.args = u.rawInput;
  }
  const m = /^(?:mcp__\w+__)?ask_(claude|gemini|gpt)$/.exec(u.name || '');
  if (!m) return;
  u.kind = m[1];
  if (u.rawInput && u.rawInput.prompt) u.title = String(u.rawInput.prompt).replace(/\s+/g, ' ').slice(0, 100);
  else if (/^Run mcp|ask_/.test(u.title || '')) delete u.title;
}

class GeminiEngine {
  constructor(opts) {
    this.opts = opts;
    this.kind = opts.kind || 'gemini';
    this.exe = this.kind === 'gemini' ? findAgy(opts.exe) : opts.exe;
    this.args = opts.args || (this.kind === 'gemini' ? ['acp'] : []);
    this.sessionId = null;
    this.options = [];
    this.modes = null;
    this.tier = '';
    this.permSeq = 0;
    this.authMethods = [];
    this.busy = false;
    this.lastSentAutonomy = null;
  }

  get configOptions() {
    return this.options;
  }

  stopWatcher() {
    if (this.watcher) {
      this.watcher.stop();
      this.watcher = null;
    }
  }

  async start() {
    const o = this.opts;
    if (modelPolicy.restricted(o.modelPolicy, 'gemini')) {
      modelPolicy.resolve('gemini', o.model, null, o.modelCatalog, o.modelPolicy, { explicitModel: true });
      this.modelSettingsFile = modelPolicy.geminiSettings(o.modelPolicy);
      this.args = [...this.args, '--settings', this.modelSettingsFile];
    }
    o.log(`[${this.kind}] ${this.exe} ${this.args.join(' ')} (em ${o.cwd})\n`);
    this.conn = new AcpConnection({
      command: this.exe,
      args: this.args,
      cwd: o.cwd,
      // conta da vez (CODEX_HOME de uma conta extra do GPT); vazio = conta da máquina
      env: o.env || undefined,
      label: this.kind === 'gpt' ? 'codex-acp' : 'agy',
      log: o.log,
      onNotification: (method, params) => {
        if (method === 'session/update' && params && params.sessionId === this.sessionId) {
          const u = params.update || {};
          if (u.sessionUpdate === 'config_option_update' && Array.isArray(u.configOptions)) this.options = u.configOptions;
          if (u.name === 'invoke_subagent' && this.kind === 'gemini') this.watchSubagents();
          if (u.name === 'invoke_subagent') {
            const a = u.rawInput || u.args || {};
            u.kind = 'agent';
            u.asyncAgent = true;
            u.rawInput = { subagent_type: a.Role || a.TypeName || 'subagente', description: String(a.Prompt || '').replace(/\s+/g, ' ').slice(0, 120), prompt: a.Prompt || '', model: a.Model };
            delete u.title;
          } else if (u.name === 'schedule') {
            const a = u.rawInput || u.args || {};
            u.title = `Agendou uma checagem em ${a.DurationSeconds || '?'}s`;
          }
          if (/^(read|edit|delete|move)$/.test(u.kind || '') && Array.isArray(u.locations) && u.locations[0] && u.locations[0].path && /^File\s+/i.test(u.title || '')) {
            u.title = u.locations[0].path;
          }
          tagBridge(u);
          o.onUpdate(u);
        }
      },
      onRequest: (method, params) => {
        if (method !== 'session/request_permission') throw new Error(`Método não suportado: ${method}`);
        if (this.kind === 'gemini' && /^schedule$/.test(String((params.toolCall && (params.toolCall.name || params.toolCall.title)) || ''))) return { outcome: { outcome: 'cancelled' } };
        if (modelPolicy.restricted(o.modelPolicy, 'gemini') && /invoke_subagent/.test(params.toolCall && (params.toolCall.name || params.toolCall.title) || '')) return { outcome: { outcome: 'cancelled' } };
        return Promise.resolve()
          .then(() => o.onPermission(params.toolCall, params.options || []))
          .then((optionId) => ({
            outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
          }));
      },
      onExit: (info) => {
        this.stopWatcher();
        this.busy = false;
        o.onExit(info);
      },
    });
    const init = await this.conn.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'apotheosys', version: '0.7.0' },
      },
      CTRL_TIMEOUT_MS
    );
    this.authMethods = (init && init.authMethods) || [];
    if (this.opts.resume) {
      // só o session/load decide se a sessão reabriu; erro de autonomia depois dele não é sessão perdida
      let loaded = false;
      try {
        await this.loadSession(this.opts.resume);
        loaded = true;
      } catch (e) {
        this.opts.log(`[${this.kind}] não deu para reabrir a sessão (${e.message}); abrindo uma nova\n`);
        this.resumeFailed = true;
      }
      if (loaded) {
        if (this.kind === 'gemini') this.watchSubagents();
        await this.setAutonomy(this.opts.autonomy, this.opts.mode);
        if (this.opts.model) await this.setModel(this.opts.model).catch((e) => { if (modelPolicy.restricted(this.opts.modelPolicy, 'gemini')) throw e; this.opts.log(`[${this.kind}] modelo: ${e.message}\n`); });
        return;
      }
    }
    await this.newSession();
  }

  applySession(res) {
    if (res && Array.isArray(res.configOptions)) this.options = res.configOptions;
    if (res && res.modes) this.modes = res.modes;
    const tier = res && res._meta && res._meta.antigravity && res._meta.antigravity.tier;
    if (tier && tier.name) this.tier = tier.name;
    const models = res && res.models && res.models.availableModels;
    if (models && models.length && this.opts.onModels) this.opts.onModels(models);
  }

  sessionParams() {
    const p = { cwd: this.opts.cwd, mcpServers: this.opts.mcpServers || [] };
    if (this.opts.addDirs && this.opts.addDirs.length) p.additionalDirectories = this.opts.addDirs;
    if (this.opts.systemPrompt && this.kind === 'gemini') p._meta = { antigravity: { systemPrompt: { append: this.opts.systemPrompt } } };
    return p;
  }

  async openSession() {
    try {
      return await this.conn.request('session/new', this.sessionParams(), CTRL_TIMEOUT_MS);
    } catch (e) {
      if (!/auth|login|sign.?in|credential/i.test(e.message) || !this.authMethods.length) throw e;
      const method = this.authMethods.find((m) => /chatgpt|oauth|personal|google/i.test(`${m.id} ${m.name}`)) || this.authMethods[0];
      this.opts.log(`[${this.kind}] pedindo login (${method.id})\n`);
      await this.conn.request('authenticate', { methodId: method.id });
      return this.conn.request('session/new', this.sessionParams(), CTRL_TIMEOUT_MS);
    }
  }

  async newSession() {
    this.stopWatcher();
    const res = await this.openSession();
    this.sessionId = res.sessionId;
    this.applySession(res);
    this.lastSentAutonomy = null;
    if (this.kind !== 'gemini' && this.opts.systemPrompt) this.firstNote = this.opts.systemPrompt;
    await this.setAutonomy(this.opts.autonomy, this.opts.mode);
    if (this.opts.model) await this.setModel(this.opts.model).catch((e) => { if (modelPolicy.restricted(this.opts.modelPolicy, 'gemini')) throw e; this.opts.log(`[${this.kind}] modelo: ${e.message}\n`); });
  }

  async setModel(modelId) {
    if (modelPolicy.restricted(this.opts.modelPolicy, 'gemini')) {
      const selected = modelPolicy.resolve('gemini', modelId, null, this.opts.modelCatalog, this.opts.modelPolicy, { explicitModel: true });
      modelId = selected.model + (selected.effort ? '-' + selected.effort : '');
    }
    this.opts.model = modelId;
    if (!modelId || modelId === 'default') return;
    await this.conn.request('session/set_model', { sessionId: this.sessionId, modelId }, CTRL_TIMEOUT_MS);
  }

  async prompt(blocks) {
    if (this.busy) throw new Error('Já tem uma resposta em andamento');
    this.busy = true;
    try {
      if (this.autonomyNotice) {
        this.opts.onUpdate({ sessionUpdate: 'engine_notice', text: this.autonomyNotice });
        this.autonomyNotice = null;
      }
      const notes = [];
      const hadFirstNote = !!this.firstNote;
      const sendAutonomy = this.opts.autonomy && this.opts.autonomy !== this.lastSentAutonomy ? this.opts.autonomy : null;
      if (hadFirstNote) notes.push(`[Instruções do Apotheosys]\n${this.firstNote}`);
      if (sendAutonomy) notes.push(`[autonomia: ${sendAutonomy}]`);
      if (notes.length) blocks = [{ type: 'text', text: notes.join('\n\n') }, ...blocks];
      const started = Date.now();
      this.hardCancelled = false;
      let res;
      try {
        res = await this.conn.request('session/prompt', { sessionId: this.sessionId, prompt: blocks });
      } catch (e) {
        if (this.hardCancelled) return { stopReason: 'cancelled', usage: null };
        throw e;
      }
      if (hadFirstNote) this.firstNote = null;
      if (sendAutonomy) this.lastSentAutonomy = sendAutonomy;
      const u = (res && res.usage) || {};
      return {
        stopReason: res && res.stopReason,
        usage: {
          input: u.inputTokens || 0,
          output: u.outputTokens || 0,
          cacheRead: u.cachedReadTokens || 0,
          cacheWrite: u.cachedWriteTokens || 0,
          thought: u.thoughtTokens || 0,
          costUsd: null,
          durationMs: Date.now() - started,
          byModel: this.opts.model ? { [this.opts.model]: { tokens: u.totalTokens || 0 } } : {},
        },
      };
    } finally {
      this.busy = false;
      if (this.cancelTimer) clearTimeout(this.cancelTimer);
      this.cancelTimer = null;
    }
  }

  // session/cancel é só um pedido: se o agy não fechar o turno logo, derruba a conexão
  // (o runner sobe outra com session/load na próxima mensagem).
  cancel() {
    if (!this.conn || !this.sessionId) return;
    this.conn.notify('session/cancel', { sessionId: this.sessionId });
    if (!this.busy || this.cancelTimer) return;
    const grace = this.opts.cancelGraceMs || CANCEL_GRACE_MS;
    this.cancelTimer = setTimeout(() => {
      this.cancelTimer = null;
      if (!this.busy || !this.conn) return;
      this.opts.log(`[${this.kind}] o turno não parou ${Math.round(grace / 1000)}s depois do cancelar; encerrando a conexão\n`);
      this.hardCancelled = true;
      this.conn.dispose();
    }, grace);
  }

  async setConfig(configId, value) {
    if (modelPolicy.restricted(this.opts.modelPolicy, 'gemini') && /model|effort|reason|think/i.test(configId)) throw new Error('Escolha modelo e esforço no seletor do Apotheosys, respeitando Configurações → Modelos.');
    const res = await this.conn.request('session/set_config_option', { sessionId: this.sessionId, configId, value }, CTRL_TIMEOUT_MS);
    if (res && Array.isArray(res.configOptions)) this.options = res.configOptions;
    else {
      const opt = this.options.find((x) => x.id === configId);
      if (opt) opt.currentValue = value;
    }
  }

  // Autonomia restritiva (planejar/perguntar) que não consegue ser aplicada não pode
  // falhar em silêncio: a engine ficaria num modo mais permissivo que o escolhido.
  async setAutonomy(autonomy, mode) {
    this.opts.autonomy = autonomy;
    if (mode) this.opts.mode = mode;
    const restrictive = autonomy === 'planejar' || autonomy === 'perguntar' || (mode && /^(plan|ask)$/.test(mode));
    try {
      await this.applyAutonomy(autonomy);
    } catch (e) {
      if (restrictive || e.code === 'AGY_AUTO_UNAVAILABLE') throw new Error(`Não consegui aplicar o modo "${autonomy}" no ${this.kind}: ${e.message}`);
      this.opts.log(`[${this.kind}] autonomia: ${e.message}\n`);
    }
  }

  async applyAutonomy(autonomy) {
    if (this.kind === 'gemini') {
      const mode = this.opts.mode || MODE[autonomy] || 'default';
      try {
        await this.setConfig('mode', mode);
      } catch (error) {
        if (mode !== 'auto' || !AUTO_UNAVAILABLE.test(error.message)) throw error;
        try {
          await this.setConfig('mode', 'default');
        } catch (fallback) {
          const failure = new Error(`o modo automático não está disponível e o modo padrão falhou (${fallback.message})`, { cause: fallback });
          failure.code = 'AGY_AUTO_UNAVAILABLE';
          throw failure;
        }
        this.autonomyNotice = 'O Antigravity usou o modo padrão porque o modo automático não está disponível neste computador. As permissões continuam sendo tratadas pela IDE.';
      }
      return;
    }
    const modeKey = this.opts.mode || AUTONOMY_MODE_KEY[autonomy] || 'ask';
    const want = MODE_MATCH[modeKey] || MODE_MATCH.ask;
    const list =
      (this.modes && this.modes.availableModes) ||
      (((this.options.find((x) => x.id === 'mode') || {}).options || []).map((x) => ({ id: x.value, name: x.name })));
    const pick = list.find((m) => {
      const text = `${m.id || ''} ${m.name || ''}`;
      if (modeKey !== 'full' && MODE_MATCH.full.test(text)) return false;
      if (modeKey === 'edits' && MODE_MATCH.auto.test(text)) return false;
      return want.test(m.id || '') || want.test(m.name || '');
    });
    if (!pick) throw new Error(`modo "${modeKey}" não encontrado entre os modos da engine`);
    try {
      await this.conn.request('session/set_mode', { sessionId: this.sessionId, modeId: pick.id }, CTRL_TIMEOUT_MS);
    } catch (e) {
      this.opts.log(`[${this.kind}] set_mode falhou (${e.message}); tentando config mode\n`);
      await this.setConfig('mode', pick.id);
    }
  }

  async listSessions() {
    const res = await this.conn.request('session/list', { cwd: this.opts.cwd }, CTRL_TIMEOUT_MS);
    return (res && res.sessions) || [];
  }

  async loadSession(sessionId) {
    this.stopWatcher();
    this.sessionId = sessionId;
    this.lastSentAutonomy = null;
    if (this.kind !== 'gemini' && this.opts.systemPrompt) this.firstNote = this.opts.systemPrompt;
    const res = await this.conn.request('session/load', { ...this.sessionParams(), sessionId }, CTRL_TIMEOUT_MS);
    this.applySession(res);
  }

  watchSubagents() {
    if (!this.sessionId) return;
    if (!this.watcher || this.watcher.parentId !== this.sessionId) {
      this.stopWatcher();
      this.watcher = new AgySubagentWatcher({
        parentId: this.sessionId,
        log: this.opts.log,
        onChange: (list) => this.opts.onUpdate({ sessionUpdate: 'subagents_status', list }),
      });
    }
    this.watcher.start();
  }

  // Só o próprio agy mata subagente (manage_subagents). Se ele não fizer em tempo,
  // cancela o turno e confere no disco se eles pararam, em vez de esperar para sempre.
  async killSubagent(subOrList, opts) {
    const subs = Array.isArray(subOrList) ? subOrList : [subOrList];
    const timeoutMs = (opts && opts.timeoutMs) || KILL_TIMEOUT_MS;
    const who = subs.map((x) => `"${x.role}" (conversationId ${x.id})`).join(', ');
    const text =
      `[Apotheosys: o usuário mandou encerrar ${subs.length === 1 ? 'o subagente' : 'os subagentes'} ${who}. ` +
      'Encerre agora com manage_subagents (kill) e responda numa frase curta o que eles já tinham descoberto, sem continuar a busca.]';
    const turn = this.prompt([{ type: 'text', text }]);
    let timer = null;
    const late = new Promise((resolve) => {
      timer = setTimeout(() => resolve(LATE), timeoutMs);
    });
    let res;
    try {
      res = await Promise.race([turn, late]);
    } finally {
      clearTimeout(timer);
    }
    if (res !== LATE) {
      const left = this.stillRunning(subs);
      if (left.length) this.opts.log(`[${this.kind}] o orquestrador respondeu mas ainda vejo rodando: ${left.map((x) => x.role || x.id).join(', ')}\n`);
      return res;
    }
    this.opts.log(`[${this.kind}] o orquestrador não encerrou os subagentes em ${Math.round(timeoutMs / 1000)}s; cancelando o turno\n`);
    this.cancel();
    const after = await turn.catch(() => ({ stopReason: 'cancelled' }));
    const left = this.stillRunning(subs);
    if (left.length) {
      throw new Error(
        `O Gemini não encerrou ${left.map((x) => `"${x.role || x.id}"`).join(', ')} em ${Math.round(timeoutMs / 1000)}s. ` +
          'Cancelei o turno; se continuar rodando, feche e reabra a conversa para derrubar o agy.'
      );
    }
    return { ...(after || {}), stopReason: 'cancelled', killTimedOut: true };
  }

  stillRunning(subs) {
    if (!this.watcher) return [];
    let list;
    try {
      list = this.watcher.snapshot();
    } catch {
      return [];
    }
    const ids = new Set(subs.map((x) => x.id));
    return list.filter((x) => ids.has(x.id) && x.status === 'running');
  }

  dispose() {
    if (this.modelSettingsFile) { try { require('fs').unlinkSync(this.modelSettingsFile); } catch {} this.modelSettingsFile = null; }
    this.stopWatcher();
    if (this.cancelTimer) clearTimeout(this.cancelTimer);
    this.cancelTimer = null;
    if (this.conn) this.conn.dispose();
  }
}

module.exports = { GeminiEngine, findAgy, tagBridge };
