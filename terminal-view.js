'use strict';
const vscode = require('vscode');
const crypto = require('crypto');
const os = require('os');
const { detectShells } = require('./terminal-shells');

const VIEW_ID = 'apotheosys.terminal';
const SNIPPETS_KEY = 'apotheosys.terminal.snippets';
const CWD_KEY = 'apotheosys.terminal.recentCwd';
const MAX_CWD = 8;

function workspaceFolders() {
  return (vscode.workspace.workspaceFolders || []).map((f) => ({ name: f.name, path: f.uri.fsPath }));
}

class TerminalSideView {
  constructor(context) {
    this.context = context;
    this.view = null;
    this.disposables = [];
    this.terminalIds = new WeakMap();
    this.terminalSequence = 0;
    this.shells = null;
  }

  snippets() {
    const list = this.context.globalState.get(SNIPPETS_KEY, []);
    return Array.isArray(list) ? list.filter((s) => s && typeof s.command === 'string') : [];
  }

  recentCwds() {
    const list = this.context.globalState.get(CWD_KEY, []);
    return Array.isArray(list) ? list.filter((p) => typeof p === 'string') : [];
  }

  async rememberCwd(dir) {
    if (!dir) return;
    const list = [dir, ...this.recentCwds().filter((p) => p !== dir)].slice(0, MAX_CWD);
    await this.context.globalState.update(CWD_KEY, list);
  }

  terminals() {
    const active = vscode.window.activeTerminal;
    return vscode.window.terminals.map((t, i) => {
      if (!this.terminalIds.has(t)) this.terminalIds.set(t, String(++this.terminalSequence));
      return { index: i, terminalId: this.terminalIds.get(t), name: t.name, active: t === active };
    });
  }

  termByIndex(index, id) {
    return (id ? vscode.window.terminals.find((terminal) => this.terminalIds.get(terminal) === id) : vscode.window.terminals[Number(index)]) || null;
  }

  post() {
    if (!this.view || this.view.visible === false) return;
    try {
      this.shells ||= detectShells();
    } catch {}
    this.view.webview.postMessage({
      type: 'state',
      shells: (this.shells || []).map((s) => ({ id: s.id, name: s.name, icon: s.icon })),
      terminals: this.terminals(),
      snippets: this.snippets(),
      folders: workspaceFolders(),
      recentCwds: this.recentCwds(),
    });
  }

  async launchShell(id, cwd) {
    this.shells = detectShells();
    const shell = this.shells.find((s) => s.id === id);
    if (!shell) return;
    const term = vscode.window.createTerminal({ name: shell.name, shellPath: shell.shellPath, shellArgs: shell.shellArgs, cwd: cwd || undefined, iconPath: new vscode.ThemeIcon(shell.icon || 'terminal') });
    term.show();
    if (cwd) await this.rememberCwd(cwd);
    this.post();
  }

  async newTerminal(cwd) {
    const term = vscode.window.createTerminal({ name: 'Terminal', cwd: cwd || undefined });
    term.show();
    if (cwd) await this.rememberCwd(cwd);
    this.post();
  }

  focusTerminal(index, id) {
    const term = this.termByIndex(index, id);
    if (term) term.show();
  }

  killTerminal(index, id) {
    const term = this.termByIndex(index, id);
    if (term) term.dispose();
    setTimeout(() => this.post(), 120);
  }

