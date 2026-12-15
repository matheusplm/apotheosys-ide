'use strict';
// Lado da IDE do índice interno: abre os worktrees do workspace no worker, repassa mudanças de
// arquivos, mostra o estado na barra de status e monta os trechos que acompanham o pedido.
// Qualquer falha do índice só tira os trechos do turno: a IDE segue com busca textual e arquivos.
const path = require('node:path');
const { IndexClient } = require('./client');
const { dataDir, profileDir, ensureProfileDir, runtimeDir, inside } = require('./paths');
const { queryTerms, exactNames } = require('./store');
const { splitWords } = require('./chunker');

const START_DELAY_MS = 4000;
const NOTE_BUDGET = 2400;
const SEARCH_TIMEOUT_MS = 1200;
const ACTIVITY_EVERY_MS = 5000;
const FOCUS_DEBOUNCE_MS = 1500;

function enabledGlobs(obj) {
  return Object.entries(obj || {}).filter(([, on]) => on === true).map(([glob]) => glob);
}

// parte pura (testável): o bloco que vai no pedido do orquestrador
function formatContextNote(result, { budget = NOTE_BUDGET } = {}) {
  const hits = result?.results || [];
  if (!hits.length) return null;
  const head = '[Apotheosys: trechos do índice interno do projeto para este pedido. São pistas para começar: abra o arquivo atual antes de editar ou de afirmar que um trecho continua igual. Se não servirem, siga com busca textual e ferramentas de arquivo.';
  const parts = [];
  let used = head.length + 1;
  for (const hit of hits) {
    const block = `- ${hit.path}:${hit.startLine}-${hit.endLine} (${(hit.via || []).join(', ')})\n${hit.text.split('\n').map(l => '  ' + l).join('\n')}`;
    if (used + block.length + 1 > budget) break;
    parts.push(block);
    used += block.length + 1;
  }
  if (!parts.length) return null;
  return { text: `${head}\n${parts.join('\n')}]`, hits: parts.length };
}

// Só vai para o pedido o trecho com relação clara: nome ou caminho citado; quase todos os termos do
// pedido no trecho; ou boa parte dos termos e o trecho também achado pela busca semântica. A semelhança
// do e5 sozinha não separa: pedidos sem nada no projeto chegam a 0,88, como os relevantes (medido em
// test/bench com scripts/index-bench.mjs). Sem trecho que passe, o turno segue sem a nota.
const RELEVANCE = { strong: 0.75, strongMatched: 3, coverage: 0.5, matched: 2 };

function relevantHit(hit, limits = RELEVANCE) {
  const via = hit?.via || [];
  if (via.includes('símbolo') || via.includes('caminho')) return true;
  const terms = hit.terms || 0;
  const matched = hit.matched || 0;
  const coverage = hit.coverage || 0;
  if (coverage >= limits.strong && matched >= Math.min(limits.strongMatched, terms || limits.strongMatched)) return true;
  // sem vetores (modelo indisponível ou ainda gerando) a confirmação semântica não existe
  const confirmed = via.includes('semântica') || !!hit.semanticOff;
  return confirmed && coverage >= limits.coverage && matched >= Math.min(limits.matched, terms || limits.matched);
}

