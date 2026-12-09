'use strict';
const vscode = require('vscode');
const crypto = require('crypto');
const profiles = require('./browser-profiles');

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

const VIEW_ID = 'apotheosys.browser';
const RECENT_KEY = 'apotheosys.browser.recent';
const OPEN_CMD = 'workbench.action.browser.open';
const LIST_CMD = 'workbench.action.browser.quickOpen';
const MAX_RECENT = 10;

function normalizeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^[a-z][\w+.-]*:\/\//i.test(s) || /^about:/i.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(s)) return 'http://' + s;
  if (!/\s/.test(s) && /^[^/]+\.[a-z]{2,}(:\d+)?(\/|$)/i.test(s)) return 'https://' + s;
  return 'https://duckduckgo.com/?q=' + encodeURIComponent(s);
}

function canOpenUrl(url, integrated) {
  const s = String(url || '').trim();
  if (!s) return !!integrated;
  if (/[\u0000-\u001f\u007f]/.test(s)) return false;
  if (/^https?:\/\//i.test(s)) return true;
  if (!integrated) return false;
  return /^about:blank$/i.test(s) || /^file:\/\//i.test(s);
}

class BrowserSideView {
  constructor(context) {
    this.context = context;
    this.view = null;
    this.autoOpened = false;
    this.integrated = null;
    this.stateRequest = 0;
  }

  async hasIntegrated() {
    if (this.integrated === null) {
      this.integrated = vscode.commands.getCommands(true).then((cmds) => cmds.includes(OPEN_CMD)).catch((error) => {
        this.integrated = null;
        throw error;
      });
    }
    return this.integrated;
  }

  recent() {
    const list = this.context.globalState.get(RECENT_KEY, []);
    return Array.isArray(list) ? list.filter((u) => typeof u === 'string') : [];
  }

  async remember(url) {
    if (!url || /^about:/i.test(url)) return;
    const list = [url, ...this.recent().filter((u) => u !== url)].slice(0, MAX_RECENT);
    await this.context.globalState.update(RECENT_KEY, list);
  }

  async open(raw) {
    const url = normalizeUrl(raw);
    const integrated = await this.hasIntegrated();
    if (url && !canOpenUrl(url, integrated)) {
      vscode.window.showWarningMessage('Esse endereço não pode ser aberto por aqui. Use um link http ou https.');
      return;
    }
    if (integrated) {
      await vscode.commands.executeCommand(OPEN_CMD, url ? { url } : undefined);
      this.autoOpened = true;
    } else if (url) {
      const opened = await vscode.env.openExternal(vscode.Uri.parse(url));
      if (!opened) throw new Error('O sistema não abriu o endereço');
    } else {
      vscode.window.showInformationMessage('O navegador integrado só existe na Apotheosys IDE. Digite um endereço para abrir.');
      return;
    }
    await this.remember(url);
    await this.post();
    return true;
  }

  async post() {
    const view = this.view;
    if (!view || view.visible === false) return;
    const id = ++this.stateRequest;
    const integrated = await this.hasIntegrated();
    if (id !== this.stateRequest || view !== this.view || view.visible === false) return;
    view.webview.postMessage({
      type: 'state',
      recent: this.recent(),
      integrated,
      profiles: safe(() => profiles.listProfiles(), []),
      extensions: safe(() => profiles.listExtensions(), []),
    });
  }

  async reopenBrowser() {
    if (!(await this.hasIntegrated())) return;
    await vscode.commands.executeCommand(OPEN_CMD).then(undefined, () => {});
  }

  async switchProfile(name) {
    profiles.setProfile(name || '');
    const selected = profiles.activeProfile();
    await this.post();
    const pick = await vscode.window.showInformationMessage(
      `Perfil do navegador: ${name || profiles.DEFAULT_PROFILE}. Abra uma nova aba para entrar nele; as abas já abertas seguem no perfil anterior.`,
      'Abrir nova aba'
    );
    if (pick === 'Abrir nova aba' && profiles.activeProfile() === selected) await this.reopenBrowser();
    return this.post();
  }

  async newProfile() {
    const name = await vscode.window.showInputBox({ prompt: 'Nome do novo perfil do navegador', placeHolder: 'Ex.: Trabalho' });
    if (!name) return;
    profiles.createProfile(name);
    await this.switchProfile(profiles.safeName(name));
  }

  async removeProfile(name) {
    if (!name) return;
    const ok = await vscode.window.showWarningMessage(`Apagar o perfil "${name}" e todos os logins dele?`, { modal: true }, 'Apagar');
    if (ok !== 'Apagar') return;
    profiles.clearProfile(name);
    return this.post();
  }

  async addExtensionFolder() {
    const picked = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, title: 'Pasta da extensão (descompactada, com manifest.json)', openLabel: 'Usar esta pasta' });
    if (!picked || !picked.length) return;
    profiles.addExtensionDir(picked[0].fsPath);
    await this.afterExtensionChange();
  }

  async importFromChrome() {
    const found = await vscode.window.withProgress({ location: { viewId: VIEW_ID }, title: 'Procurando extensões no Chrome…' }, async () => profiles.findChromeExtensions());
    if (!found.length) {
      vscode.window.showInformationMessage('Não achei extensões instaladas no Chrome, Edge ou Brave.');
      return;
    }
    const picks = await vscode.window.showQuickPick(
      found.map((e) => ({ label: e.name, description: e.version, detail: e.id, picked: true, path: e.path })),
      { canPickMany: true, title: 'Extensões para importar para o navegador da Apotheosys' }
    );
    if (!picks || !picks.length) return;
    profiles.importChromeExtensions(picks.map((p) => p.path));
    await this.afterExtensionChange();
  }

  async removeExtension(dir) {
    if (!dir) return;
    profiles.removeExtensionDir(dir);
    await this.afterExtensionChange();
  }

  async afterExtensionChange() {
    await this.post();
    const pick = await vscode.window.showInformationMessage('Extensões atualizadas. Elas entram quando o navegador recarrega a sessão.', 'Recarregar janela');
    if (pick === 'Recarregar janela') await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  async autoOpen() {
    if (this.autoOpened || !(await this.hasIntegrated())) return;
    this.autoOpened = true;
    await vscode.commands.executeCommand(OPEN_CMD).then(undefined, () => {});
  }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage(async (m) => {
      try {
        if (!m || typeof m !== 'object') return;
        if (m.type === 'ready') return this.post();
        if (m.type === 'open') {
          const opened = await this.open(m.url);
          if (opened && m.input && this.view === view) view.webview.postMessage({ type: 'opened', input: m.input });
          return;
        }
        if (m.type === 'tabs') {
          if (await this.hasIntegrated()) await vscode.commands.executeCommand(LIST_CMD);
          return;
        }
        if (m.type === 'forget') {
          await this.context.globalState.update(RECENT_KEY, this.recent().filter((u) => u !== m.url));
          return this.post();
        }
        if (m.type === 'profile') return this.switchProfile(m.name);
        if (m.type === 'newProfile') return this.newProfile();
        if (m.type === 'removeProfile') return this.removeProfile(m.name);
        if (m.type === 'addExtension') return this.addExtensionFolder();
        if (m.type === 'importChrome') return this.importFromChrome();
        if (m.type === 'removeExtension') return this.removeExtension(m.path);
      } catch (e) {
        vscode.window.showErrorMessage(`Navegador: ${e.message}. Confira o endereço e tente novamente.`);
      }
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.autoOpen().catch(() => {});
        this.post().catch(() => {});
      }
    });
    view.onDidDispose(() => {
      if (this.view === view) this.view = null;
    });
    this.autoOpen().catch(() => {});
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
</head>
<body class="hub-page">
<div id="browser"></div>
<script nonce="${nonce}" src="${uri('shared', 'utils.js')}"></script>
<script nonce="${nonce}" src="${uri('browser.js')}"></script>
</body>
</html>`;
  }
}

function registerBrowserView(context) {
  const view = new BrowserSideView(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('apotheosys.browser.open', (url) => view.open(typeof url === 'string' ? url : ''))
  );
  return view;
}

module.exports = { registerBrowserView, normalizeUrl, canOpenUrl, BrowserSideView };