  async renameTerminal(index, id) {
    const term = this.termByIndex(index, id);
    if (!term) return;
    const name = await vscode.window.showInputBox({ prompt: 'Novo nome do terminal', value: term.name });
    if (!name || !vscode.window.terminals.includes(term)) return;
    term.show();
    await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name });
    setTimeout(() => this.post(), 120);
  }

  async splitTerminal(index, id) {
    const term = this.termByIndex(index, id);
    if (id && !term) return;
    if (term) term.show();
    await vscode.commands.executeCommand('workbench.action.terminal.split');
    setTimeout(() => this.post(), 120);
  }

  async moveToEditor(index, id) {
    const term = this.termByIndex(index, id);
    if (id && !term) return;
    if (term) term.show();
    await vscode.commands.executeCommand('workbench.action.terminal.moveToEditor');
    setTimeout(() => this.post(), 120);
  }

  clearTerminal(index, id) {
    const term = this.termByIndex(index, id);
    if (!term) return;
    term.show();
    vscode.commands.executeCommand('workbench.action.terminal.clear');
  }

  runSnippet(index, newTerm) {
    const snip = this.snippets()[Number(index)];
    if (!snip) return;
    let term = newTerm ? null : vscode.window.activeTerminal;
    if (!term) {
      const active = vscode.window.activeTerminal;
      const uri = vscode.window.activeTextEditor?.document.uri;
      const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
      const cwd = active?.shellIntegration?.cwd || active?.creationOptions?.cwd || folder?.uri;
      term = vscode.window.createTerminal({ name: snip.label || 'Comando', ...(cwd ? { cwd } : {}) });
    }
    term.show();
    term.sendText(snip.command, true);
  }

  async addSnippet() {
    const command = await vscode.window.showInputBox({ prompt: 'Comando para salvar', placeHolder: 'Ex.: npm run dev' });
    if (!command) return;
    const label = await vscode.window.showInputBox({ prompt: 'Nome do atalho (opcional)', value: command.slice(0, 30) });
    const list = [...this.snippets(), { label: label || command.slice(0, 30), command }];
    await this.context.globalState.update(SNIPPETS_KEY, list);
    this.post();
  }

  async removeSnippet(index) {
    const list = this.snippets();
    list.splice(Number(index), 1);
    await this.context.globalState.update(SNIPPETS_KEY, list);
    this.post();
  }

  async openInFolder(dir) {
    if (dir === '__pick__') {
      const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, title: 'Abrir terminal nesta pasta', openLabel: 'Abrir terminal' });
      if (!picked || !picked.length) return;
      return this.newTerminal(picked[0].fsPath);
    }
    return this.newTerminal(dir);
  }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage(async (m) => {
      try {
        if (!m || typeof m !== 'object') return;
        switch (m.type) {
          case 'ready': return this.post();
          case 'launch': return this.launchShell(m.id, m.cwd);
          case 'new': return this.newTerminal(m.cwd);
          case 'focus': return this.focusTerminal(m.index, m.terminalId);
          case 'kill': return this.killTerminal(m.index, m.terminalId);
          case 'rename': return this.renameTerminal(m.index, m.terminalId);
          case 'split': return this.splitTerminal(m.index, m.terminalId);
          case 'editor': return this.moveToEditor(m.index, m.terminalId);
          case 'clear': return this.clearTerminal(m.index, m.terminalId);
          case 'runSnippet': return this.runSnippet(m.index, m.newTerm);
          case 'addSnippet': return this.addSnippet();
          case 'removeSnippet': return this.removeSnippet(m.index);
          case 'folder': return this.openInFolder(m.path);
        }
      } catch (e) {
        vscode.window.showErrorMessage(`Terminal: ${e.message}`);
      }
    });
    const refresh = () => this.post();
    this.disposables.push(
      view.onDidChangeVisibility(() => {
        if (view.visible) {
          this.shells = null;
          this.post();
        }
      }),
      vscode.window.onDidOpenTerminal(refresh),
      vscode.window.onDidCloseTerminal(refresh),
      vscode.window.onDidChangeActiveTerminal(refresh)
    );
    view.onDidDispose(() => {
      this.disposables.forEach((d) => d.dispose());
      this.disposables = [];
      if (this.view === view) this.view = null;
    });
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const uri = (...p) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p));
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('shared', 'tokens.css')}">
<link href="${uri('main.css')}" rel="stylesheet">
<link href="${uri('hub.css')}" rel="stylesheet">
<link href="${uri('browser.css')}" rel="stylesheet">
<link href="${uri('terminal.css')}" rel="stylesheet">
</head>
<body class="hub-page">
<div id="terminal"></div>
<script nonce="${nonce}" src="${uri('shared', 'utils.js')}"></script>
<script nonce="${nonce}" src="${uri('terminal.js')}"></script>
</body>
</html>`;
  }
}

function registerTerminalView(context) {
  const view = new TerminalSideView(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('apotheosys.terminal.focus', () => vscode.commands.executeCommand(VIEW_ID + '.focus'))
  );
  return view;
}

module.exports = { registerTerminalView, TerminalSideView, workspaceFolders };