function relevantHits(result, limits = RELEVANCE, query = '') {
  const off = !result?.semantic;
  const integration = query.match(/\b(?:integração\s+com|integration\s+with)\s+(?:(?:o|a|the)\s+)?`?([\p{L}][\p{L}\p{N}_-]*)/iu)?.[1];
  const namedIntegration = integration && /^[\p{Lu}]/u.test(integration) ? integration.toLowerCase() : null;
  const results = (result?.results || []).filter(hit => {
    if (namedIntegration) {
      const source = `${hit.path || ''} ${hit.text || ''}`;
      const names = source.match(/[\p{L}\p{N}_-]+/gu) || [];
      if (!names.some(name => name.toLowerCase() === namedIntegration || splitWords(name).includes(namedIntegration))) return false;
    }
    return relevantHit(off ? { ...hit, semanticOff: true } : hit, limits);
  });
  return { ...(result || {}), results };
}

function worthSearching(query) {
  return queryTerms(query).length >= 2 || exactNames(query).length > 0;
}

class ProjectIndexManager {
  // profile: { storage, id } do perfil da IDE; cada perfil tem worker e bancos próprios
  constructor({ vscode, extensionPath, version, profile = null, log = () => {} }) {
    this.vscode = vscode;
    this.log = log;
    this.rootDir = dataDir();
    this.profile = profile;
    this.dataDir = profile ? profileDir(this.rootDir, profile) : this.rootDir;
    this.client = new IndexClient({ dataDir: this.dataDir, runtimeDir: runtimeDir(extensionPath), version, log: (m) => log(`[índice] ${m}`) });
    this.client.onDisconnect = () => this.scheduleReopen();
    this.statuses = new Map();
    this.timers = new Map();
    this.disposables = [];
    this.bar = null;
    this.poll = null;
    this.started = false;
  }

  config() {
    return this.vscode.workspace.getConfiguration('apotheosys');
  }

  enabled() {
    return this.config().get('index.enabled', true) !== false && this.vscode.workspace.isTrusted !== false;
  }

  active(client = this.client) {
    return this.started && client === this.client && this.enabled();
  }

  // trechos anexados automaticamente ao pedido; desligado, o orquestrador ainda tem projeto_buscar
  autoContext() {
    return this.config().get('index.autoContext', true) !== false;
  }

  roots() {
    return (this.vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === 'file').map(f => f.uri.fsPath);
  }

  exclude() {
    const files = this.vscode.workspace.getConfiguration('files').get('exclude', {});
    const search = this.vscode.workspace.getConfiguration('search').get('exclude', {});
    const own = this.config().get('index.exclude', []);
    return [...new Set([...enabledGlobs(files), ...enabledGlobs(search), ...(Array.isArray(own) ? own : [])])].filter(g => typeof g === 'string' && g.length < 300);
  }

  start(context) {
    const vscode = this.vscode;
    if (this.profile) {
      try { ensureProfileDir(this.rootDir, this.profile); } catch (error) { this.log(`[índice] ${error.message}`); }
    }
    this.bar = vscode.window.createStatusBarItem('apotheosys.projectIndex', vscode.StatusBarAlignment.Left, 89);
    this.bar.name = 'Índice do projeto';
    this.bar.command = 'apotheosys.indexStatus';
    this.disposables.push(
      this.bar,
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.openAll()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('apotheosys.index') || e.affectsConfiguration('files.exclude') || e.affectsConfiguration('search.exclude')) {
          if (this.enabled()) this.openAll();
          else this.stop();
        }
      }),
      vscode.workspace.onDidGrantWorkspaceTrust?.(() => this.openAll()) || { dispose() {} },
    );
    // digitação e troca de editor: o worker reduz o ritmo dos vetores e prioriza os arquivos abertos
    if (vscode.workspace.onDidChangeTextDocument) this.disposables.push(vscode.workspace.onDidChangeTextDocument((e) => { if (e.document?.uri?.scheme === 'file') this.activity(); }));
    if (vscode.window.onDidChangeVisibleTextEditors) this.disposables.push(vscode.window.onDidChangeVisibleTextEditors(() => this.scheduleFocus()));
    if (vscode.window.onDidChangeActiveTextEditor) this.disposables.push(vscode.window.onDidChangeActiveTextEditor(() => { this.activity(); this.scheduleFocus(); }));
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const changed = (uri) => this.onFileChange(uri);
    this.disposables.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed));
    context?.subscriptions.push({ dispose: () => this.dispose() });
    this.startTimer = setTimeout(() => this.openAll(), START_DELAY_MS);
    this.startTimer.unref?.();
    this.started = true;
  }

  async openAll() {
    const client = this.client;
    if (!this.active(client)) return;
    const exclude = this.exclude();
    const roots = this.roots();
    const currentRoots = new Set(roots);
    for (const root of this.statuses.keys()) {
      if (!currentRoots.has(root)) this.statuses.delete(root);
    }
    for (const root of roots) {
      try {
        const status = await client.call('open', { root, exclude }, 8000);
        if (!this.active(client)) return;
        if (!this.roots().includes(root)) continue;
        this.statuses.set(root, status);
      } catch (error) {
        if (!this.active(client)) return;
        if (!this.roots().includes(root)) continue;
        this.statuses.set(root, { root, state: 'falhou', error: error.message });
        this.log(`[índice] ${root}: ${error.message}`);
      }
    }
    this.render();
    this.startPolling();
    this.scheduleFocus();
  }

  // avisa no máximo a cada 5 s que a IDE está em uso
  activity() {
    if (!this.started || !this.enabled() || !this.statuses.size) return;
    const now = Date.now();
    if (now - (this.lastActivity || 0) < ACTIVITY_EVERY_MS) return;
    this.lastActivity = now;
    this.client.call('activity', {}, 2000).catch(() => {});
  }

  // arquivos abertos por worktree, para os vetores começarem por eles
  openFiles() {
    const byRoot = new Map();
    for (const editor of this.vscode.window.visibleTextEditors || []) {
      const uri = editor?.document?.uri;
      if (uri?.scheme !== 'file') continue;
      const root = this.rootFor(uri.fsPath);
      if (!root) continue;
      const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
      if (!byRoot.has(root)) byRoot.set(root, []);
      byRoot.get(root).push(rel);
    }
    const active = this.vscode.window.activeTextEditor?.document?.uri;
    if (active?.scheme === 'file') {
      const root = this.rootFor(active.fsPath);
      if (root) {
        const rel = path.relative(root, active.fsPath).split(path.sep).join('/');
        byRoot.set(root, [rel, ...(byRoot.get(root) || []).filter(p => p !== rel)]);
      }
    }
    return byRoot;
  }

  scheduleFocus() {
    if (!this.started || !this.enabled()) return;
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(() => {
      for (const [root, paths] of this.openFiles()) {
        if (this.statuses.has(root)) this.client.call('focus', { root, paths: paths.slice(0, 30) }, 2000).catch(() => {});
      }
    }, FOCUS_DEBOUNCE_MS);
    this.focusTimer.unref?.();
  }

  scheduleReopen() {
    if (!this.started || !this.enabled()) return;
    clearTimeout(this.reopenTimer);
    this.reopenTimer = setTimeout(() => this.openAll(), 3000);
    this.reopenTimer.unref?.();
  }

  startPolling() {
    clearTimeout(this.poll);
    if (!this.active() || !this.statuses.size) return;
    const busy = [...this.statuses.values()].some(s => ['abrindo', 'indexando', 'gerando vetores'].includes(s.state) || s.queued);
    this.poll = setTimeout(() => this.refresh(), busy ? 2500 : 30000);
    this.poll.unref?.();
  }

  async refresh() {
    const client = this.client;
    if (!this.active(client)) return;
    for (const root of this.roots()) {
      try {
        const status = await client.call('status', { root }, 4000);
        if (!this.active(client)) return;
        if (!this.roots().includes(root)) continue;
        this.statuses.set(root, status);
      } catch (error) {
        if (!this.active(client)) return;
        if (!this.roots().includes(root)) continue;
        this.statuses.set(root, { root, state: 'falhou', error: error.message });
      }
    }
    this.render();
    this.startPolling();
  }

  onFileChange(uri) {
    const client = this.client;
    if (uri.scheme !== 'file' || !this.active(client)) return;
    const file = uri.fsPath;
    const parts = file.split(/[\\/]/);
    // dentro do .git só importa a troca de branch
    const gitIndex = parts.lastIndexOf('.git');
    if (gitIndex >= 0 && parts.slice(gitIndex + 1).join('/') !== 'HEAD') return;
    if (parts.includes('node_modules')) return;
    const root = this.rootFor(file);
    if (!root) return;
    clearTimeout(this.timers.get(root));
    const t = setTimeout(() => {
      this.timers.delete(root);
      if (!this.active(client) || !this.roots().includes(root)) return;
      client.call('changed', { root }, 4000).then(() => {
        if (this.active(client)) this.startPolling();
      }, () => {});
    }, 1500);
    t.unref?.();
    this.timers.set(root, t);
  }

  // estado num lugar só: barra de status e o que o chat mostra
  summary() {
    const list = [...this.statuses.values()].filter(s => !/não é um repositório Git/.test(s.error || ''));
    if (!list.length) return null;
    const failed = list.find(s => s.state === 'falhou');
    const working = list.find(s => ['abrindo', 'indexando'].includes(s.state) || s.queued);
    const vectoring = list.find(s => s.state === 'gerando vetores');
    if (failed) return { icon: 'warning', text: 'Índice indisponível', detail: failed.error || 'falha no índice' };
    if (working) {
      const p = working.progress || {};
      const pct = p.total ? Math.floor((p.done / p.total) * 100) : 0;
      return { icon: 'sync~spin', text: `Índice ${pct}%`, detail: `Indexando ${p.done || 0} de ${p.total || '?'} arquivos.` };
    }
    if (vectoring) {
      const pct = vectoring.hashes ? Math.floor((vectoring.vectors / vectoring.hashes) * 100) : 0;
      return { icon: 'database', text: `Índice · busca semântica ${pct}%`, detail: 'A busca por texto e símbolos já funciona; a semântica está sendo preparada.' };
    }
    const files = list.reduce((a, s) => a + (s.files || 0), 0);
    const chunks = list.reduce((a, s) => a + (s.chunks || 0), 0);
    const semantic = list.every(s => s.semantic);
    return { icon: 'database', text: 'Índice', detail: `${files} arquivos, ${chunks} trechos. Busca ${semantic ? 'por texto, símbolos e semântica' : 'por texto e símbolos (modelo local indisponível)'}.` };
  }

  render() {
    if (!this.bar) return;
    const s = this.enabled() ? this.summary() : null;
    if (!s) { this.bar.hide(); return; }
    this.bar.text = `$(${s.icon}) ${s.text}`;
    this.bar.tooltip = `Índice interno do projeto\n${s.detail}`;
    this.bar.show();
  }

  rootFor(cwd) {
    return this.roots().filter(root => inside(root, cwd)).sort((a, b) => b.length - a.length)[0];
  }

  // busca com prazo curto; sem resposta útil, o turno segue sem os trechos
  async contextFor(cwd, query) {
    if (!this.started || !this.enabled() || !this.autoContext() || !cwd || !worthSearching(query)) return null;
    const root = this.rootFor(cwd);
    if (!root) return null;
    // um turno começando também é uso da IDE: os agentes disputam CPU com os vetores
    this.activity();
    const client = this.client;
    const started = Date.now();
    try {
      const result = await client.call('search', { root, cwd, query: String(query).slice(0, 2000), limit: 6 }, SEARCH_TIMEOUT_MS);
      if (!this.active(client) || !this.autoContext() || this.rootFor(cwd) !== root) return null;
      const relevant = relevantHits(result, RELEVANCE, query);
      const note = formatContextNote(relevant);
      const out = { note: note?.text || null, hits: note?.hits || 0, chars: note?.text.length || 0, ms: Date.now() - started, semantic: !!result?.semantic, state: result?.state, dropped: (result?.results?.length || 0) - relevant.results.length };
      this.log(`[índice] ${out.hits} trechos, ${out.chars} caracteres, ${out.ms} ms${out.semantic ? ', com semântica' : ''}${out.dropped ? `, ${out.dropped} descartados por pouca relação` : ''}`);
      return out;
    } catch (error) {
      this.log(`[índice] busca ignorada: ${error.message}`);
      return null;
    }
  }

  async rebuild() {
    const client = this.client;
    for (const root of this.roots()) {
      if (!this.active(client)) return;
      await client.call('rebuild', { root }, 8000).catch((error) => {
        if (this.active(client)) this.log(`[índice] ${error.message}`);
      });
    }
    if (this.active(client)) await this.refresh();
  }

  clearSchedules() {
    clearTimeout(this.startTimer);
    clearTimeout(this.poll);
    clearTimeout(this.reopenTimer);
    clearTimeout(this.focusTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  stop() {
    this.clearSchedules();
    this.client.dispose();
    this.client = new IndexClient({ dataDir: this.client.dataDir, runtimeDir: this.client.runtimeDir, version: this.client.version, log: this.client.log });
    this.client.onDisconnect = () => this.scheduleReopen();
    this.statuses.clear();
    this.render();
  }

  dispose() {
    this.started = false;
    this.clearSchedules();
    this.disposables.forEach(d => { try { d.dispose(); } catch { /* já descartado */ } });
    this.disposables = [];
    this.client.dispose();
  }
}

module.exports = { ProjectIndexManager, formatContextNote, worthSearching, relevantHit, relevantHits, RELEVANCE };
