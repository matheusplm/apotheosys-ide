'use strict';
const vscode = require('vscode');
const crypto = require('crypto');
const { isAllowedCommand, toViewModel, openPanelTab, PANEL_VIEW_TYPE } = require('./ui-registry');

const SIDE_VIEWS = [
  { id: 'apotheosys.agents', kind: 'agents', name: 'Agentes' },
  { id: 'apotheosys.ais', kind: 'ais', name: 'IAs' },
  { id: 'apotheosys.config', kind: 'config', name: 'Configuração' },
  { id: 'apotheosys.skills', kind: 'skills', name: 'Skills e MCP' },
  { id: 'apotheosys.vault', kind: 'vault', name: 'Cofre' },
  { id: 'apotheosys.panels', kind: 'panels', name: 'Painéis' },
];

function sideHtml(webview, media, kind, extra) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const uri = (...p) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p));
  const only = extra && extra.only ? ` data-only="${String(extra.only).replace(/[^\w.-]/g, '')}"` : '';
  const inTab = extra && extra.inTab ? ' data-intab="1"' : '';
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; font-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri('shared', 'tokens.css')}">
<link href="${uri('main.css')}" rel="stylesheet">
<link href="${uri('hub.css')}" rel="stylesheet">
</head>
<body class="hub-page" data-kind="${kind}"${only}${inTab}>
<div id="side"></div>
<script nonce="${nonce}" src="${uri('shared', 'utils.js')}"></script>
<script nonce="${nonce}" src="${uri('chat', 'markdown.js')}"></script>
<script nonce="${nonce}" src="${uri('side.js')}"></script>
</body>
</html>`;
}

async function runPanelCommand(registry, panelId, index) {
  const panel = registry.get(String(panelId));
  const cmd = panel && panel.commands ? panel.commands[Number(index)] : null;
  if (!cmd) return;
  if (!isAllowedCommand(cmd.command)) {
    vscode.window.showWarningMessage(`O comando "${cmd.command}" não é permitido em painéis.`);
    return;
  }
  await vscode.commands.executeCommand(cmd.command, ...(cmd.args || []));
}

async function confirmRemovePanel(registry, id) {
  const panel = registry.get(String(id));
  if (!panel) return false;
  const pick = await vscode.window.showWarningMessage(`Remover o painel "${panel.title}"?`, { modal: true }, 'Remover');
  if (pick !== 'Remover') return false;
  return registry.removePanel(panel.id);
}

class SideView {
  constructor(provider, def) {
    this.p = provider;
    this.def = def;
    this.view = null;
    this.tabPanel = null;
    this.timer = null;
  }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.p.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = sideHtml(view.webview, media, this.def.kind);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.p.output.appendLine(`[${this.def.kind}] ${e.message}`)));
    view.onDidChangeVisibility(() => view.visible && this.refresh());
    view.onDidDispose(() => {
      clearTimeout(this.timer);
      this.timer = null;
      this.view = null;
    });
  }

  async openAsTab(popOut) {
    if (this.tabPanel) {
      this.tabPanel.reveal(vscode.ViewColumn.Active, false);
    } else {
      const media = vscode.Uri.joinPath(this.p.context.extensionUri, 'media');
      const panel = vscode.window.createWebviewPanel(`apotheosys.sideTab.${this.def.kind}`, `${this.def.name} · Apotheosys`, vscode.ViewColumn.Active, {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [media],
      });
      panel.iconPath = vscode.Uri.joinPath(media, 'logo.png');
      panel.webview.html = sideHtml(panel.webview, media, this.def.kind, { inTab: true });
      panel.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.p.output.appendLine(`[${this.def.kind}] ${e.message}`)));
      panel.onDidChangeViewState(({ webviewPanel }) => {
        if (webviewPanel.visible) this.schedule();
      });
      panel.onDidDispose(() => {
        if (this.tabPanel === panel) this.tabPanel = null;
      });
      this.tabPanel = panel;
    }
    if (popOut) {
      await new Promise((r) => setTimeout(r, 120));
      await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
    }
  }

  dispose() {
    clearTimeout(this.timer);
    this.timer = null;
    this.view = null;
    if (this.tabPanel) {
      try {
        this.tabPanel.dispose();
      } catch {}
      this.tabPanel = null;
    }
  }

  embedded() {
    const hub = this.p.hub;
    return !!(hub && typeof hub.isSectionOpen === 'function' && hub.isSectionOpen(this.def.kind));
  }

  schedule() {
    if ((!this.view?.visible && !this.tabPanel?.visible && !this.embedded()) || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh().catch((e) => this.p.output.appendLine(`[${this.def.kind}] ${e.message}`));
    }, 250);
  }

  async refresh() {
    const targets = [this.view, this.tabPanel].filter((view) => view?.visible);
    const embedded = this.embedded();
    if (!targets.length && !embedded) return;
    const request = this.stateRequest = (this.stateRequest || 0) + 1;
    const state = await this.state();
    if (request !== this.stateRequest) return;
    for (const view of targets) {
      if (view.visible && (view === this.view || view === this.tabPanel)) view.webview.postMessage({ type: 'state', state });
    }
    if (embedded && this.embedded()) this.p.hub.postSection(this.def.kind, state);
  }

  async state() {
    const p = this.p;
    switch (this.def.kind) {
      case 'vault':
        return this.vaultState();
      case 'panels':
        return { panels: p.uiRegistry ? p.uiRegistry.list().map(toViewModel) : [] };
      default:
        return p.sideState(this.def.kind);
    }
  }

  async vaultState() {
    const vault = this.p.vault;
    if (!vault || typeof vault.list !== 'function') return { unavailable: 'O cofre ainda não está disponível nesta versão.' };
    try {
      const items = (await vault.list()) || [];
      return {
        items: items.map((x) => ({
          name: String(x.name),
          description: x.description ? String(x.description) : '',
          when: x.updatedAt ? 'atualizado em ' + new Date(x.updatedAt).toLocaleString('pt-BR') : '',
        })),
      };
    } catch (e) {
      return { unavailable: `Não consegui abrir o cofre: ${e.message}` };
    }
  }

  async onMessage(m) {
    if (!m || typeof m !== 'object' || typeof m.type !== 'string') return;
    const p = this.p;
    if (m.type === 'ready') {
      await this.pushNow();
      if (this.def.kind === 'ais' || this.def.kind === 'config') {
        await p.ensureProviders();
        p.refreshUsage();
        await this.pushNow();
      }
      return;
    }
    if (m.type === 'openSideTab') return this.openAsTab(false);
    if (m.type === 'popOutSideTab') return this.openAsTab(true);
    if (this.def.kind === 'vault') return this.onVault(m);
    if (this.def.kind === 'panels') return this.onPanels(m);
    return p.sideAction(m);
  }

  async pushNow() {
    await this.refresh();
  }

  async onVault(m) {
    const vault = this.p.vault;
    if (!vault) return;
    if (m.type === 'vaultAdd') {
      const name = await vscode.window.showInputBox({
        title: 'Novo segredo',
        prompt: 'Nome do segredo (por exemplo OPENAI_API_KEY)',
        validateInput: (v) => (/^[\w.-]{1,64}$/.test(String(v || '').trim()) ? null : 'Use letras, números, ponto, hífen ou sublinhado.'),
      });
      if (!name) return;
      const description = await vscode.window.showInputBox({ title: 'Para que serve?', prompt: 'Descrição curta (opcional)' });
      if (description === undefined) return;
      await vault.requestFromUser(name.trim(), description.trim());
      return this.pushNow();
    }
    if (m.type === 'vaultRemove') {
      const name = String(m.name || '');
      const pick = await vscode.window.showWarningMessage(`Remover o segredo "${name}" do cofre?`, { modal: true }, 'Remover');
      if (pick !== 'Remover') return;
      await vault.delete(name);
      return this.pushNow();
    }
  }

  async onPanels(m) {
    const p = this.p;
    const reg = p.uiRegistry;
    if (!reg) return;
    if (m.type === 'runCommand') return runPanelCommand(reg, m.panel, m.index);
    if (m.type === 'openTab') return openPanelTab(p.context, reg, String(m.id || ''));
    if (m.type === 'removePanel') {
      await confirmRemovePanel(reg, m.id);
      return this.pushNow();
    }
  }
}

function openPanelWebview(context, registry, id) {
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const panel = vscode.window.createWebviewPanel(PANEL_VIEW_TYPE, 'Painel', vscode.ViewColumn.Active, {
    enableScripts: true,
    retainContextWhenHidden: true,
    localResourceRoots: [media],
  });
  panel.iconPath = vscode.Uri.joinPath(media, 'logo.png');
  panel.webview.html = sideHtml(panel.webview, media, 'panels', { only: id });
  const push = () => {
    const p = registry.get(id);
    if (!p) {
      panel.dispose();
      return;
    }
    panel.title = p.title;
    panel.webview.postMessage({ type: 'state', state: { only: true, panels: [toViewModel(p)] } });
  };
  const sub = registry.onDidChange(push);
  panel.webview.onDidReceiveMessage(async (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'ready') push();
    else if (m.type === 'runCommand') await runPanelCommand(registry, m.panel, m.index).catch(() => {});
    else if (m.type === 'removePanel') await confirmRemovePanel(registry, m.id);
  });
  panel.onDidDispose(() => sub.dispose());
  return panel;
}

function registerSideViews(provider, context) {
  // as seções vivem dentro da Central (hub-view.js), abrindo no tamanho do conteúdo; aqui ficam
  // o estado, as ações e a versão em aba/janela de cada uma
  const views = SIDE_VIEWS.map((def) => new SideView(provider, def));
  if (provider.uiRegistry) context.subscriptions.push(provider.uiRegistry.onDidChange(() => views.forEach((v) => v.schedule())));
  return {
    views,
    openTab: (kind, popOut) => {
      const found = views.find((v) => v.def.kind === kind || v.def.id === kind);
      return found ? found.openAsTab(!!popOut) : null;
    },
    schedule: () => views.forEach((v) => v.schedule()),
    dispose: () => views.forEach((v) => v.dispose()),
  };
}

module.exports = { SideView, SIDE_VIEWS, registerSideViews, openPanelWebview, sideHtml };
