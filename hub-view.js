'use strict';
const vscode = require('vscode');
const crypto = require('crypto');

class HubView {
  constructor(provider) {
    this.p = provider;
    this.view = null;
    this.timer = null;
    this.rendered = 0;
    this.openSections = new Set();
  }

  resolveWebviewView(view) {
    this.view = view;
    this.lastState = null;
    // a página nova manda "sideSections" ao carregar
    this.openSections = new Set();
    const media = vscode.Uri.joinPath(this.p.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.p.output.appendLine('[central] ' + e.message)));
    view.onDidChangeVisibility(() => {
      if (!view.visible) return;
      this.refresh(true);
      this.schedule();
    });
    view.onDidDispose(() => {
      clearTimeout(this.timer);
      this.timer = null;
      this.view = null;
    });
    this.p.updateBadge();
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = null;
    this.view = null;
  }

  schedule() {
    if (typeof this.p.scheduleSideViews === 'function') this.p.scheduleSideViews();
    if (!this.view?.visible || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, 250);
  }

  async refresh(cachedOverview = false) {
    const view = this.view;
    if (!view?.visible) return;
    let delivery;
    try {
      const state = this.p.hubState({ cachedOverview });
      const serialized = JSON.stringify(state);
      if (this.lastState?.serialized === serialized) return;
      delivery = this.lastState = { serialized };
      if (await view.webview.postMessage({ type: 'state', state })) return;
    } catch (error) {
      this.p.output.appendLine('[central] ' + error.message);
    }
    if (this.lastState === delivery) this.lastState = null;
  }

  // seções abertas na própria Central (Agentes, IAs, Configuração...): só elas recebem estado
  isSectionOpen(kind) {
    return !!(this.view && this.view.visible && this.openSections.has(kind));
  }

  postSection(kind, state) {
    if (this.view) this.view.webview.postMessage({ type: 'state', kind, state });
  }

  sideView(kind) {
    const sv = this.p.sideViews;
    return sv && Array.isArray(sv.views) ? sv.views.find((v) => v.def.kind === kind) : null;
  }

  async onMessage(m) {
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    const p = this.p;
    if (m.type === 'sideSections') {
      const before = this.openSections;
      this.openSections = new Set((Array.isArray(m.open) ? m.open : []).map(String));
      const opened = [...this.openSections].filter((k) => !before.has(k));
      for (const k of opened) {
        const v = this.sideView(k);
        if (!v) continue;
        await v.pushNow();
        if (k === 'ais' || k === 'config') {
          await p.ensureProviders();
          p.refreshUsage();
          await v.pushNow();
        }
      }
      return;
    }
    if (typeof m.kind === 'string') {
      const v = this.sideView(m.kind);
      return v ? v.onMessage(m) : undefined;
    }
    const focusChat = () => vscode.commands.executeCommand('apotheosys.chat.focus');
    switch (m.type) {
      case 'stateRendered':
        this.rendered++;
        return;

      case 'ready':
        // A webview pode recriar a página sem resolver a view novamente.
        this.lastState = null;
        this.openSections.clear();
        await this.refresh(true);
        this.schedule();
        await p.ensureProviders();
        p.refreshUsage();
        return this.schedule();
      case 'openChat':
        return (p.activeDock || p).focusChatSurface();
      case 'openEditor':
        if (p.activeDock && p.activeDock !== p) return p.undockToEditor(p.activeDock);
        return p.openInEditor();
      case 'hubPointerDrag':
        if (typeof p.handlePointerDrag === 'function') return p.handlePointerDrag(m, 'apotheosys.hub');
        return;
      case 'newChat':
        if (typeof p.newChatFromHub === 'function') return p.newChatFromHub();
        await focusChat();
        return p.newChat();
      case 'history':
        return p.pickHistory();
      case 'openSession':
        if (typeof p.openSessionFromHub === 'function') return p.openSessionFromHub(m.id);
        await focusChat();
        if (p.restoreSession(m.id) && !p.engine) await p.ensureStarted();
        return;
      case 'rules':
        return p.openRules();
      case 'settings':
        if (typeof p.openOverlay === 'function') return p.openOverlay('settings', m.tab);
        await focusChat();
        p.postSettings();
        p.postKb();
        return p.post({ type: 'showSettings', tab: m.tab });
      case 'usage':
        if (typeof p.openOverlay === 'function') return p.openOverlay('usage', m.tab);
        await focusChat();
        return p.post({ type: 'showUsage', tab: m.tab });
      case 'accounts':
        if (typeof p.openOverlay === 'function') return p.openOverlay('accounts', m.tab);
        await focusChat();
        p.post({ type: 'showAccounts', tab: m.tab });
        return p.refreshProviders();
      case 'connectOther':
        return p.connectOtherAi();
      case 'refreshUsageNow':
        return p.refreshUsageNow();
      case 'manageAccounts':
        return p.manageAccounts(m.id);
      case 'reorderAccounts':
      case 'useAccount':
      case 'retryAccountUsage':
      case 'addAccount':
      case 'removeAccount':
        return p.accountAction(m);
      case 'login':
        return p.login(m.id);
      case 'toggleProvider':
        return p.setProviderEnabled(m.id, m.on === 'true');
      case 'install':
        return p.install(m.id);
    }
  }

  html(webview, media) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const tokensUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', 'tokens.css'));
    const utilsUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', 'utils.js'));
    const css1 = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const css2 = webview.asWebviewUri(vscode.Uri.joinPath(media, 'hub.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'hub.js'));
    const sideUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'side.js'));
    const mdUri = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat', 'markdown.js'));
    const logo = webview.asWebviewUri(vscode.Uri.joinPath(media, 'logo.svg'));
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${tokensUri}">
<link href="${css1}" rel="stylesheet">
<link href="${css2}" rel="stylesheet">
</head>
<body class="hub-page" data-logo="${logo}">
<div id="hub"></div>
<div id="side-all"></div>
<script nonce="${nonce}" src="${utilsUri}"></script>
<script nonce="${nonce}" src="${mdUri}"></script>
<script nonce="${nonce}" src="${js}"></script>
<script nonce="${nonce}" src="${sideUri}"></script>
</body>
</html>`;
  }
}

module.exports = { HubView };
