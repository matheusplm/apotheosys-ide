'use strict';
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const gitData = require('./git-graph-data');
const { quickAI } = require('./ai-quick');

const GIT_CONTENT_SCHEME = 'apotheosys-git';
const PANEL_VIEW_TYPE = 'apotheosys.gitGraph';

function buildCommitMessagePrompt(diffText, branch) {
  return `Gere uma mensagem de commit clara, concisa e em português do Brasil para as alterações abaixo.

Branch atual: ${branch || 'desconhecida'}

Diff das alterações:
\`\`\`diff
${String(diffText || '').slice(0, 12000)}
\`\`\`

Regras:
- Use formato direto no imperativo (ex: "feat: adicionar filtro de busca no grafo" ou "fix: corrigir validação de hash").
- Primeira linha com no máximo 72 caracteres.
- Nunca use travessão.

Responda SOMENTE com JSON válido:
{"mensagem": "primeira linha do commit"}`;
}

class GitContentProvider {
  constructor() {
    this._onDidChange = new vscode.EventEmitter();
    this.onDidChange = this._onDidChange.event;
  }

  async provideTextDocumentContent(uri) {
    try {
      const params = new URLSearchParams(uri.query);
      const repo = params.get('repo') || '';
      const ref = params.get('ref') || '';
      const file = params.get('file') || '';
      if (!repo || !ref || !file) return '';
      return await gitData.getFileAtCommit(repo, ref, file);
    } catch {
      return '';
    }
  }

  dispose() {
    this._onDidChange.dispose();
  }
}

function makeGitUri(repo, ref, filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/');
  const query = new URLSearchParams({ repo, ref, file: clean }).toString();
  return vscode.Uri.from({
    scheme: GIT_CONTENT_SCHEME,
    path: '/' + clean,
    query,
  });
}

function graphHistoryKey(status, refs) {
  return JSON.stringify([status.head, status.branch, refs.branches, refs.remoteBranches, refs.tags, refs.extraRefs]);
}

function reusableHistoryTail(previous, status, refs, filters, firstPage) {
  if (!previous.historyKey || filters.search || filters.fileFilter || !status.head || status.branch !== previous.data.status.branch) return null;
  const oldHead = previous.data.status.head;
  if (oldHead === status.head || previous.raw[0]?.hash !== oldHead || firstPage[0]?.hash !== status.head) return null;
  const simpleHistory = filters.branch === '__ALL__' && refs.branches.length === 1 && !refs.tags.length
    && (!filters.showRemotes || !refs.remoteBranches.length);
  if (!simpleHistory && filters.branch !== '__CURRENT__') return null;
  // Outros refs podem mudar a ordem e as etiquetas mesmo depois da primeira página.
  const refsApartFromHead = (data) => JSON.stringify([
    data.branches.filter((branch) => branch.name !== status.branch),
    data.remoteBranches, data.tags, data.extraRefs,
  ]);
  if (refsApartFromHead(refs) !== refsApartFromHead(previous.data)) return null;
  const added = firstPage.findIndex((commit) => commit.hash === oldHead);
  if (added <= 0 || firstPage.slice(0, added).some((commit, index) =>
    commit.parents[0] !== firstPage[index + 1].hash || (!filters.firstParent && commit.parents.length !== 1))) return null;
  const overlap = Math.min(firstPage.length - added, previous.raw.length);
  for (let index = 0; index < overlap; index++) {
    if (firstPage[index + added].hash !== previous.raw[index].hash) return null;
  }
  return { raw: [...firstPage, ...previous.raw.slice(overlap)], added };
}

function graphRowsPatch(before, after) {
  const same = (a, b) => a === b || (a.hash === b.hash && JSON.stringify(a) === JSON.stringify(b));
  let start = 0;
  while (start < before.length && start < after.length && same(before[start], after[start])) start++;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (oldEnd > start && newEnd > start && same(before[oldEnd - 1], after[newEnd - 1])) {
    oldEnd--;
    newEnd--;
  }
  return { start, remove: oldEnd - start, rows: after.slice(start, newEnd) };
}

class GitGraphPanel {
  constructor(provider) {
    this.p = provider;
    this.panel = null;
    this.currentRepo = '';
    this.repos = [];
    this.reposAt = 0;
    this.reposScan = null;
    this.filters = {
      branch: '__ALL__',
      search: '',
      showRemotes: true,
      showStashes: true,
      firstParent: false,
      fileFilter: '',
      limit: 150,
    };
    this.watchers = [];
    this.watchEpoch = 0;
    this.refreshTimer = null;
    this.refreshWhenVisible = false;
    this.graphRequest = 0;
    this.graphAbort = null;
    this.detailsRequest = 0;
    this.graphPage = null;
    this.checkoutInProgress = false;
    this.commitCache = new Map();
  }

  workspacePaths() {
    const folders = vscode.workspace.workspaceFolders || [];
    return folders.map((f) => f.uri && f.uri.fsPath).filter(Boolean);
  }

