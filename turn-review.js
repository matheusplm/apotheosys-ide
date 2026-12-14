'use strict';

const { randomBytes } = require('node:crypto');
const path = require('node:path');
const vscode = require('vscode');

const FORMATS = new Map(Object.entries({
  '.png': ['image', 'image/png'],
  '.jpg': ['image', 'image/jpeg'],
  '.jpeg': ['image', 'image/jpeg'],
  '.webp': ['image', 'image/webp'],
  '.gif': ['image', 'image/gif'],
  '.svg': ['image', 'image/svg+xml'],
  '.avif': ['image', 'image/avif'],
  '.bmp': ['image', 'image/bmp'],
  '.ico': ['image', 'image/x-icon'],
  '.wav': ['audio', 'audio/wav'],
  '.mp3': ['audio', 'audio/mpeg'],
  '.ogg': ['audio', 'audio/ogg'],
  '.opus': ['audio', 'audio/ogg'],
  '.flac': ['audio', 'audio/flac'],
  '.m4a': ['audio', 'audio/mp4'],
  '.mp4': ['video', 'video/mp4'],
  '.webm': ['video', 'video/webm'],
  '.ogv': ['video', 'video/ogg'],
}));
const decoder = new TextDecoder('utf-8', { fatal: true });
const TEXT_PREVIEW_CHARS = 18000;

function formatFor(file) {
  return FORMATS.get(path.extname(file).toLowerCase());
}

function textOf(buf) {
  if (!buf || buf.includes(0)) return null;
  try { return decoder.decode(buf); }
  catch { return null; }
}

function canDiff(file, revision) {
  const ext = path.extname(file).toLowerCase();
  if (formatFor(file) && ext !== '.svg') return false;
  return [revision.before, revision.after].every(side => side.state === 'absent' ||
    (side.state === 'available' && textOf(side.buf) !== null));
}

function preview(file, { buf, ...side }) {
  if (!buf) return side;
  const format = formatFor(file);
  if (format) return { ...side, kind: format[0], src: `data:${format[1]};base64,${buf.toString('base64')}` };
  const text = textOf(buf);
  if (text === null) return { ...side, kind: 'binary' };
  return { ...side, kind: 'text', text: text.slice(0, TEXT_PREVIEW_CHARS), clipped: text.length > TEXT_PREVIEW_CHARS };
}

class TurnReviewPanel {
  constructor(context, checkpoints) {
    this.media = vscode.Uri.joinPath(context.extensionUri, 'media');
    this.checkpoints = checkpoints;
    this.sequence = 0;
  }