  show() {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      const byFile = gitData.repoForFile(this.repos, this.activeFilePath());
      if (byFile && byFile.path !== this.currentRepo) {
        this.currentRepo = byFile.path;
        this.filters.branch = '__ALL__';
        this.filters.limit = 150;
        this.watchRepo(this.currentRepo);
      }
      this.refresh();
      return;
    }
    const media = vscode.Uri.joinPath(this.p.context.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel(PANEL_VIEW_TYPE, 'Git Graph · Apotheosys', vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [media],
    });
    this.panel.iconPath = vscode.Uri.joinPath(media, 'logo.png');
    this.panel.webview.html = this.html(this.panel.webview, media);
    this.panel.webview.onDidReceiveMessage((m) =>
      this.onMessage(m).catch((e) => this.post({ type: 'toast', ok: false, message: e && e.message ? e.message : String(e) }))
    );
    this.panel.onDidChangeViewState(({ webviewPanel }) => {
      if (webviewPanel.visible && this.refreshWhenVisible) this.refresh(true);
    });
    this.panel.onDidDispose(() => {
      this.graphRequest++;
      this.graphAbort?.abort();
      this.detailsRequest++;
      this.graphPage = null;
      this.clearWatchers();
      this.refreshWhenVisible = false;
      this.panel = null;
    });
  }

  post(msg) {
    if (this.panel) this.panel.webview.postMessage(msg);
  }

  clearWatchers() {
    this.watchEpoch++;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    for (const w of this.watchers) {
      try {
        w.dispose();
      } catch {}
    }
    this.watchers = [];
  }

  async watchRepo(repoPath) {
    this.clearWatchers();
    const epoch = this.watchEpoch;
    if (!repoPath || !fs.existsSync(repoPath)) return;
    const refreshWhenIdle = () => {
      this.refreshTimer = null;
      if (this.graphAbort) this.refreshTimer = setTimeout(refreshWhenIdle, 450);
      else if (this.panel?.visible) this.refresh(true);
      else if (this.panel) this.refreshWhenVisible = true;
    };
    const trigger = (uri) => {
      if (epoch !== this.watchEpoch || repoPath !== this.currentRepo) return;
      if (this.graphPage?.data.repo.path === repoPath && /^(shallow|grafts)$/.test(path.basename(uri.fsPath))) {
        this.graphPage.historyKey = null;
      }
      if (this.refreshTimer) clearTimeout(this.refreshTimer);
      this.refreshTimer = setTimeout(refreshWhenIdle, 450);
    };
    try {
      const panel = this.panel;
      const locations = await gitData.gitWatchPaths(repoPath);
      if (!panel || this.panel !== panel || this.currentRepo !== repoPath || this.watchEpoch !== epoch) return;
      for (const location of locations) {
        const gitPattern = new vscode.RelativePattern(location, '{HEAD,index,FETCH_HEAD,MERGE_HEAD,ORIG_HEAD,packed-refs,shallow,info/grafts,refs/**,logs/HEAD}');
        const gitWatcher = vscode.workspace.createFileSystemWatcher(gitPattern);
        gitWatcher.onDidChange(trigger);
        gitWatcher.onDidCreate(trigger);
        gitWatcher.onDidDelete(trigger);
        this.watchers.push(gitWatcher);
      }
    } catch {}
  }

  activeFilePath() {
    const ed = vscode.window.activeTextEditor || (this.p && this.p.lastEditor);
    return ed && ed.document && ed.document.uri.scheme === 'file' ? ed.document.uri.fsPath : '';
  }

  async ensureRepos(force) {
    const fresh = this.reposAt && Date.now() - this.reposAt < 60000;
    if (force || !fresh || !this.repos.length) {
      if (!this.reposScan) {
        this.reposScan = gitData.discoverRepos(this.workspacePaths()).finally(() => {
          this.reposScan = null;
        });
      }
      this.repos = await this.reposScan;
      this.reposAt = Date.now();
    }
    if (!this.currentRepo || !this.repos.some((r) => r.path === this.currentRepo)) {
      const byFile = gitData.repoForFile(this.repos, this.activeFilePath());
      this.currentRepo = byFile ? byFile.path : this.repos.length ? this.repos[0].path : '';
      if (this.currentRepo) this.watchRepo(this.currentRepo);
    }
    return this.repos;
  }

  showGraphPage(key, filters, raw, page, refs, count, historyKey, searching = false, resetScroll = false) {
    const previous = this.graphPage?.key === key ? this.graphPage : null;
    const metadata = { ...page, ...refs };
    const timestamp = previous?.data.commits[0]?.isUncommitted ? previous.data.commits[0].timestamp : undefined;
    const decorated = gitData.decorateGraphCommits(raw, metadata, filters, timestamp);
    const sameLayout = previous?.raw === raw
      && Boolean(previous.data.commits[0]?.isUncommitted) === Boolean(decorated[0]?.isUncommitted)
      && JSON.stringify(previous.data.stashes) === JSON.stringify(metadata.stashes);
    const graph = sameLayout
      ? {
          rows: decorated[0]?.isUncommitted
            ? [{ ...decorated[0], graph: previous.data.commits[0].graph }, ...previous.data.commits.slice(1)]
            : previous.data.commits,
          maxCols: previous.data.maxCols,
        }
      : gitData.computeGraphLayout([...new Map(decorated.map((row) => [row.hash, row])).values()], {
          firstParent: filters.firstParent,
          visibleOnly: Boolean(filters.search || filters.fileFilter),
        });
    const { commits: _raw, ...meta } = metadata;
    const data = { ...meta, commits: graph.rows, maxCols: graph.maxCols, searching };
    this.graphPage = { key, count, data, raw, historyKey, filters };
    const message = { type: 'graphData', repos: this.repos, filters, resetScroll };
    if (previous) {
      const { commits, ...dataMeta } = data;
      this.post({ ...message, data: dataMeta, rowsPatch: graphRowsPatch(previous.data.commits, commits) });
    } else {
      this.post({ ...message, data });
    }
  }

  async refresh(silent, force, more = false, { filterChange = false, resetScroll = false } = {}) {
    if (!this.panel) return;
    const pendingRefresh = Boolean(this.graphAbort || this.refreshTimer || this.refreshWhenVisible);
    this.refreshWhenVisible = false;
    this.graphAbort?.abort();
    const controller = new AbortController();
    this.graphAbort = controller;
    const request = ++this.graphRequest;
    if (!silent) this.post({ type: 'loading', loading: true });
    try {
      if ((!filterChange && !resetScroll) || !this.currentRepo) await this.ensureRepos(force);
      if (request !== this.graphRequest) return;
      if (!this.currentRepo) {
        this.post({ type: 'empty', message: 'Nenhum repositório Git encontrado na pasta aberta.' });
        return;
      }
      const repo = this.currentRepo;
      const filters = { ...this.filters };
      const key = JSON.stringify([repo, filters]);
      const previous = this.graphPage?.key === key ? this.graphPage : null;
      const cached = this.graphPage?.data.repo.path === repo ? this.graphPage.data : null;
      const append = more && Boolean(previous?.historyKey) && !pendingRefresh;
      const reuseSnapshot = filterChange && !pendingRefresh && cached && this.graphPage.historyKey
        && (!filters.showStashes || this.graphPage.filters.showStashes);
      const count = Math.max(filters.limit, previous?.count || 0) + (more && previous ? 150 : 0);
      const opts = { ...filters, layout: false, decorations: false, signal: controller.signal };
      let refs = reuseSnapshot ? cached : null;
      const metadata = append || reuseSnapshot
        ? Promise.resolve({ refs: append ? previous.data : cached })
        : gitData.getGraphRefs(repo, opts).then((value) => ({ refs: value }), (error) => ({ error }));
      const status = append ? previous.data.status : reuseSnapshot ? cached.status : await gitData.getGraphStatus(repo, opts);
      controller.signal.throwIfAborted();
      // Já temos o histórico na tela. Mudanças só no índice ou na árvore de trabalho
      // atualizam o status e as linhas locais sem repetir o log.
      if (previous && !append) {
        const fresh = await metadata;
        if (fresh.error) throw fresh.error;
        refs = fresh.refs;
        const currentKey = graphHistoryKey(status, refs);
        if (!force && !more && previous.historyKey === currentKey) {
          this.showGraphPage(key, filters, previous.raw, { ...previous.data, status }, refs, previous.count, currentKey);
          return;
        }
      }

      const seed = { status, branches: cached?.branches, remoteBranches: cached?.remoteBranches, tags: cached?.tags, remotes: cached?.remotes, worktrees: cached?.worktrees, stashes: cached?.stashes, extraRefs: cached?.extraRefs };
      const read = (limit, skip) => gitData.getGraphData(repo, { ...opts, limit, skip, previous: { ...seed, ...refs } });
      const raw = append ? [...previous.raw] : [];
      let data = append ? previous.data : null;
      let loaded = append ? previous.count : 0;
      while (loaded < count && (!data || data.hasMore)) {
        const checkingNewHead = previous && refs && !force && !more && loaded === 0
          && status.head !== previous.data.status.head && !filters.search && !filters.fileFilter;
        const size = Math.min(checkingNewHead ? filters.limit : 1000, count - loaded);
        const next = await read(size, data?.nextSkip || 0);
        controller.signal.throwIfAborted();
        const reusable = checkingNewHead && reusableHistoryTail(previous, status, refs, filters, next.commits);
        if (reusable) {
          const { raw: history, added } = reusable;
          data = { ...next, hasMore: previous.data.hasMore, nextSkip: previous.data.nextSkip + added };
          this.showGraphPage(key, filters, history, data, refs, previous.count + added, graphHistoryKey(status, refs));
          return;
        }
        raw.push(...next.commits);
        data = next;
        // A busca percorre blocos até preencher a página ou esgotar o histórico.
        if (!filters.search || next.commits.length === size || !next.hasMore) loaded += size;
        else loaded += next.commits.length;
        if (!resetScroll && !previous && (!filterChange || filters.search) && (!filters.search || next.hasMore && loaded < count)) {
          const searching = Boolean(filters.search && next.hasMore && loaded < count);
          this.showGraphPage(key, filters, raw.slice(), data, refs || {}, loaded, null, searching);
        }
      }
      const fresh = refs ? { refs } : await metadata;
      if (fresh.error) throw fresh.error;
      controller.signal.throwIfAborted();
      // Metadados da paginação incluem a fotografia do grafo anterior. Só copiar as referências.
      const { branches, remoteBranches, tags, remotes, worktrees, stashes, extraRefs } = fresh.refs;
      refs = { branches, remoteBranches, tags, remotes, worktrees, stashes, extraRefs };
      const historyKey = graphHistoryKey(status, refs);
      this.showGraphPage(key, filters, raw, data, refs, loaded, historyKey, false, resetScroll);
    } catch (e) {
      if (request === this.graphRequest && !controller.signal.aborted) this.post({ type: 'graphError', message: e && e.message ? e.message : String(e) });
    } finally {
      if (this.graphAbort === controller) this.graphAbort = null;
      if (request === this.graphRequest) this.post({ type: 'loading', loading: false });
    }
  }

  async openFileDiff(repo, file, leftRef, rightRef, title) {
    const leftUri = leftRef === 'WORKTREE'
      ? vscode.Uri.file(path.resolve(repo, file.oldPath || file.path))
      : makeGitUri(repo, leftRef, file.oldPath || file.path);
    const rightUri = rightRef === 'WORKTREE'
      ? vscode.Uri.file(path.resolve(repo, file.path))
      : makeGitUri(repo, rightRef, file.path);
    await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title || path.basename(file.path));
  }

  async sendToChat(promptText, label) {
    const target = this.p && typeof this.p.activeChat === 'function' ? this.p.activeChat() : this.p;
    if (!target || typeof target.prompt !== 'function') {
      vscode.window.showWarningMessage('O chat do Apotheosys não está disponível agora.');
      return;
    }
    if (typeof target.focusChatSurface === 'function') {
      await target.focusChatSurface();
    }
    if (!target.busy && typeof target.post === 'function') {
      target.post({ type: 'userBubble', text: promptText, attachments: [], label: label || null });
    }
    await target.prompt(promptText, false, label || null, []);
  }

  async onMessage(m) {
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    const repo = this.currentRepo;

    switch (m.type) {
      case 'ready':
        this.graphPage = null;
        await this.refresh();
        return;

      case 'refresh':
        await this.refresh(false, true);
        return;

      case 'selectRepo':
        if (m.repo && this.repos.some((r) => r.path === m.repo)) {
          this.detailsRequest++;
          this.currentRepo = m.repo;
          this.filters.branch = '__ALL__';
          this.filters.limit = 150;
          this.watchRepo(this.currentRepo);
          await this.refresh();
        }
        return;

      case 'setFilters':
        this.filters = {
          ...this.filters,
          ...(m.filters || {}),
          limit: Math.max(50, Math.min(1000, Number((m.filters && m.filters.limit) || this.filters.limit) || 150)),
        };
        await this.refresh(false, false, false, { filterChange: true });
        return;

      case 'cancelSearch':
        if (this.filters.search) this.graphAbort?.abort();
        return;

      case 'loadMore':
        await this.refresh(false, false, true);
        return;

      case 'commitDetails': {
        if (!repo) return;
        const hash = String(m.hash || '');
        const id = ++this.detailsRequest;
        const key = JSON.stringify([repo, hash]);
        const cached = hash !== gitData.UNCOMMITTED_HASH && this.commitCache.get(key);
        const reply = { type: 'commitDetails', hash };
        try {
          reply.details = cached || await gitData.getCommitDetails(repo, hash);
          if (!cached && reply.details && hash !== gitData.UNCOMMITTED_HASH) {
            if (this.commitCache.size >= 100) this.commitCache.delete(this.commitCache.keys().next().value);
            this.commitCache.set(key, reply.details);
          }
        } catch (error) {
          reply.error = error.message || 'Não foi possível carregar o commit.';
        }
        if (id === this.detailsRequest && repo === this.currentRepo) this.post(reply);
        return;
      }

      case 'compareCommits': {
        if (!repo) return;
        const id = ++this.detailsRequest;
        const fromHash = String(m.fromHash || '');
        const toHash = String(m.toHash || '');
        const reply = { type: 'compareDetails', fromHash, toHash };
        try {
          reply.details = await gitData.compareCommits(repo, fromHash, toHash);
        } catch (error) {
          reply.error = error.message || 'Não foi possível comparar os commits.';
        }
        if (id === this.detailsRequest && repo === this.currentRepo) this.post(reply);
        return;
      }

      case 'openDiff': {
        if (!repo || !m.file) return;
        const f = m.file;
        if (m.mode === 'uncommitted') {
          if (f.area === 'untracked') {
            await vscode.window.showTextDocument(vscode.Uri.file(path.resolve(repo, f.path)));
            return;
          }
          if (f.area === 'staged') {
            const leftRef = m.headHash ? m.headHash : 'EMPTY';
            await this.openFileDiff(repo, f, leftRef, 'INDEX', `${path.basename(f.path)} (Staged)`);
            return;
          }
          const leftRef = m.hasStaged ? 'INDEX' : m.headHash || 'EMPTY';
          await this.openFileDiff(repo, f, leftRef, 'WORKTREE', `${path.basename(f.path)} (Alterado)`);
          return;
        }
        if (m.mode === 'compare') {
          const leftRef = f.status === 'A' ? 'EMPTY' : String(m.fromHash || '');
          const rightRef = f.status === 'D' ? 'EMPTY' : String(m.toHash || '');
          await this.openFileDiff(repo, f, leftRef, rightRef, `${path.basename(f.path)} (${String(m.fromHash || '').slice(0, 7)} .. ${String(m.toHash || '').slice(0, 7)})`);
          return;
        }
        const commitHash = String(m.hash || '');
        const parentHash = m.parentHash ? String(m.parentHash) : 'EMPTY';
        const leftRef = f.status === 'A' ? 'EMPTY' : parentHash;
        const rightRef = f.status === 'D' ? 'EMPTY' : commitHash;
        await this.openFileDiff(repo, f, leftRef, rightRef, `${path.basename(f.path)} (${commitHash.slice(0, 7)})`);
        return;
      }

      case 'openFile': {
        if (!repo || !m.filePath) return;
        const full = path.resolve(repo, m.filePath);
        if (gitData.isInsideRoot(repo, m.filePath) && fs.existsSync(full)) {
          await vscode.window.showTextDocument(vscode.Uri.file(full));
        }
        return;
      }

      case 'copy':
        if (m.text) {
          await vscode.env.clipboard.writeText(String(m.text));
          this.post({ type: 'toast', ok: true, message: m.label || 'Copiado para a área de transferência.' });
        }
        return;

      case 'checkout':
      case 'pickCheckoutBranch':
      case 'checkoutBranch': {
        if (!repo || this.checkoutInProgress || (m.repo && m.repo !== repo)) return;
        let ref = String(m.ref || '');
        let refType = m.refType || 'branch';
        this.checkoutInProgress = true;
        try {
          if (m.type !== 'checkout') {
            let refs = Array.isArray(m.refs) ? m.refs : [];
            if (m.type === 'pickCheckoutBranch') {
              const snapshot = this.graphPage?.data;
              const meta = snapshot?.repo.path === repo && this.graphPage.historyKey && !this.refreshTimer && !this.graphAbort
                ? snapshot : await gitData.getGraphRefs(repo, { showStashes: false });
              refs = [
                ...meta.branches.filter(b => !b.isHead).map(b => ({ name: b.name, type: 'branch', upstream: b.upstream })),
                ...meta.remoteBranches.map(b => ({ name: b.name, type: 'remote' })),
              ];
            }
            if (this.currentRepo !== repo) return;
            const choices = refs.filter((item) => (item?.type === 'branch' || item?.type === 'remote') && typeof item.name === 'string')
              .map((item) => ({ label: item.name, description: item.type === 'remote' ? 'Remota' : item.upstream ? `Local · ${item.upstream}` : 'Local', refType: item.type }));
            if (!choices.length) {
              this.post({ type: 'toast', ok: true, message: 'Nenhuma outra branch disponível neste repositório.' });
              return;
            }
            const choice = m.type === 'checkoutBranch' && choices.length === 1 ? choices[0] : await vscode.window.showQuickPick(choices, { matchOnDescription: true, placeHolder: 'Escolha a branch local ou remota' });
            if (!choice || this.currentRepo !== repo) return;
            ref = choice.label;
            refType = choice.refType;
          }
          this.post({ type: 'checkoutState', working: true });
          this.graphAbort?.abort();
          const result = await gitData.checkoutRef(repo, ref, refType);
          this.post({ type: 'toast', ok: true, message: result.detached ? `${ref} aberto em HEAD desanexado.` : `Branch atual: ${result.branch}.` });
          if (this.currentRepo === repo) {
            this.detailsRequest++;
            this.graphPage = null;
            if (this.filters.branch !== '__ALL__') this.filters.branch = '__CURRENT__';
            await this.refresh(true, false, false, { resetScroll: true });
          }
        } catch (error) {
          const detail = error?.message || String(error);
          const reason = /already (?:checked out|used by worktree)/i.test(detail)
            ? 'A branch está aberta em outro worktree.'
            : /would be overwritten/i.test(detail)
            ? 'O Git protegeu as alterações locais que seriam sobrescritas.'
            : 'O Git não conseguiu concluir o checkout.';
          this.post({ type: 'toast', ok: false, message: `${reason}\n${detail}` });
        } finally {
          this.checkoutInProgress = false;
          this.post({ type: 'checkoutState', working: false });
        }
        return;
      }

      case 'createBranch': {
        if (!repo) return;
        const name = m.name || (await vscode.window.showInputBox({ prompt: 'Nome da nova branch', placeHolder: 'feature/minha-branch' }));
        if (!name) return;
        await gitData.createBranch(repo, name, m.startPoint || '', m.checkout !== false);
        this.post({ type: 'toast', ok: true, message: `Branch "${name}" criada.` });
        await this.refresh();
        return;
      }

      case 'renameBranch': {
        if (!repo || !m.oldName) return;
        const newName = await vscode.window.showInputBox({ prompt: `Renomear branch "${m.oldName}"`, value: m.oldName });
        if (!newName || newName === m.oldName) return;
        await gitData.renameBranch(repo, m.oldName, newName);
        this.post({ type: 'toast', ok: true, message: `Branch renomeada para "${newName}".` });
        await this.refresh();
        return;
      }

      case 'deleteBranch': {
        if (!repo || !m.name) return;
        const choice = await vscode.window.showWarningMessage(
          `Excluir a branch "${m.name}"?`,
          { modal: true },
          'Excluir',
          'Forçar exclusão (-D)'
        );
        if (!choice) return;
        await gitData.deleteBranch(repo, m.name, choice === 'Forçar exclusão (-D)');
        this.post({ type: 'toast', ok: true, message: `Branch "${m.name}" excluída.` });
        await this.refresh();
        return;
      }

      case 'merge': {
        if (!repo || !m.ref) return;
        const choice = await vscode.window.showWarningMessage(
          `Fazer merge de "${m.ref}" na branch atual?`,
          { modal: true },
          'Merge',
          'Merge sem fast-forward (--no-ff)'
        );
        if (!choice) return;
        await gitData.mergeRef(repo, m.ref, choice.includes('--no-ff'));
        this.post({ type: 'toast', ok: true, message: `Merge de "${m.ref}" concluído.` });
        await this.refresh();
        return;
      }

      case 'rebase': {
        if (!repo || !m.ref) return;
        const ok = await vscode.window.showWarningMessage(`Fazer rebase da branch atual sobre "${m.ref}"?`, { modal: true }, 'Rebase');
        if (!ok) return;
        await gitData.rebaseRef(repo, m.ref);
        this.post({ type: 'toast', ok: true, message: `Rebase sobre "${m.ref}" concluído.` });
        await this.refresh();
        return;
      }

      case 'cherryPick': {
        if (!repo || !m.hash) return;
        const ok = await vscode.window.showWarningMessage(`Aplicar cherry-pick do commit ${String(m.hash).slice(0, 7)} na branch atual?`, { modal: true }, 'Cherry-pick');
        if (!ok) return;
        await gitData.cherryPick(repo, m.hash);
        this.post({ type: 'toast', ok: true, message: `Cherry-pick de ${String(m.hash).slice(0, 7)} concluído.` });
        await this.refresh();
        return;
      }

      case 'revert': {
        if (!repo || !m.hash) return;
        const ok = await vscode.window.showWarningMessage(`Reverter o commit ${String(m.hash).slice(0, 7)} criando um novo commit?`, { modal: true }, 'Reverter');
        if (!ok) return;
        await gitData.revertCommit(repo, m.hash);
        this.post({ type: 'toast', ok: true, message: `Commit ${String(m.hash).slice(0, 7)} revertido.` });
        await this.refresh();
        return;
      }

      case 'reset': {
        if (!repo || !m.hash) return;
        const mode = await vscode.window.showQuickPick(
          [
            { label: 'soft', description: 'Mantém alterações preparadas (staged)' },
            { label: 'mixed', description: 'Mantém alterações no diretório de trabalho (padrão)' },
            { label: 'hard', description: 'DESCARTA todas as alterações locais desde esse commit' },
          ],
          { placeHolder: `Reset da branch atual para ${String(m.hash).slice(0, 7)}` }
        );
        if (!mode) return;
        if (mode.label === 'hard') {
          const confirm = await vscode.window.showWarningMessage(
            `Reset --hard para ${String(m.hash).slice(0, 7)} vai apagar mudanças não salvas permanentemente. Continuar?`,
            { modal: true },
            'Sim, reset --hard'
          );
          if (!confirm) return;
        }
        await gitData.resetTo(repo, m.hash, mode.label);
        this.post({ type: 'toast', ok: true, message: `Reset --${mode.label} para ${String(m.hash).slice(0, 7)} concluído.` });
        await this.refresh();
        return;
      }

      case 'createTag': {
        if (!repo) return;
        const name = await vscode.window.showInputBox({ prompt: 'Nome da tag', placeHolder: 'v1.0.0' });
        if (!name) return;
        const msg = await vscode.window.showInputBox({ prompt: 'Mensagem da tag (opcional, deixe vazio para tag leve)' });
        await gitData.createTag(repo, name, m.hash || '', msg || '');
        this.post({ type: 'toast', ok: true, message: `Tag "${name}" criada.` });
        await this.refresh();
        return;
      }

      case 'deleteTag': {
        if (!repo || !m.name) return;
        const ok = await vscode.window.showWarningMessage(`Excluir a tag "${m.name}"?`, { modal: true }, 'Excluir');
        if (!ok) return;
        await gitData.deleteTag(repo, m.name);
        this.post({ type: 'toast', ok: true, message: `Tag "${m.name}" excluída.` });
        await this.refresh();
        return;
      }

      case 'fetch':
        if (!repo) return;
        this.post({ type: 'busy', key: 'fetch', on: true });
        try {
          await gitData.fetchRemote(repo, true);
          this.post({ type: 'toast', ok: true, message: 'Fetch concluído.' });
          await this.refresh();
        } finally {
          this.post({ type: 'busy', key: 'fetch', on: false });
        }
        return;

      case 'pull':
        if (!repo) return;
        this.post({ type: 'busy', key: 'pull', on: true });
        try {
          await gitData.pullRemote(repo, !!m.rebase);
          this.post({ type: 'toast', ok: true, message: 'Pull concluído.' });
          await this.refresh();
        } finally {
          this.post({ type: 'busy', key: 'pull', on: false });
        }
        return;

      case 'push': {
        if (!repo) return;
        const confirm = await vscode.window.showWarningMessage('Enviar commits da branch atual para o remoto (git push)?', { modal: true }, 'Enviar (Push)');
        if (!confirm) return;
        this.post({ type: 'busy', key: 'push', on: true });
        try {
          await gitData.pushRemote(repo, !!m.setUpstream);
          this.post({ type: 'toast', ok: true, message: 'Push concluído.' });
          await this.refresh();
        } finally {
          this.post({ type: 'busy', key: 'push', on: false });
        }
        return;
      }

      case 'stashCreate': {
        if (!repo) return;
        const msg = await vscode.window.showInputBox({ prompt: 'Mensagem do stash (opcional)' });
        if (msg === undefined) return;
        await gitData.stashCreate(repo, msg, true);
        this.post({ type: 'toast', ok: true, message: 'Alterações guardadas no stash.' });
        await this.refresh();
        return;
      }

      case 'stashAction': {
        if (!repo || !m.action || !m.ref) return;
        if (m.action === 'drop') {
          const ok = await vscode.window.showWarningMessage(`Descartar permanentemente ${m.ref}?`, { modal: true }, 'Descartar');
          if (!ok) return;
        }
        await gitData.stashAction(repo, m.action, m.ref);
        this.post({ type: 'toast', ok: true, message: `Stash ${m.action} em ${m.ref} concluído.` });
        await this.refresh();
        return;
      }

      case 'stageFile':
        if (!repo || !m.filePath) return;
        await gitData.stageFile(repo, m.filePath);
        await this.refresh(true);
        this.post({ type: 'commitDetails', details: await gitData.getCommitDetails(repo, gitData.UNCOMMITTED_HASH) });
        return;

      case 'unstageFile':
        if (!repo || !m.filePath) return;
        await gitData.unstageFile(repo, m.filePath);
        await this.refresh(true);
        this.post({ type: 'commitDetails', details: await gitData.getCommitDetails(repo, gitData.UNCOMMITTED_HASH) });
        return;

      case 'discardFile': {
        if (!repo || !m.filePath) return;
        const ok = await vscode.window.showWarningMessage(
          `Descartar todas as alterações em "${m.filePath}"?`,
          { modal: true },
          'Descartar'
        );
        if (!ok) return;
        await gitData.discardFile(repo, m.filePath, !!m.isUntracked);
        await this.refresh(true);
        this.post({ type: 'commitDetails', details: await gitData.getCommitDetails(repo, gitData.UNCOMMITTED_HASH) });
        return;
      }

      case 'commit': {
        if (!repo) return;
        await gitData.createCommit(repo, String(m.message || ''));
        this.post({ type: 'toast', ok: true, message: 'Commit criado com sucesso.' });
        this.post({ type: 'commitCleared' });
        await this.refresh();
        return;
      }

      case 'aiCommitMessage': {
        if (!repo) return;
        this.post({ type: 'busy', key: 'aiMsg', on: true });
        try {
          const diff = await gitData.getCommitPatch(repo, gitData.UNCOMMITTED_HASH, 12000);
          if (!diff.trim()) {
            this.post({ type: 'toast', ok: false, message: 'Não há diff de texto para gerar mensagem.' });
            return;
          }
          const exes = await this.p.quickAiExes();
          const res = await quickAI(buildCommitMessagePrompt(diff, m.branch || ''), exes);
          const text = res && (res.mensagem || res.message);
          if (text) {
            this.post({ type: 'aiCommitMessage', message: String(text).trim() });
          } else {
            this.post({ type: 'toast', ok: false, message: 'A IA não retornou uma sugestão agora.' });
          }
        } finally {
          this.post({ type: 'busy', key: 'aiMsg', on: false });
        }
        return;
      }

      case 'aiExplainCommit': {
        if (!repo || !m.hash) return;
        const patch = await gitData.getCommitPatch(repo, m.hash, 14000);
        const mode = m.mode === 'review' ? 'review' : 'explain';
        const title = m.hash === gitData.UNCOMMITTED_HASH ? 'alterações pendentes' : `commit ${String(m.hash).slice(0, 7)}`;
        const instruction =
          mode === 'review'
            ? `Revise o diff de ${title} abaixo procurando bugs, regressões, riscos de segurança e pontos de melhoria:`
            : `Explique de forma clara e objetiva o que mudou em ${title}, qual o impacto nos arquivos e se há pontos de atenção:`;
        const prompt = `${instruction}\n\n\`\`\`diff\n${patch}\n\`\`\``;
        await this.sendToChat(prompt, mode === 'review' ? `Revisar ${title}` : `Explicar ${title}`);
        return;
      }
    }
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const tokensCss = webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', 'tokens.css'));
    const mainCss = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const graphCss = webview.asWebviewUri(vscode.Uri.joinPath(media, 'git-graph.css'));
    const utilsJs = webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', 'utils.js'));
    const graphJs = webview.asWebviewUri(vscode.Uri.joinPath(media, 'git-graph.js'));
    const csp = `default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';`;

    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${tokensCss}">
<link rel="stylesheet" href="${mainCss}">
<link rel="stylesheet" href="${graphCss}">
<title>Git Graph · Apotheosys</title>
</head>
<body class="gg-page">
  <header class="gg-toolbar" role="toolbar" aria-label="Controles do Git Graph">
    <div class="gg-group">
      <select id="gg-repo" class="gg-select" aria-label="Repositório" hidden></select>
      <button id="gg-checkout" type="button" class="btn small gg-checkout" title="Trocar a branch do repositório" disabled>Trocar branch…</button>
      <select id="gg-branch" class="gg-select" aria-label="Filtrar histórico por branch ou tag" title="Filtrar o histórico por branch ou tag"></select>
      <div class="gg-search-wrap">
        <input id="gg-search" class="gg-input" type="search" placeholder="Buscar commit, hash, autor... (/)" aria-label="Buscar commits">
        <button id="gg-clear-search" class="gg-icon-btn" title="Limpar busca" hidden>&times;</button>
      </div>
    </div>
    <div class="gg-group gg-toggles">
      <button id="gg-t-remotes" class="gg-toggle on" aria-pressed="true" title="Incluir branches remotas">Remotas</button>
      <button id="gg-t-stashes" class="gg-toggle on" aria-pressed="true" title="Mostrar stashes no grafo">Stashes</button>
      <button id="gg-t-first" class="gg-toggle" aria-pressed="false" title="Seguir somente o primeiro pai de cada merge">Primeiro pai</button>
    </div>
    <div class="gg-group gg-actions">
      <button id="gg-btn-fetch" class="btn small" title="Buscar atualizações do remoto (git fetch)">Fetch</button>
      <button id="gg-btn-pull" class="btn small" title="Baixar alterações (git pull)">Pull <span id="gg-behind" class="gg-badge" hidden></span></button>
      <button id="gg-btn-push" class="btn small" title="Enviar commits (git push)">Push <span id="gg-ahead" class="gg-badge" hidden></span></button>
      <button id="gg-btn-branch" class="btn small" title="Criar nova branch">+ Branch</button>
      <button id="gg-btn-stash" class="btn small" title="Guardar alterações no stash">Stash</button>
      <button id="gg-btn-refresh" class="btn small" title="Atualizar grafo (R)">Atualizar</button>
    </div>
  </header>

  <div id="gg-compare-bar" class="gg-compare-bar" hidden>
    <span id="gg-compare-label"></span>
    <button id="gg-compare-clear" class="btn small">Sair da comparação</button>
  </div>

  <div id="gg-meta-bar" class="gg-meta-bar">
    <span id="gg-head-info" class="gg-head-info"></span>
    <span id="gg-progress" class="gg-progress" role="status" hidden>Carregando histórico…</span>
    <span id="gg-stats-info" class="gg-stats-info"></span>
  </div>

  <main class="gg-workspace">
    <section class="gg-list-pane" id="gg-list-pane">
      <div id="gg-history" class="gg-history">
        <div class="gg-table-head">
          <div class="gg-col-graph" id="gg-col-graph-head">Grafo</div>
          <div class="gg-col-desc">Commit</div>
          <div class="gg-col-author">Autor</div>
          <div class="gg-col-date">Data</div>
          <div class="gg-col-hash">Hash</div>
        </div>
        <div id="gg-rows" class="gg-rows" role="listbox" tabindex="0" aria-label="Lista de commits"></div>
        <div id="gg-empty" class="gg-empty" hidden></div>
      </div>
      <div id="gg-load-more-wrap" class="gg-load-more" hidden>
        <button id="gg-load-more" class="btn small">Carregar mais commits</button>
      </div>
    </section>

    <div id="gg-resizer" class="gg-resizer" hidden role="separator" aria-orientation="horizontal" tabindex="0"></div>

    <aside id="gg-detail-pane" class="gg-detail-pane" hidden>
      <div class="gg-detail-head">
        <div id="gg-detail-title" class="gg-detail-title"></div>
        <div class="gg-detail-head-actions">
          <button id="gg-view-tree" class="gg-toggle on" title="Visualizar arquivos em árvore">Árvore</button>
          <button id="gg-detail-close" class="gg-icon-btn" title="Fechar detalhes (Esc)">&times;</button>
        </div>
      </div>
      <div id="gg-detail-body" class="gg-detail-body"></div>
    </aside>
  </main>

  <div id="gg-ctx-menu" class="gg-ctx-menu" role="menu" hidden></div>
  <div id="gg-toast" class="gg-toast" role="status" aria-live="polite" hidden></div>

  <script nonce="${nonce}" src="${utilsJs}"></script>
  <script nonce="${nonce}" src="${graphJs}"></script>
</body>
</html>`;
  }

  dispose() {
    this.clearWatchers();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.panel) {
      try {
        this.panel.dispose();
      } catch {}
      this.panel = null;
    }
  }
}

module.exports = {
  GIT_CONTENT_SCHEME,
  PANEL_VIEW_TYPE,
  GitContentProvider,
  GitGraphPanel,
};