  show(cwd, id, selected, openDiff) {
    const review = this.checkpoints.review(id, cwd);
    if (!review.ok) {
      vscode.window.showWarningMessage(review.error);
      return;
    }
    const files = review.files.map(file => ({
      ...file,
      kind: formatFor(file.path)?.[0] || 'file',
      extension: path.extname(file.path).slice(1).toUpperCase(),
    }));
    this.selection = { cwd, id, selected, openDiff, files, finalizedAt: review.finalizedAt, revision: ++this.sequence };
    if (!this.panel) {
      const panel = vscode.window.createWebviewPanel('apotheosys.turnReview', 'Alterações do turno', vscode.ViewColumn.Active, {
        enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.media],
      });
      this.panel = panel;
      this.ready = false;
      panel.iconPath = vscode.Uri.joinPath(this.media, 'logo.png');
      panel.webview.onDidReceiveMessage(message => this.receive(message).catch(error => vscode.window.showWarningMessage(error.message)));
      panel.onDidDispose(() => { this.panel = null; this.ready = false; });
      panel.webview.html = this.html(panel.webview);
    } else {
      this.panel.reveal(vscode.ViewColumn.Active);
    }
    this.sendFiles();
  }

  sendFiles() {
    if (!this.ready || !this.panel || !this.selection) return;
    const { files, revision, selected, finalizedAt } = this.selection;
    this.panel.webview.postMessage({ type: 'files', files, revision, selected, finalizedAt });
  }

  async receive(message) {
    if (message?.type === 'ready') {
      this.ready = true;
      this.sendFiles();
      return;
    }
    const s = this.selection;
    if (!s || !this.panel || message?.revision !== s.revision || !s.files.some(file => file.path === message.path)) return;
    const file = message.path;
    const revision = this.checkpoints.review(s.id, s.cwd, file);
    if (message.type === 'select') {
      this.panel.webview.postMessage({
        type: 'detail', path: file, revision: s.revision, request: message.request, error: revision.error,
        ...(revision.ok ? { before: preview(file, revision.before), after: preview(file, revision.after),
          canDiff: canDiff(file, revision), canOpen: !!revision.current } : {}),
      });
    } else if (revision.ok && message.type === 'diff' && canDiff(file, revision)) {
      await s.openDiff(s.id, file, true);
    } else if (revision.ok && message.type === 'open' && revision.current) {
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(revision.current));
    }
  }

  html(webview) {
    const asset = (...parts) => webview.asWebviewUri(vscode.Uri.joinPath(this.media, ...parts));
    const nonce = randomBytes(16).toString('base64');
    return `<!doctype html>
<html lang="pt-BR"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('shared', 'tokens.css')}">
<link rel="stylesheet" href="${asset('turn-review.css')}">
<title>Alterações do turno</title>
</head><body>
<header><h1>Alterações do turno</h1><div id="turn-meta" class="muted"></div></header>
<div class="review-layout">
<aside aria-label="Arquivos alterados">
  <div class="explorer-toolbar">
    <div class="segmented" role="group" aria-label="Organização dos arquivos">
      <button id="folders" type="button" aria-pressed="true">Pastas</button>
      <button id="flat" type="button" aria-pressed="false">Lista</button>
    </div>
    <input id="filter" type="search" placeholder="Buscar arquivos" aria-label="Buscar arquivos">
    <div class="explorer-controls">
      <select id="kind" aria-label="Filtrar por tipo">
        <option value="">Todos os tipos</option>
        <option value="image">Sprites e imagens</option>
        <option value="audio">Áudio</option>
        <option value="video">Vídeo</option>
        <option value="file">Código e outros</option>
      </select>
      <select id="sort" aria-label="Ordenar por" title="Ordenar por">
        <option value="name">Nome</option>
        <option value="type">Tipo</option>
        <option value="size">Tamanho</option>
        <option value="status">Status</option>
      </select>
      <button id="order" type="button" aria-label="Ordem crescente" title="Ordem crescente">↑</button>
    </div>
  </div>
  <nav id="files" aria-label="Lista de arquivos"></nav>
</aside>
<main>
  <div id="preview-home">
    <section id="inspector" aria-label="Prévia do arquivo">
      <div id="file-header" hidden><div class="file-heading"><h2 id="filename"></h2><div id="filepath" class="muted"></div></div>
        <div class="actions">
          <button id="expand" type="button" aria-haspopup="dialog" hidden>Ampliar prévia</button>
          <button id="diff" type="button" hidden>Abrir diff</button>
          <button id="open" type="button" hidden>Abrir arquivo atual</button>
        </div>
      </div>
      <div id="message" role="status"></div>
      <div id="preview" class="preview"></div>
    </section>
  </div>
</main>
</div>
<dialog id="full-preview" aria-label="Prévia ampliada">
  <div class="full-toolbar">
    <div id="preview-size" class="segmented" role="group" aria-label="Tamanho da prévia" hidden>
      <button id="fit-preview" type="button" aria-pressed="true">Ajustar à tela</button>
      <button id="actual-preview" type="button" aria-pressed="false">Tamanho real</button>
    </div>
    <button id="close-preview" type="button">Fechar</button>
  </div>
  <div id="full-content"></div>
</dialog>
<script nonce="${nonce}" src="${asset('turn-review.js')}"></script>
</body></html>`;
  }

  dispose() {
    this.panel?.dispose();
  }
}

module.exports = { TurnReviewPanel, canDiff, formatFor };
