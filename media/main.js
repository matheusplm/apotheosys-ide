(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const U = window.ApoUtils || {};
  const esc = U.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const cssEsc = U.cssEsc || ((s) => String(s == null ? '' : s).replace(/([^\w-])/g, '\\$1'));
  const normText = U.normText || ((s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));
  const EFF_LABEL = U.EFF_LABEL || { minimal: 'Mínimo', low: 'Baixo', medium: 'Médio', high: 'Alto', xhigh: 'Extra alto', max: 'Máximo' };
  const ModelPicker = window.ApoModelPicker;
  const scoreFormat = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 2 });
  const ALLOWED_IMG_MIME = U.ALLOWED_IMG_MIME || new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  const fmtDur = U.fmtDuration || ((ms) => {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}min ${s % 60}s`;
  });
  const Md = window.ApoMd || {};
  const renderStreaming = Md.renderStreaming || ((container, text) => {
    if (container) container.textContent = String(text || '');
  });

  const msgs = $('messages');
  const empty = $('empty');
  const input = $('input');
  const sendBtn = $('send');
  const optsEl = $('opts');
  const usageEl = $('usage');
  const banner = $('banner');
  const ctxBtn = $('ctx');
  const slashEl = $('slash');
  const subtitleEl = $('subtitle');
  const working = $('working');
  const modelBtn = $('modelBtn');
  const modelLockBtn = $('modelLockBtn');
  const picker = $('picker');
  const usagePop = $('usagePop');
  const accountsPop = $('accountsPop');
  const composerEl = $('composer');
  const settingsEl = $('settings');
  const cfgBtn = $('cfgBtn');
  const acctsBtn = $('accts');
  const post = (m) => vscode.postMessage(m);
  let executionPaused = false;
  function renderPauseExecution() {
    const button = $('pauseExecution');
    if (!button) return;
    button.hidden = !busy && !executionPaused;
    button.disabled = executionPaused && busy;
    button.textContent = executionPaused ? (busy ? 'Pausando…' : 'Continuar execução') : 'Pausar execução';
    button.title = executionPaused ? 'Retomar o pedido com o progresso salvo deste chat' : 'Interromper o turno e salvar o pedido e o progresso para retomar depois';
  }

  if (msgs) {
    msgs.setAttribute('aria-live', 'polite');
    msgs.setAttribute('aria-relevant', 'additions');
  }
  if (working) working.setAttribute('aria-live', 'polite');
  if (banner) {
    banner.setAttribute('role', 'status');
    banner.setAttribute('aria-live', 'polite');
  }
  if (slashEl) slashEl.setAttribute('role', 'listbox');
  if (input) {
    input.setAttribute('aria-controls', 'slash');
    input.setAttribute('aria-expanded', 'false');
    input.setAttribute('aria-autocomplete', 'list');
    if (!input.getAttribute('aria-label')) input.setAttribute('aria-label', 'Mensagem para a IA');
  }
  const emptyHint = document.querySelector('#empty .empty-hint');
  if (emptyHint) emptyHint.textContent = 'Enter envia, Shift+Enter quebra linha, seta para cima repete a última mensagem, Esc interrompe.';
  if (settingsEl) {
    settingsEl.setAttribute('role', 'dialog');
    settingsEl.setAttribute('aria-modal', 'true');
    settingsEl.setAttribute('aria-label', 'Configurações');
  }

  const ICON_CHECK = '<svg viewBox="0 0 16 16" class="ic-check" aria-hidden="true"><path d="M3 8.5 6.5 12 13 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_CHEVRON = '<svg viewBox="0 0 16 16" class="ic-chev" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_SEND = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ICON_STOP = '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/></svg>';
  const ICON_FILE = '<svg viewBox="0 0 16 16" class="ic" aria-hidden="true"><path d="M4 1.5h5L12.5 5v9.5h-8.5z M9 1.5V5h3.5" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linejoin="round"/></svg>';

  let orchestrators = [];
  let modelCatalog = [];
  let modelPolicy = {};
  let modelPolicyDraft = null;
  let modelPolicyActions = [];
  let modelPolicySaving = false;
  let orchestrator = null;
  let orchLabel = '';
  let effort = null;
  let gateModel = '';
  let gateEffort = 'auto';
  let gateOptions = [];
  let effortAuto = false;
  let engineKind = '';
  // modo unificado: cota da IA que respondeu por último (o anel de uso mostra a dela)
  let lastEngineQuota = '';
  const QUOTA_LABEL = { claude: 'Claude', gpt: 'GPT', gemini: 'Gemini', agy3p: 'Antigravity' };

  const zeroUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thought: 0, costUsd: 0, hasCost: false, turns: 0, durationMs: 0, byModel: {} });
  const usage = { ctx: null, totals: zeroUsage(), last: null, limits: null, plans: {}, subs: {}, loading: [] };

  let state = vscode.getState() || {};
  let attach = state.attach !== false;
  let busy = false;
  let verificationActive = false;
  let submissionSequence = 0;
  let loading = false;
  let turn = null;
  let lastTurnEl = null;
  let cur = null;
  let lastUser = null;
  let activeFile = null;
  let commands = [];
  let slashItems = [];
  let slashIdx = 0;
  let stick = true;
  let turnStartedAt = 0;
  let replaying = false;
  let subLimits = null;
  let pendingTurn = null;
  let bgRunning = 0;
  let queue = [];
  let worktrees = [];
  let contextStats = null;
  let automationCfg = {};
  let toolsmith = { tools: [], mcps: [] };
  let learnSeq = 0;
  let lastLearnChip = null;
  let lastTriggerEl = null;
  let lastSent = '';
  let workTimer = null;
  let busySince = 0;
  // fim do último trabalho: fica na tela ("Pronto") até a próxima mensagem
  let lastStop = '';
  let doneInfo = null;
  // vigia: trabalhando sem nenhum sinal da IA por muito tempo vira aviso (não é erro: pode ser um comando demorado)
  const STALL_MS = 5 * 60 * 1000;
  let lastSignalAt = 0;
  const QUIET_UPDATES = /usage_update|rate_limits|available_commands_update|config_option_update|current_mode_update/;
  function stalledFor() {
    if (!busy || !lastSignalAt) return 0;
    const idle = Date.now() - lastSignalAt;
    return idle >= STALL_MS ? idle : 0;
  }
  const PLACEHOLDER = 'O que vamos fazer?  @ chama agente · / comandos · Ctrl+V cola imagem';
  let archived = [];
  let olderBtn = null;
  const ARCHIVE_MAX = 80;
  const ARCHIVE_CHUNK = 40;
  const archiveCount = U.archiveCount || ((n, max, chunk) => (n <= max ? 0 : Math.min(n - 1, Math.max(chunk, n - max))));
  const isSafeImageSrc = U.isSafeImageSrc || ((u) => /^(data:image\/(png|jpeg|webp|gif);base64,|https:)/i.test(String(u || '')));
  const tools = new Map();
  const checkpointBtns = new Map();
  const learnChips = new Map();

  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }
  function pre(text, cls) {
    const p = el('pre', cls);
    p.textContent = text;
    return p;
  }
  function truncate(s, n) {
    n = n || 6000;
    s = String(s || '');
    return s.length > n ? s.slice(0, n) + `\n… (+${s.length - n} caracteres)` : s;
  }
  function basename(p) {
    return String(p || '').split(/[\\/]/).filter(Boolean).pop() || p;
  }
  function cleanTitle(t) {
    return String(t || '')
      .replace(/^(?:File|Read|Edit|Write)\s+(?=(?:[A-Za-z]:)?[\\/]|[^\r\n]*[\\/])/i, '')
      .replace(/(?:\/?[A-Za-z]:)?(?:[\\/][^\r\n\\/:*?"<>|]+)+[\\/]([^\s\\/]+)/g, '$1');
  }
  function toolFilePath(d) {
    const loc = Array.isArray(d.locations) ? d.locations.find((l) => l && l.path) : null;
    if (loc) return loc.path;
    const ri = d.rawInput || d.args || {};
    return ri.AbsolutePath || ri.TargetFile || ri.file_path || ri.path || ri.file || '';
  }
  function fmt(n) {
    const v = Number(n) || 0;
    if (v >= 1e6) return (v / 1e6).toFixed(v % 1e6 ? 1 : 0) + 'M';
    if (v >= 1e3) return Math.round(v / 1e3) + 'k';
    return String(v);
  }
  function formatUserText(text) {
    return esc(text).replace(/(^|\s)(@[\w.-]+)/g, '$1<span class="mention">$2</span>');
  }

  function ensureDynamicUi() {
    const boxEl = composerEl ? composerEl.querySelector('.box') : null;
    const barEl = boxEl ? boxEl.querySelector('.bar') : null;

    let auditPopEl = $('auditPop');
    if (!auditPopEl && composerEl) {
      auditPopEl = el('div', 'pop');
      auditPopEl.id = 'auditPop';
      auditPopEl.hidden = true;
      composerEl.insertBefore(auditPopEl, boxEl || null);
    }

    let wtBarEl = $('wtBar');
    if (!wtBarEl && composerEl) {
      wtBarEl = el('div', 'wt-bar');
      wtBarEl.id = 'wtBar';
      wtBarEl.hidden = true;
      composerEl.insertBefore(wtBarEl, boxEl || null);
    }

    let queueBarEl = $('queueBar');
    if (!queueBarEl && composerEl) {
      queueBarEl = el('div', 'queue-bar');
      queueBarEl.id = 'queueBar';
      queueBarEl.hidden = true;
      composerEl.insertBefore(queueBarEl, boxEl || null);
    }

    let ctxAuditBtnEl = $('ctxAuditBtn');
    if (!ctxAuditBtnEl && barEl) {
      ctxAuditBtnEl = el('button', 'chip ctx-audit-btn');
      ctxAuditBtnEl.type = 'button';
      ctxAuditBtnEl.id = 'ctxAuditBtn';
      ctxAuditBtnEl.hidden = true;
      ctxAuditBtnEl.title = 'Saúde do contexto e auditoria do último turno';
      (barEl.querySelector('.bar-actions') || barEl).insertBefore(ctxAuditBtnEl, usageEl || sendBtn || null);
    }

    return { auditPop: auditPopEl, wtBar: wtBarEl, queueBar: queueBarEl, ctxAuditBtn: ctxAuditBtnEl };
  }

  const dynUi = ensureDynamicUi();
  const auditPop = dynUi.auditPop;
  const wtBar = dynUi.wtBar;
  const queueBar = dynUi.queueBar;
  const ctxAuditBtn = dynUi.ctxAuditBtn;

  let jumpBtn = null;
  if (composerEl) {
    jumpBtn = el('button', 'jump-btn', '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3.5 8.5 8 13l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Ir para o fim</span>');
    jumpBtn.type = 'button';
    jumpBtn.hidden = true;
    jumpBtn.title = 'Voltar para a mensagem mais recente';
    jumpBtn.addEventListener('click', () => {
      scroll(true);
      input.focus();
    });
    composerEl.insertBefore(jumpBtn, composerEl.firstChild);
  }
  function syncJump() {
    if (!jumpBtn) return;
    const show = !stick && empty.hidden && msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight > 160;
    if (jumpBtn.hidden === show) jumpBtn.hidden = !show;
  }
  // O evento de rolagem chega depois do quadro em que rolamos: se a resposta cresceu nesse meio
  // tempo, a distância até o fim parece grande e "parecia que o usuário subiu". Só solta o fim
  // quando a posição de fato SOBE (roda do mouse, arrastar, teclado); conteúdo crescendo embaixo não conta.
  let lastTop = 0;
  // Só para de acompanhar o fim quando o USUÁRIO rola para cima (roda, toque, teclado ou barra de
  // rolagem). Antes bastava a posição diminuir: quando o desenho do fluxo de agentes se redesenha,
  // a página encolhe e cresce de volta num instante, o navegador puxa a rolagem para cima e o chat
  // achava que tinha sido o usuário, parando de descer sozinho.
  let userScrollAt = 0;
  const userScrolled = () => (userScrollAt = Date.now());
  msgs.addEventListener('wheel', (e) => e.deltaY < 0 && userScrolled(), { passive: true });
  msgs.addEventListener('touchmove', userScrolled, { passive: true });
  msgs.addEventListener('keydown', (e) => /^(PageUp|ArrowUp|Home)$/.test(e.key) && userScrolled());
  // arrastando a barra de rolagem: vale enquanto o botão estiver apertado
  let dragging = false;
  msgs.addEventListener('pointerdown', (e) => {
    if (e.target !== msgs) return;
    dragging = true;
    userScrolled();
  });
  window.addEventListener('pointerup', () => (dragging = false));
  msgs.addEventListener('scroll', () => {
    const dist = msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight;
    const byUser = dragging || Date.now() - userScrollAt < 1000;
    if (dist < 60) stick = true;
    else if (byUser && msgs.scrollTop < lastTop - 4) stick = false;
    else if (stick && !byUser) {
      // mudança de tamanho que não foi o usuário: volta para o fim
      lastTop = msgs.scrollTop;
      follow();
      return;
    }
    lastTop = msgs.scrollTop;
    syncJump();
  });
  function scroll(force) {
    if (force) stick = true;
    if (stick) {
      msgs.scrollTop = msgs.scrollHeight;
      lastTop = msgs.scrollTop;
    }
    syncJump();
  }
  // tudo que muda a altura sem passar pelo render do texto (imagem carregando, cartão de ferramenta
  // abrindo, árvore de agentes crescendo, fonte de código): se está no fim, continua no fim
  let followQueued = false;
  const follow = () => {
    if (!stick || followQueued) return;
    followQueued = true;
    requestAnimationFrame(() => {
      followQueued = false;
      if (stick) scroll();
    });
  };
  if (typeof MutationObserver === 'function') new MutationObserver(follow).observe(msgs, { childList: true, subtree: true, characterData: true });
  if (typeof ResizeObserver === 'function') new ResizeObserver(follow).observe(msgs);
  msgs.addEventListener('load', follow, true);

  const dirty = new Set();
  function queueRender(block) {
    dirty.add(block);
    if (dirty.size === 1) {
      requestAnimationFrame(() => {
        dirty.forEach((b) => renderStreaming(b.body, b.text, b.streamState));
        dirty.clear();
        scroll();
      });
    }
  }

  function finalizeCur() {
    if (!cur) return;
    dirty.delete(cur);
    if (cur.streamState) {
      cur.streamState.final = true;
      renderStreaming(cur.body, cur.text, cur.streamState);
    }
  }

  function closeThought() {
    if (cur && cur.kind === 'thought') {
      cur.summary.textContent = 'Raciocínio';
    }
    finalizeCur();
  }

  const AGENT_KINDS = { agent: 1, gemini: 1, claude: 1, gpt: 1 };

  const flowMgr = window.ApoFlow.createFlowManager({
    getTurn: () => turn,
    ensureTurn: () => ensureTurn(),
    closeThought: () => closeThought(),
    clearCur: () => {
      finalizeCur();
      cur = null;
    },
    getEngineKind: () => engineKind,
    getOrchLabel: () => orchLabel,
    getTurnStartedAt: () => turnStartedAt,
    getSubLimits: () => subLimits,
    isReplaying: () => replaying,
    fmt,
    cleanTitle,
    post,
    onBgRunningChange: (count) => {
      bgRunning = count;
      renderWorking();
    },
  });

  function reset(isLoading, opts) {
    const keepDraft = !!(opts && opts.keepDraft);
    finalizeCur();
    pendingTurn = null;
    dirty.clear();
    flowMgr.reset();
    bgRunning = 0;
    busy = false;
    doneInfo = null;
    lastStop = '';
    turn = cur = lastUser = lastTurnEl = null;
    tools.clear();
    checkpointBtns.clear();
    learnChips.clear();
    lastLearnChip = null;
    if (!keepDraft) {
      attachments = [];
      renderAtts();
    }
    queue = [];
    renderQueue();
    worktrees = [];
    renderWorktrees();
    contextStats = null;
    renderContextBadge();
    setBanner(null);
    if (settingsEl && !settingsEl.hidden) {
      settingsEl.hidden = true;
      syncAriaExpanded();
    }
    closeAllPops(false);
    hidePopup();
    loading = !!isLoading;
    [...msgs.children].forEach((c) => c !== empty && c.remove());
    archived = [];
    olderBtn = null;
    empty.hidden = false;
    usage.ctx = null;
    usage.totals = zeroUsage();
    usage.last = null;
    renderUsage();
    renderWorking();
    syncSendBtn();
    stick = true;
  }

  function add(node) {
    empty.hidden = true;
    msgs.appendChild(node);
    if (!replaying && msgs.childElementCount > ARCHIVE_MAX + 2) archiveOld(false);
    scroll();
    return node;
  }

  function liveNodes() {
    return [...msgs.children].filter((c) => c !== empty && c !== olderBtn);
  }

  function archiveOld(force) {
    if (!force && !stick) return;
    const nodes = liveNodes();
    const want = archiveCount(nodes.length, ARCHIVE_MAX, ARCHIVE_CHUNK);
    if (!want) return;
    const keep = new Set([turn, lastTurnEl, pendingTurn, lastUser].filter(Boolean));
    let cut = 0;
    while (cut < want) {
      const c = nodes[cut];
      if (keep.has(c) || (c.querySelector && c.querySelector('.perm:not(.done)'))) break;
      cut++;
    }
    if (!cut) return;
    const chunk = nodes.slice(0, cut);
    chunk.forEach((c) => c.remove());
    for (let i = 0; i < chunk.length; i += ARCHIVE_CHUNK) archived.push(chunk.slice(i, i + ARCHIVE_CHUNK));
    renderOlderBtn();
  }

  function renderOlderBtn() {
    const total = archived.reduce((a, ch) => a + ch.length, 0);
    if (!total) {
      if (olderBtn) olderBtn.remove();
      olderBtn = null;
      return;
    }
    if (!olderBtn) {
      olderBtn = el('button', 'older-btn');
      olderBtn.type = 'button';
      olderBtn.addEventListener('click', restoreOlder);
    }
    const next = archived[archived.length - 1].length;
    olderBtn.textContent = `Mostrar mensagens anteriores (${next} de ${total} ocultas)`;
    olderBtn.title = 'Para a conversa ficar leve, as mensagens mais antigas saem da tela. Nada foi apagado.';
    const first = liveNodes()[0] || null;
    if (olderBtn.parentNode !== msgs || olderBtn.nextSibling !== first) msgs.insertBefore(olderBtn, first);
  }

  function restoreOlder() {
    const chunk = archived.pop();
    if (!chunk) return;
    const prevH = msgs.scrollHeight;
    const prevTop = msgs.scrollTop;
    const first = liveNodes()[0] || null;
    const frag = document.createDocumentFragment();
    chunk.forEach((c) => frag.appendChild(c));
    msgs.insertBefore(frag, first);
    stick = false;
    renderOlderBtn();
    msgs.scrollTop = prevTop + (msgs.scrollHeight - prevH);
    if (olderBtn) olderBtn.focus({ preventScroll: true });
    else input.focus({ preventScroll: true });
    syncJump();
  }

  function addUser(text, file, images) {
    const b = el('div', 'user');
    if (Array.isArray(images) && images.length) {
      const g = el('div', 'user-imgs');
      images.forEach((img, idx) => {
        if (!img || !isSafeImageSrc(img.url)) return;
        const im = document.createElement('img');
        im.src = img.url;
        im.alt = 'Imagem anexada ' + (idx + 1);
        im.loading = 'lazy';
        im.decoding = 'async';
        g.appendChild(im);
      });
      if (g.childNodes.length) b.appendChild(g);
    }
    const t = el('div', 'user-text');
    t.innerHTML = formatUserText(text);
    b.appendChild(t);
    if (file) b.appendChild(el('div', 'user-file', ICON_FILE + esc(file)));
    if (typeof images === 'number' && images) b.appendChild(el('div', 'user-file', `${images} ${images === 1 ? 'imagem' : 'imagens'}`));
    b._text = text;
    finalizePending('interrupted');
    finalizeCur();
    turn = cur = null;
    turnStartedAt = Date.now();
    lastUser = b;
    add(b);
    scroll(true);
    return b;
  }

  function ensureTurn() {
    if (!turn && pendingTurn && !busy) turn = pendingTurn;
    if (!turn) {
      turn = add(el('div', 'turn'));
      turn._requestText = lastUser?._text || '';
      lastTurnEl = turn;
      lastUser = null;
    }
    return turn;
  }

  function chunk(kind, content) {
    const text = content && content.type === 'text' ? content.text : '';
    if (!text) return;
    ensureTurn();
    if (!cur || cur.kind !== kind) {
      closeThought();
      if (kind === 'thought') {
        const d = el('details', 'thought');
        const s = el('summary', null, 'Pensando…');
        const body = el('div', 'md');
        d.append(s, body);
        turn.appendChild(d);
        cur = { kind, text: '', body, summary: s, streamState: {} };
      } else {
        const body = el('div', 'md answer');
        turn.appendChild(body);
        cur = { kind, text: '', body, streamState: {} };
      }
    }
    cur.text += text;
    queueRender(cur);
  }

  const KIND = { read: 'Ler', edit: 'Editar', delete: 'Apagar', move: 'Mover', search: 'Buscar', execute: 'Terminal', think: 'Pensar', fetch: 'Web', switch_mode: 'Modo', agent: 'Agente', gemini: 'Gemini', claude: 'Claude', gpt: 'GPT', other: 'Ferramenta' };
  const STATUS = { pending: 'aguardando', in_progress: 'rodando', completed: 'feito', failed: 'falhou', interrupted: 'interrompido', stopped: 'encerrado', cancelled: 'encerrado' };

  function fileLink(p, line) {
    const a = el('a', 'loc', ICON_FILE + esc(basename(p)) + (line ? ':' + esc(line) : ''));
    a.href = '#';
    a.title = p;
    a.dataset.href = p;
    if (line) a.dataset.line = line;
    return a;
  }

  function diffView(c) {
    const wrap = el('div', 'diff');
    if (c.path) wrap.appendChild(fileLink(c.path));
    const a = c.oldText ? String(c.oldText).split('\n') : [];
    const b = c.newText ? String(c.newText).split('\n') : [];
    let s = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let ea = a.length - 1;
    let eb = b.length - 1;
    while (ea >= s && eb >= s && a[ea] === b[eb]) {
      ea--;
      eb--;
    }
    const rows = [];
    for (let i = Math.max(0, s - 2); i < s; i++) rows.push([' ', a[i]]);
    for (let i = s; i <= ea; i++) rows.push(['-', a[i]]);
    for (let i = s; i <= eb; i++) rows.push(['+', b[i]]);
    for (let i = ea + 1; i <= Math.min(a.length - 1, ea + 2); i++) rows.push([' ', a[i]]);
    const body = el('pre', 'diff-body');
    rows.slice(0, 400).forEach(([k, l]) => {
      const ln = el('div', k === '+' ? 'add' : k === '-' ? 'del' : 'ctx');
      ln.textContent = k + ' ' + l;
      body.appendChild(ln);
    });
    if (rows.length > 400) body.appendChild(el('div', 'ctx', esc(`… mais ${rows.length - 400} linhas`)));
    wrap.appendChild(body);
    return wrap;
  }

  function commandOf(d) {
    const r = d.rawInput || d.args || {};
    return r.CommandLine || r.command || r.cmd || '';
  }

  function toggleToolNode(node) {
    if (node.classList.contains('noBody')) return;
    const isOpen = node.classList.toggle('open');
    const head = node.querySelector('.tool-head');
    if (head) head.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  }

  function renderTool(t) {
    const d = t.data;
    const n = t.node;
    const st = d.status || 'pending';
    const open = n.classList.contains('open');
    n.className = 'tool st-' + st + (open ? ' open' : '');
    n.querySelector('.kind').textContent = KIND[d.kind] || KIND.other;
    const te = n.querySelector('.title');
    const fp = /^(read|edit|delete|move)$/.test(d.kind || '') ? toolFilePath(d) : '';
    te.textContent = fp ? basename(fp) : cleanTitle(d.title || d.name || '');
    te.title = fp || d.title || '';
    n.querySelector('.st').textContent = STATUS[st] || st;
    n.classList.toggle('k-agent', d.kind === 'agent' || d.kind === 'claude');
    n.classList.toggle('k-gemini', d.kind === 'gemini');
    n.classList.toggle('k-gpt', d.kind === 'gpt');
    let sub = n.querySelector('.sub');
    if (t.sub) {
      if (!sub) {
        sub = el('div', 'sub');
        n.insertBefore(sub, n.querySelector('.tool-body'));
      }
      const count = t.sub.count ? `${t.sub.count} ${t.sub.count === 1 ? 'ação' : 'ações'} · ` : '';
      sub.textContent = `${count}${KIND[t.sub.kind] || 'Ferramenta'} · ${cleanTitle(t.sub.title)}`;
      let steps = n.querySelector('.agent-steps');
      if (!steps) {
        steps = el('ol', 'agent-steps');
        sub.after(steps);
      }
      steps.replaceChildren(...t.sub.history.map((step) =>
        el('li', '', esc(`${KIND[step.kind] || 'Ferramenta'} · ${cleanTitle(step.title)}`)),
      ));
    }
    const body = n.querySelector('.tool-body');
    const cmd = commandOf(d);
    const isAgent = AGENT_KINDS[d.kind];
    const packet = isAgent && (d.rawInput || d.args || {}).prompt;
    const rawOut = d.rawOutput && typeof d.rawOutput.output === 'string' ? d.rawOutput.output : '';
    const contentKey = JSON.stringify([d.kind || '', cmd || '', d.locations || null, d.content || null, packet || '', rawOut]);
    if (contentKey !== t.contentKey) {
      t.contentKey = contentKey;
      body.innerHTML = '';
      if (cmd && d.kind === 'execute') body.appendChild(pre('$ ' + cmd, 'cmd'));
      const locs = el('div', 'locs');
      (d.locations || []).forEach((l) => l && l.path && locs.appendChild(fileLink(l.path, l.line)));
      if (locs.childNodes.length && !(d.content || []).some((c) => c.type === 'diff')) body.appendChild(locs);
      let hasOut = false;
      (d.content || []).forEach((c) => {
        if (c.type === 'diff') body.appendChild(diffView(c));
        else if (c.type === 'content' && c.content && c.content.type === 'text' && c.content.text) {
          body.appendChild(pre(truncate(c.content.text), 'out'));
          hasOut = true;
        }
      });
      if (packet) {
        body.insertBefore(pre(truncate(packet, 8000), 'out packet'), body.firstChild);
        body.insertBefore(el('div', 'io-label', 'O que ele recebeu'), body.firstChild);
      }
      if (!hasOut && rawOut.trim()) {
        if (isAgent) body.appendChild(el('div', 'io-label', 'O que ele devolveu'));
        body.appendChild(pre(truncate(rawOut), 'out'));
      }
    }
    const noBody = !body.childNodes.length;
    n.classList.toggle('noBody', noBody);
    const head = n.querySelector('.tool-head');
    if (head) {
      if (noBody) {
        head.removeAttribute('tabindex');
        head.removeAttribute('role');
        head.removeAttribute('aria-expanded');
      } else {
        head.setAttribute('tabindex', '0');
        head.setAttribute('role', 'button');
        head.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
    }
  }

  const GROUP_MIN = 3;

  function groupKindOf(node) {
    return node && node.classList && node.classList.contains('tool') && !node.classList.contains('k-agent') && !node.classList.contains('k-gemini') && !node.classList.contains('k-gpt')
      ? node.dataset.gkind || ''
      : '';
  }

  function makeToolGroup(kind) {
    const g = el(
      'div',
      'tool-group',
      '<div class="tool-head tg-head" tabindex="0" role="button" aria-expanded="false"><span class="dot"></span><span class="kind"></span><span class="title"></span><span class="st"></span></div><div class="tg-body"></div>'
    );
    g.dataset.gkind = kind;
    const head = g.querySelector('.tg-head');
    const toggle = () => {
      const open = g.classList.toggle('open');
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
    };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        toggle();
      }
    });
    return g;
  }

  function updateToolGroup(g) {
    if (!g) return;
    const items = [...g.querySelectorAll(':scope > .tg-body > .tool')];
    const count = (s) => items.filter((n) => n.classList.contains('st-' + s)).length;
    const running = count('in_progress') + count('pending');
    const failed = count('failed');
    const last = items[items.length - 1];
    const lastTitle = last ? last.querySelector('.title').textContent : '';
    g.querySelector('.tg-head .kind').textContent = `${items.length}× ${KIND[g.dataset.gkind] || KIND.other}`;
    g.querySelector('.tg-head .title').textContent = lastTitle;
    g.querySelector('.tg-head .st').textContent = running ? `${running} rodando` : failed ? `${failed} ${failed === 1 ? 'falhou' : 'falharam'}` : 'feito';
    g.className = 'tool-group ' + (running ? 'tg-run' : failed ? 'tg-fail' : 'tg-ok') + (g.classList.contains('open') ? ' open' : '');
  }

  function regroupAt(node, kind) {
    node.dataset.gkind = kind;
    const parent = node.parentElement;
    if (parent && parent.classList.contains('tg-body')) {
      const oldGroup = parent.parentElement;
      if (oldGroup && oldGroup.dataset.gkind === kind) return;
      if (oldGroup && oldGroup.parentElement) {
        oldGroup.parentElement.insertBefore(node, oldGroup.nextSibling);
        if (parent.children.length < GROUP_MIN) {
          const rest = [...parent.children];
          rest.forEach((c) => oldGroup.parentElement.insertBefore(c, oldGroup));
          oldGroup.remove();
        } else {
          updateToolGroup(oldGroup);
        }
      }
    }
    const container = node.parentElement;
    if (!container) return;
    const prev = node.previousElementSibling;
    if (prev && prev.classList.contains('tool-group') && prev.dataset.gkind === kind) {
      prev.querySelector(':scope > .tg-body').appendChild(node);
      updateToolGroup(prev);
      return;
    }
    const run = [node];
    let p = prev;
    while (p && groupKindOf(p) === kind) {
      run.unshift(p);
      p = p.previousElementSibling;
    }
    let nx = node.nextElementSibling;
    while (nx && groupKindOf(nx) === kind) {
      run.push(nx);
      nx = nx.nextElementSibling;
    }
    if (run.length < GROUP_MIN) return;
    const g = makeToolGroup(kind);
    container.insertBefore(g, run[0]);
    const body = g.querySelector(':scope > .tg-body');
    run.forEach((n) => body.appendChild(n));
    updateToolGroup(g);
  }

  function appendTool(node, kind) {
    node.dataset.gkind = kind;
    const last = turn.lastElementChild;
    if (last && last.classList.contains('tool-group') && last.dataset.gkind === kind) {
      last.querySelector(':scope > .tg-body').appendChild(node);
      return;
    }
    const run = [];
    let p = last;
    while (p && groupKindOf(p) === kind && run.length < GROUP_MIN - 1) {
      run.unshift(p);
      p = p.previousElementSibling;
    }
    if (run.length < GROUP_MIN - 1) {
      turn.appendChild(node);
      return;
    }
    const g = makeToolGroup(kind);
    turn.insertBefore(g, run[0]);
    const body = g.querySelector(':scope > .tg-body');
    run.forEach((n) => body.appendChild(n));
    body.appendChild(node);
  }

  function toolCall(u) {
    if (u.name === 'read_file' && AGENT_KINDS[u.kind]) {
      u = { ...u, kind: 'read', title: u.title || u.rawInput?.Path || u.args?.Path };
    }
    let t = tools.get(u.toolCallId);
    const created = !t;
    if (!t) {
      ensureTurn();
      closeThought();
      cur = null;
      const node = el(
        'div',
        'tool',
        '<div class="tool-head" tabindex="0" role="button" aria-expanded="false"><span class="dot"></span><span class="kind"></span><span class="title"></span><span class="st"></span></div><div class="tool-body"></div>'
      );
      const head = node.querySelector('.tool-head');
      head.addEventListener('click', () => toggleToolNode(node));
      head.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleToolNode(node);
        }
      });
      t = { data: {}, node };
      tools.set(u.toolCallId, t);
      if (!AGENT_KINDS[u.kind]) appendTool(node, u.kind || 'other');
    }
    const activity = u.subActivity || (u.agentStats?.activity && { kind: u.kind || t.data.kind || 'agent', title: u.agentStats.activity });
    if (activity?.title) {
      const { kind, title } = activity;
      const history = t.sub?.history || [];
      const last = history[history.length - 1];
      if (!last || last.kind !== kind || last.title !== title) history.push({ kind, title });
      t.sub = { count: (t.sub?.count || 0) + Number(!!u.subActivity), kind, title,
        lastAt: u.agentStats?.lastProgressAt || u.at || Date.now(), history: history.slice(-15) };
    }
    Object.keys(u).forEach((k) => {
      if (k === 'agentStats') {
        t.data.agentStats = { ...(t.data.agentStats || {}), ...u.agentStats };
      } else if (u[k] !== undefined && u[k] !== null && k !== 'sessionUpdate' && k !== 'subActivity') {
        t.data[k] = u[k];
      }
    });
    if (!created && !AGENT_KINDS[t.data.kind] && t.node.dataset.gkind !== (t.data.kind || 'other')) {
      regroupAt(t.node, t.data.kind || 'other');
    }
    if (t.data.status === 'failed') {
      t.node.classList.add('open');
      const head = t.node.querySelector('.tool-head');
      if (head) head.setAttribute('aria-expanded', 'true');
    }
    renderTool(t);
    if (AGENT_KINDS[t.data.kind]) flowMgr.agentNode(t, u.toolCallId);
    else if (/^(read|search)$/.test(t.data.kind)) flowMgr.setLocalPhase(turn?._flow, 'procurando no projeto');
    finalizePending();
    const grp = t.node.parentElement && t.node.parentElement.classList.contains('tg-body') ? t.node.parentElement.parentElement : null;
    if (grp) updateToolGroup(grp);
    scroll();
  }

  function finalizePending(reason) {
    if (!pendingTurn) return;
    const t = pendingTurn;
    const running = flowMgr.runningCount(t._flow);
    if (!reason && running) {
      flowMgr.setWaiting(t._flow, running);
      return;
    }
    pendingTurn = null;
    flowMgr.finishFlow(t._flow, reason || 'end_turn');
    if (turn === t) {
      finalizeCur();
      turn = cur = null;
    }
  }

  function plan(u) {
    ensureTurn();
    closeThought();
    let p = turn.querySelector(':scope > .plan');
    if (!p) {
      p = el('div', 'plan');
      turn.appendChild(p);
      cur = null;
    }
    p.innerHTML =
      '<div class="plan-h">Plano</div>' +
      (u.entries || []).map((e) => `<div class="pe ${esc(e.status)}"><span class="pe-box" aria-hidden="true"></span><span>${esc(e.content)}</span></div>`).join('');
    scroll();
  }

  const PERM_LABEL = { allow_once: 'Permitir', allow_always: 'Sempre permitir', reject_once: 'Negar', reject_always: 'Sempre negar' };

  function permission(m) {
    ensureTurn();
    closeThought();
    cur = null;
    const tc = m.toolCall || {};
    const box = el('div', 'perm');
    box.dataset.req = m.reqId;
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Pedido de permissão');
    const VERB = { read: 'ler', edit: 'editar', delete: 'apagar', move: 'mover', search: 'buscar', execute: 'rodar um comando', fetch: 'acessar a web', agent: 'criar um agente', gemini: 'chamar o Gemini', claude: 'chamar o Claude', gpt: 'chamar o GPT' };
    const who = { gemini: 'O Gemini', gpt: 'O GPT' }[document.body.dataset.engine] || 'O Claude';
    const what = VERB[tc.kind] || 'usar uma ferramenta';
    box.appendChild(el('div', 'perm-q', `${esc(who)} quer <b>${esc(what)}</b>: ${esc(cleanTitle(tc.title || tc.name || ''))}`));
    const cmd = commandOf(tc);
    if (cmd) box.appendChild(pre('$ ' + cmd, 'cmd'));
    (tc.content || []).forEach((c) => c && c.type === 'diff' && box.appendChild(diffView(c)));
    const btns = el('div', 'perm-btns');
    const answer = (o) => {
      if (box.classList.contains('done')) return;
      const hadFocus = box.contains(document.activeElement);
      post({ type: 'permission', reqId: m.reqId, optionId: o.optionId });
      btns.remove();
      box.classList.add('done', /^allow/.test(o.kind) ? 'ok' : 'no');
      box.appendChild(el('div', 'perm-r', esc(PERM_LABEL[o.kind] || o.name)));
      renderWorking();
      if (hadFocus) {
        const nextPerm = msgs.querySelector('.perm:not(.done) .perm-btns .btn');
        (nextPerm || input).focus({ preventScroll: !nextPerm });
      }
    };
    (m.options || []).forEach((o) => {
      const b = el('button', /^allow/.test(o.kind) ? 'btn primary' : 'btn');
      b.type = 'button';
      b.textContent = PERM_LABEL[o.kind] || o.name;
      b.title = o.name;
      b.addEventListener('click', () => answer(o));
      btns.appendChild(b);
    });
    box.appendChild(btns);
    turn.appendChild(box);
    scroll(true);
    renderWorking();
  }

  function permissionsCancelled() {
    document.querySelectorAll('.perm:not(.done)').forEach((box) => {
      const b = box.querySelector('.perm-btns');
      if (b) b.remove();
      box.classList.add('done', 'no');
      box.appendChild(el('div', 'perm-r', 'cancelado'));
    });
    renderWorking();
  }

  function ensureTurnFooter(targetTurn) {
    if (!targetTurn) return null;
    let footer = targetTurn.querySelector(':scope > .turn-footer');
    if (!footer) {
      footer = el('div', 'turn-footer');
      targetTurn.appendChild(footer);
    }
    return footer;
  }

  function attachCheckpoint(id, files) {
    const target = turn || lastTurnEl;
    if (!target || id == null) return;
    const footer = ensureTurnFooter(target);
    if (!footer) return;
    if (footer._reviewId !== String(id)) {
      const review = el('button', 'btn small');
      review.type = 'button';
      review.textContent = 'Ver alterações';
      review.addEventListener('click', () => post({ type: 'reviewChanges', id }));
      footer.prepend(review);
      footer._reviewId = String(id);
    }
    const list = Array.isArray(files) ? files : [];
    const count = list.length;
    if (Array.isArray(files) && !count) return;
    const label = count ? `Desfazer turno (${count} ${count === 1 ? 'arq.' : 'arqs.'})` : 'Desfazer turno';
    let btn = checkpointBtns.get(String(id));
    if (!btn) {
      btn = el('button', 'btn small undo-btn');
      btn.type = 'button';
      btn.dataset.checkpointId = String(id);
      btn.dataset.label = label;
      btn.textContent = label;
      btn.title = count ? 'Arquivos: ' + list.map((f) => basename(f)).join(', ') : 'Desfazer alterações deste turno';
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        if (!btn.classList.contains('confirm')) {
          btn.classList.add('confirm');
          btn.textContent = 'Clique de novo para desfazer';
          btn.setAttribute('aria-live', 'polite');
          clearTimeout(btn._confirmTimer);
          btn._confirmTimer = setTimeout(() => {
            btn.classList.remove('confirm');
            if (!btn.disabled) btn.textContent = btn.dataset.label || 'Desfazer turno';
          }, 4000);
          return;
        }
        clearTimeout(btn._confirmTimer);
        btn.classList.remove('confirm');
        btn.disabled = true;
        btn.textContent = 'Desfazendo…';
        post({ type: 'undoTurn', id });
      });
      checkpointBtns.set(String(id), btn);
      footer.appendChild(btn);
    } else {
      btn.dataset.label = label;
      if (!btn.disabled && !btn.classList.contains('confirm')) btn.textContent = label;
      btn.title = count ? 'Arquivos: ' + list.map((f) => basename(f)).join(', ') : 'Desfazer alterações deste turno';
    }
    scroll();
  }

  // "Arquivos alterados": o que o turno mudou, com diff e desfazer por arquivo
  const ACTION_MARK = { created: ['+', 'novo'], deleted: ['−', 'apagado'], modified: ['~', 'alterado'] };
  const changeRows = new Map();
  function renderChanges(target, id, changes) {
    if (target._changes) return;
    target._changes = true;
    const box = el('details', 'changes');
    box.open = changes.length <= 6;
    const sum = el('summary', 'changes-h', `Arquivos alterados (${changes.length})`);
    box.appendChild(sum);
    changes.forEach((c) => {
      const [mark, word] = ACTION_MARK[c.action] || ['~', 'alterado'];
      const row = el('div', 'chg chg-' + (c.action || 'modified'));
      row.innerHTML =
        `<span class="chg-mark" title="${esc(word)}">${mark}</span><span class="chg-path" title="${esc(c.path)}">${esc(c.path)}</span>` +
        (typeof c.lines === 'number' ? `<span class="chg-lines">${c.lines} ${c.lines === 1 ? 'linha' : 'linhas'}</span>` : '');
      const diff = el('button', 'linkbtn chg-btn', 'diff');
      diff.type = 'button';
      diff.title = 'Ver antes e depois no editor';
      diff.addEventListener('click', () => post({ type: 'fileDiff', id, path: c.path }));
      row.appendChild(diff);
      if (c.canUndo !== false) {
        const undo = el('button', 'linkbtn chg-btn', 'desfazer');
        undo.type = 'button';
        undo.title = c.action === 'created' ? 'Apagar este arquivo novo' : 'Voltar este arquivo como estava antes do turno';
        undo.addEventListener('click', () => {
          if (undo.disabled === true) return;
          if (!undo.classList.contains('confirm')) {
            undo.classList.add('confirm');
            undo.textContent = 'confirmar?';
            setTimeout(() => {
              if (undo.disabled !== true) {
                undo.classList.remove('confirm');
                undo.textContent = 'desfazer';
              }
            }, 4000);
            return;
          }
          undo.disabled = true;
          undo.textContent = 'desfazendo…';
          post({ type: 'undoFile', id, path: c.path });
        });
        row.appendChild(undo);
        changeRows.set(`${id}|${c.path}`, { row, undo });
      }
      box.appendChild(row);
    });
    const footer = target.querySelector(':scope > .turn-footer');
    if (footer) target.insertBefore(box, footer);
    else target.appendChild(box);
  }

  function handleUndoFileResult(m) {
    const r = changeRows.get(`${m.id}|${m.path}`);
    if (!r) return;
    if (m.ok) {
      r.row.classList.add('undone');
      r.undo.textContent = 'desfeito';
      r.undo.disabled = true;
    } else {
      r.undo.disabled = false;
      r.undo.classList.remove('confirm');
      r.undo.textContent = 'desfazer';
      setBanner(m.message || 'Não foi possível desfazer o arquivo.', 'error');
    }
  }

  // "O que entrou neste pedido": regras, memórias e skills que a IA recebeu
  function renderAudit(target, a) {
    const rules = Array.isArray(a.rules) ? a.rules : [];
    const mems = Array.isArray(a.memories) ? a.memories : [];
    const skills = Array.isArray(a.skills) ? a.skills : [];
    if (!rules.length && !mems.length && !skills.length) return;
    const footer = ensureTurnFooter(target);
    if (!footer || footer._audit) return;
    footer._audit = true;
    const n = (k, one, many) => (k ? `${k} ${k === 1 ? one : many}` : '');
    const box = el('details', 'audit');
    box.appendChild(el('summary', 'audit-h', esc([n(rules.length, 'regra', 'regras'), n(mems.length, 'memória', 'memórias'), n(skills.length, 'skill', 'skills')].filter(Boolean).join(' · '))));
    const sec = (title, list) => {
      if (!list.length) return;
      box.appendChild(el('div', 'audit-t', esc(title)));
      const ul = el('ul', 'audit-l');
      list.forEach((x) => ul.appendChild(el('li', '', esc(x))));
      box.appendChild(ul);
    };
    sec('Regras que valeram', rules);
    sec('Memórias usadas', mems);
    sec('Skills oferecidas', skills);
    box.title = 'O que a IA recebeu junto com o seu pedido. Regras e skills se mudam em Configurações.';
    footer.appendChild(box);
  }

  // Economia do turno: agentes baratos no lugar do orquestrador, ou a porta respondendo sozinha
  let orchCostSum = 0;
  let orchCostN = 0;
  const usd = (v) => 'US$ ' + v.toFixed(v < 0.01 ? 4 : 2).replace('.', ',');
  function renderSavings(target, m) {
    let text = '';
    let tip = '';
    if (m.engine === 'gate') {
      if (m.stopReason !== 'end_turn') return;
      const avg = orchCostN ? orchCostSum / orchCostN : 0;
      text = m.gateClarification ? 'A porta de entrada pediu um esclarecimento' :
        'A porta de entrada respondeu. O orquestrador não foi chamado' + (avg ? ` (economia ≈ ${usd(avg)})` : '');
      tip = avg && !m.gateClarification ? 'Estimativa do custo médio dos pedidos que o orquestrador respondeu nesta conversa.' : '';
    } else {
      const u = m.usage || {};
      if (Number(u.costUsd) > 0) {
        orchCostSum += Number(u.costUsd);
        orchCostN++;
      }
      const s = U.turnSavings ? U.turnSavings(m.usage, m.agents) : null;
      if (!s) return;
      if (s.savedUsd != null && s.savedUsd >= 0.001) text = `Economia ≈ ${usd(s.savedUsd)}: ${fmt(s.tokens)} tokens feitos por agentes mais baratos`;
      else if (s.savedUsd == null) text = `${fmt(s.tokens)} tokens feitos por agentes, fora do orquestrador`;
      else return;
      tip =
        'Estimativa pelo custo por token do orquestrador neste turno.' +
        (s.otherQuota ? ` ${fmt(s.otherQuota)} tokens saíram de outra cota (Gemini ou GPT pela assinatura).` : '');
    }
    const footer = ensureTurnFooter(target);
    if (!footer || footer._savings) return;
    footer._savings = true;
    const el2 = el('div', 'turn-save', esc(text));
    if (tip) el2.title = tip;
    footer.appendChild(el2);
  }

  function handleUndoResult(m) {
    const btn = checkpointBtns.get(String(m.id));
    if (m.ok) {
      if (btn) {
        btn.disabled = true;
        btn.classList.add('done-ok');
        btn.textContent = 'Turno desfeito';
      }
      changeRows.forEach((r, k) => {
        if (k.startsWith(String(m.id) + '|')) handleUndoFileResult({ id: m.id, path: k.slice(String(m.id).length + 1), ok: true });
      });
      if (m.message) setBanner(m.message, 'info');
    } else {
      if (btn) {
        btn.disabled = false;
        btn.textContent = btn.dataset.label || 'Desfazer turno';
      }
      setBanner(m.message || 'Não foi possível desfazer o turno.', 'error');
    }
  }

  function renderLearnSuggestion(m) {
    if (!m || !m.text) return;
    const target = turn || lastTurnEl || msgs;
    const tags = Array.isArray(m.tags) ? m.tags : [];
    const learnId = String(++learnSeq);
    const chip = el('div', 'learn-chip');
    chip.dataset.learnId = learnId;
    const kindLabel = m.kind ? `<span class="learn-kind">${esc(m.kind)}</span>` : '';
    const tagsHtml = tags.length ? `<div class="learn-tags">${tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : '';
    chip.innerHTML =
      `<div class="learn-head"><b>Sugestão de aprendizado</b>${kindLabel}</div>` +
      `<div class="learn-text">${esc(m.text)}</div>` +
      tagsHtml +
      '<div class="learn-acts">' +
      '<button type="button" class="btn small primary" data-learn="memory">Salvar memória</button>' +
      '<button type="button" class="btn small" data-learn="rule">Salvar regra</button>' +
      '<button type="button" class="btn small" data-learn="ignore">Ignorar</button>' +
      '</div>';
    chip.addEventListener('click', (e) => {
      const b = e.target.closest('[data-learn]');
      if (!b || b.disabled) return;
      const mode = b.dataset.learn;
      if (mode === 'ignore') {
        learnChips.delete(learnId);
        if (lastLearnChip === chip) lastLearnChip = null;
        chip.remove();
        return;
      }
      chip.querySelectorAll('button[data-learn]').forEach((btn) => (btn.disabled = true));
      let st = chip.querySelector('.learn-status');
      if (!st) {
        st = el('div', 'learn-status muted');
        chip.appendChild(st);
      }
      st.className = 'learn-status muted';
      st.textContent = mode === 'memory' ? 'Salvando na memória…' : 'Validando e salvando regra…';
      learnChips.set(learnId, chip);
      lastLearnChip = chip;
      post({ type: 'acceptLearning', id: learnId, mode, text: m.text, tags });
    });
    if (target === msgs) add(chip);
    else {
      target.appendChild(chip);
      scroll();
    }
  }

  function handleLearningResult(m) {
    const key = m && m.id != null ? String(m.id) : '';
    const chip = (key && learnChips.get(key)) || lastLearnChip;
    if (!chip || !chip.isConnected) return;
    if (m.ok) {
      if (key) learnChips.delete(key);
      if (lastLearnChip === chip) lastLearnChip = null;
      chip.innerHTML = `<div class="learn-done">${esc(m.message || 'Salvo com sucesso.')}</div>`;
    } else {
      chip.querySelectorAll('button[data-learn]').forEach((btn) => (btn.disabled = false));
      let st = chip.querySelector('.learn-status');
      if (!st) {
        st = el('div', 'learn-status learn-done err');
        chip.appendChild(st);
      } else {
        st.className = 'learn-status learn-done err';
      }
      st.textContent = m.message || 'Não foi possível salvar.';
    }
    scroll();
  }

  function renderVerifyStatus(m) {
    if (!m || !m.status) return;
    const target = turn || lastTurnEl || ensureTurn();
    const labels = {
      running: 'Executando verificações…',
      passed: '✓ Verificação passou',
      failed: '✕ O comando de verificação falhou',
      timeout: 'Tempo da verificação esgotado',
      unavailable: 'Comando de verificação indisponível',
      cancelled: 'Verificação interrompida',
      skipped: 'Verificação pulada',
    };
    const safeSt = Object.hasOwn(labels, m.status) ? m.status : 'running';
    verificationActive = safeSt === 'running';
    let pill = target.querySelector(':scope > .verify-pill');
    let wasOpen = false;
    if (pill) {
      const prevDet = pill.querySelector('.verify-details');
      wasOpen = Boolean(prevDet && prevDet.open);
    } else {
      pill = el('div', 'verify-pill');
      const footer = target.querySelector(':scope > .turn-footer');
      if (footer) target.insertBefore(pill, footer);
      else target.appendChild(pill);
    }
    pill.className = 'verify-pill st-' + safeSt;
    const label = labels[safeSt];
    const cmds = Array.isArray(m.commands) ? m.commands.filter(Boolean).join(' && ') : String(m.commands || '').trim();
    const out = String(m.output || '').trim();
    let h = `<div class="verify-head"><span class="dot"></span><span class="verify-badge">${esc(label)}</span></div>`;
    if (cmds) h += `<div class="verify-cmds" title="${esc(cmds)}">${esc(cmds)}</div>`;
    if (out) {
      const openAttr = wasOpen || ['failed', 'timeout', 'unavailable'].includes(safeSt) ? ' open' : '';
      h += `<details class="verify-details"${openAttr}><summary>Detalhes da verificação</summary><pre class="verify-out">${esc(truncate(out, 4000))}</pre></details>`;
    }
    pill.innerHTML = h;
    renderWorking();
    scroll();
  }

  function endTurn(m) {
    const stopReason = m.stopReason;
    lastStop = stopReason || 'end_turn';
    closeThought();
    // parado, com erro ou no limite: o que estava rodando não termina mais
    if (turn && stopReason && stopReason !== 'end_turn') closeOpenTools(turn);
    const NOTE = { cancelled: 'Interrompido.', max_tokens: 'Parou no limite de tokens.', max_turn_requests: 'Parou no limite de passos.', refusal: 'O modelo recusou o pedido.' };
    if (turn && NOTE[stopReason]) turn.appendChild(el('div', 'note', esc(NOTE[stopReason])));
    if (turn && turn._flow) {
      const f = turn._flow;
      if (!flowMgr.agentCount(f) && !f.gated) {
        flowMgr.removeFlow(f);
        turn._flow = null;
      } else if (!m.agentsSettled && flowMgr.runningCount(f) && (!stopReason || stopReason === 'end_turn')) {
        flowMgr.setWaiting(f, flowMgr.runningCount(f));
        pendingTurn = turn;
      } else {
        flowMgr.finishFlow(f, stopReason, m.usage && m.usage.durationMs, m.agentsSettled);
      }
    }
    const accounted = U.usageWithAgents ? U.usageWithAgents(m.usage, m.agents) : m.usage;
    if (turn) renderSavings(turn, m);
    if (accounted) {
      addUsage(accounted);
      if (turn) {
        const u = accounted;
        const inTotal = (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
        const parts = [m.model || orchLabel, fmtDur(u.durationMs), `${fmt(inTotal)} entrada`, `${fmt(u.output)} saída`];
        if (inTotal && u.cacheRead) parts.push(`${Math.round((u.cacheRead / inTotal) * 100)}% do cache`);
        if (u.costUsd) parts.push('US$ ' + u.costUsd.toFixed(4).replace('.', ','));
        // o que os agentes das pontes (ask_*) gastaram neste turno
        if (m.agents && typeof m.agents === 'object') {
          const ag = Object.values(m.agents).reduce((t, a) => t + (Number(a && a.tokens) || 0), 0);
          if (ag) parts.push(`inclui agentes: ${fmt(ag)} tokens`);
        }
        const footer = ensureTurnFooter(turn);
        const meta = el('div', 'turn-meta', esc(parts.filter(Boolean).join(' · ')));
        meta.setAttribute('tabindex', '0');
        meta.setAttribute('role', 'button');
        meta.title = 'Gasto deste turno, somando orquestrador e agentes. Clique para ver o uso completo.';
        meta.addEventListener('click', () => openPop(usagePop));
        meta.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openPop(usagePop);
          }
        });
        footer.insertBefore(meta, footer.firstChild);
      }
    }
    if (m.checkpoint && m.checkpoint.id != null) {
      attachCheckpoint(m.checkpoint.id, m.checkpoint.files);
      if (Array.isArray(m.checkpoint.changes) && m.checkpoint.changes.length && turn) renderChanges(turn, m.checkpoint.id, m.checkpoint.changes);
    }
    if (m.audit && turn) renderAudit(turn, m.audit);
    if (turn) {
      lastTurnEl = turn;
      turn.classList.add('turn-done');
    }
    turn = cur = null;
    scroll();
  }

  function addUsage(u) {
    const t = usage.totals;
    ['input', 'output', 'cacheRead', 'cacheWrite', 'thought', 'durationMs'].forEach((k) => (t[k] += u[k] || 0));
    if (u.costUsd != null) {
      t.costUsd += u.costUsd;
      t.hasCost = true;
    }
    if (u.costIncomplete) t.costIncomplete = true;
    t.turns++;
    Object.entries(u.byModel || {}).forEach(([k, v]) => {
      const mm = t.byModel[k] || (t.byModel[k] = { tokens: 0, costUsd: 0 });
      mm.tokens += v.tokens || 0;
      mm.costUsd += v.costUsd || 0;
    });
    usage.last = u;
    renderUsage();
  }

  function ring(p, fill = p) {
    const safe = U.clamp01(p);
    const r = 6;
    const c = 2 * Math.PI * r;
    return (
      `<svg class="ring" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="${r}" class="ring-bg"/>` +
      `<circle cx="8" cy="8" r="${r}" class="ring-fg${safe > 0.8 ? ' warn' : ''}" stroke-dasharray="${c.toFixed(2)}" stroke-dashoffset="${(c * (1 - U.clamp01(fill))).toFixed(2)}" transform="rotate(-90 8 8)"/></svg>`
    );
  }

  const LIMIT_NAME = { five_hour: 'Janela de 5 horas', seven_day: 'Semana', seven_day_opus: 'Semana (Opus)', seven_day_sonnet: 'Semana (Sonnet)' };

  function resetText(sec) {
    if (!sec) return '';
    const d = new Date(sec * 1000);
    const now = new Date();
    const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    if (d.toDateString() === now.toDateString()) return `zera às ${hm}`;
    return `zera ${d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' })} ${hm}`;
  }

  function limitWindows() {
    const live = usage.limits || {};
    const base = (usage.subs.claude && usage.subs.claude.windows) || [];
    const list = base.map((w) => {
      const l = w.key && live[w.key];
      return l && l.utilization != null ? { ...w, utilization: l.utilization, resetsAt: l.resetsAt } : w;
    });
    Object.entries(live).forEach(([k, v]) => {
      if (v && v.utilization != null && !list.some((w) => w.key === k)) list.push({ key: k, label: LIMIT_NAME[k] || k, utilization: v.utilization, resetsAt: v.resetsAt });
    });
    return list;
  }

  function geminiGroup(key) {
    const g = usage.subs.gemini;
    if (!g || !Array.isArray(g.groups) || !g.groups.length) return null;
    return (key === 'gemini' ? g.groups.find((x) => /gemini/i.test(x.name)) : g.groups.find((x) => !/gemini/i.test(x.name))) || g.groups[0];
  }

  // de qual cota é a resposta da vez: a do orquestrador ou, no modo unificado, a da IA que
  // respondeu por último (antes o anel mostrava sempre a janela do Claude)
  function activeQuotaKey() {
    const key = orchestrator ? quotaOfValue(orchestrator) : '';
    return key === 'unified' ? lastEngineQuota : key;
  }

  function currentFive() {
    const key = activeQuotaKey();
    let wins = [];
    if (key === 'gemini' || key === 'agy3p') {
      const g = geminiGroup(key);
      wins = g && Array.isArray(g.windows) ? g.windows : [];
    } else if (key === 'gpt') wins = (usage.subs.gpt && usage.subs.gpt.windows) || [];
    else if (key === 'claude') wins = limitWindows();
    const w = wins.find((x) => x.key === 'five_hour');
    return w ? { ...w, quota: key } : null;
  }

  function renderUsage() {
    const pct = usage.ctx && usage.ctx.size ? usage.ctx.used / usage.ctx.size : 0;
    const anyConnected = providers.some((p) => p.status === 'connected');
    const fiveRaw = currentFive();
    const five = fiveRaw && Number.isFinite(Number(fiveRaw.utilization)) ? fiveRaw : null;
    if (!anyConnected && !usage.ctx && !usage.totals.turns) {
      usageEl.hidden = true;
      usagePop.hidden = true;
      return;
    }
    usageEl.hidden = false;
    const fiveDisplay = five ? U.quotaDisplay(five.utilization, five.quota) : null;
    let html = fiveDisplay ? ring(fiveDisplay.used, fiveDisplay.fill) : ring(pct);
    if (usage.ctx) html += `<span title="Contexto da conversa">${Math.round(pct * 100)}%</span>`;
    const activeKey = activeQuotaKey();
    const curQ = activeKey ? quotas.find((q) => q.key === activeKey) || null : null;
    const out = !!(curQ && curQ.exhausted);
    const fiveName = five ? QUOTA_LABEL[five.quota] || '' : '';
    if (out) html += `<span class="lim warn" title="${esc(curQ.name || 'Esta IA')} está sem cota${curQ.untilText ? ', volta ' + esc(curQ.untilText) : ''}">sem cota</span>`;
    else if (fiveDisplay) html += `<span class="lim${fiveDisplay.used > 0.8 ? ' warn' : ''}" title="Janela de 5h${fiveName ? ' do ' + esc(fiveName) : ' da assinatura'} · ${esc(fiveDisplay.detailText)}">${fiveName ? esc(fiveName) + ' ' : ''}5h ${esc(fiveDisplay.shortText)}</span>`;
    if (!usage.ctx && !five && !out) html += '<span>Uso</span>';
    usageEl.innerHTML = html;
    usageEl.title = 'Uso: contexto, limites da assinatura e tokens. Clique para detalhes.';
    usageEl.setAttribute('aria-label', 'Uso e limites' + (usage.ctx ? `, contexto em ${Math.round(pct * 100)}%` : '') + (out ? ', orquestrador sem cota' : ''));
    if (!usagePop.hidden) renderUsagePop();
  }

  function agoText(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return 'agora';
    if (s < 3600) return `há ${Math.round(s / 60)} min`;
    return `há ${Math.round(s / 3600)} h`;
  }

  function insightsText(t) {
    return t
      .replace(/^Last 24h/gm, 'Últimas 24h')
      .replace(/^Last 7d/gm, 'Últimos 7 dias')
      .replace(/(\d+) requests/g, '$1 pedidos')
      .replace(/(\d+) sessions/g, '$1 sessões')
      .replace(/Top skills:/g, 'Skills que mais gastam:')
      .replace(/Top subagents:/g, 'Subagentes que mais gastam:')
      .replace(/Top MCP servers:/g, 'MCPs que mais gastam:');
  }

  function setWidths(root) {
    root.querySelectorAll('[data-w]').forEach((e) => {
      const w = Number(e.dataset.w);
      e.style.width = (Number.isFinite(w) ? Math.min(100, Math.max(0, w)) : 0) + '%';
    });
  }

  function bar(p, fill = p) {
    const safe = U.clamp01(p);
    const cls = safe > 0.8 ? ' warn' : safe > 0.5 ? ' mid' : '';
    return `<div class="ubar"><div class="ubar-fill${cls}" data-w="${(U.clamp01(fill) * 100).toFixed(1)}"></div></div>`;
  }

  function renderUsagePop() {
    const t = usage.totals;
    let h = '<div class="pk-head">Uso</div>';
    if (usage.ctx && usage.ctx.size) {
      const p = usage.ctx.used / usage.ctx.size;
      h +=
        `<div class="us-sec"><div class="us-row"><b>Contexto da conversa</b><span>${fmt(usage.ctx.used)} de ${fmt(usage.ctx.size)} (${Math.round(p * 100)}%)</span></div>${bar(p)}` +
        '<div class="us-hint">Quanto da memória do orquestrador está ocupada. Perto do limite ele resume a conversa.</div></div>';
    }
    const lims = limitWindows();
    const claudeOn = providers.some((p) => p.id === 'claude' && p.status === 'connected');
    const winRow = (w, provider) => {
      const display = U.quotaDisplay(w.utilization, provider);
      const reset = w.resetsAt ? resetText(w.resetsAt) : w.resets ? 'zera ' + w.resets : '';
      return `<div class="us-row"><span>${esc(w.label)}</span><span>${esc(display.detailText)}${reset ? ' · ' + esc(reset) : ''}</span></div>${bar(display.used, display.fill)}`;
    };
    const head = (title, id) => {
      const sub = usage.subs[id];
      const when = usage.loading.includes(id) ? 'atualizando…' : sub ? agoText(sub.at) : '';
      return `<div class="us-row"><b>${title}</b><span><button type="button" class="linkbtn" data-act="refreshUsage">atualizar</button>${when ? ' · ' + esc(when) : ''}</span></div>`;
    };
    const quotaAlert = (keys) =>
      quotas
        .filter((q) => q && keys.includes(q.key) && q.exhausted)
        .map((q) => {
          const auto = !!(limitsCfg && limitsCfg.autoSwitch);
          const tip = auto ? 'A troca automática manda os pedidos para outra IA com cota.' : 'Escolha outro orquestrador ou ligue a troca automática em Configurações, aba Limites.';
          return `<div class="us-alert" role="status"><b>${esc(q.name || 'IA')} sem cota</b>${q.untilText ? ', volta ' + esc(q.untilText) : ''}. ${esc(tip)}</div>`;
        })
        .join('');
    if (lims.length || claudeOn) {
      h += '<div class="us-sec">' + head(`Assinatura do Claude${usage.plans.claude ? ' (' + esc(usage.plans.claude) + ')' : ''}`, 'claude');
      h += quotaAlert(['claude']);
      lims.forEach((w) => (h += winRow(w)));
      if (!lims.length) h += `<div class="us-hint">${usage.loading.includes('claude') ? 'Lendo o uso da assinatura…' : 'Ainda sem dados de limite.'}</div>`;
      const sub = usage.subs.claude;
      if (sub && sub.insights) {
        h += `<details class="us-ins"><summary>De onde vem o seu uso</summary><pre>${esc(insightsText(sub.insights))}</pre><div class="us-hint">Dados do próprio Claude Code, somando todas as sessões deste computador.</div></details>`;
      }
      h += '</div>';
    }
    const gem = usage.subs.gemini;
    const gemOn = providers.some((p) => p.id === 'gemini' && p.status === 'connected');
    if (gem || gemOn) {
      h += '<div class="us-sec">' + head(`Assinatura do Antigravity${usage.plans.gemini ? ' (' + esc(usage.plans.gemini) + ')' : ''}`, 'gemini');
      h += quotaAlert(['gemini', 'agy3p']);
      ((gem && gem.groups) || []).forEach((g) => {
        h += `<div class="us-sub" title="${esc(g.models)}">${esc(g.name)}</div>`;
        (g.windows || []).forEach((w) => (h += winRow(w)));
      });
      if (!gem) h += `<div class="us-hint">${usage.loading.includes('gemini') ? 'Lendo o uso da assinatura…' : 'Ainda sem dados de limite.'}</div>`;
      else h += '<div class="us-hint">Dentro de cada grupo os modelos dividem o mesmo limite. Tarefas curtas e modelos mais leves fazem o limite durar mais.</div>';
      h += '</div>';
    }
    const gpt = usage.subs.gpt;
    const gptOn = providers.some((p) => p.id === 'gpt' && p.status === 'connected');
    if (gpt || gptOn || quotaAlert(['gpt'])) {
      h += '<div class="us-sec">' + head(`Assinatura do ChatGPT${gpt && gpt.plan ? ' (' + esc(gpt.plan) + ')' : ''}`, 'gpt');
      h += quotaAlert(['gpt']);
      const gw = (gpt && gpt.windows) || [];
      gw.forEach((w) => (h += winRow(w, 'gpt')));
      ((gpt && gpt.buckets) || []).forEach((b) => {
        h += `<div class="us-sub">${esc(b.name)}</div>`;
        (b.windows || []).forEach((w) => (h += winRow(w, 'gpt')));
      });
      if (!gw.length) h += `<div class="us-hint">${usage.loading.includes('gpt') ? 'Lendo o uso da assinatura…' : 'Ainda sem dados de limite.'}</div>`;
      else h += '<div class="us-hint">Limites da sua conta do ChatGPT no Codex. Somam tudo que usa essa conta: o Apotheosys, o Codex no terminal e o app.</div>';
      h += '</div>';
    }
    if (t.turns) {
      const inTotal = t.input + t.cacheRead + t.cacheWrite;
      const cell = (label, v, hint) => `<div class="us-cell" title="${esc(hint)}"><span>${esc(label)}</span><b>${fmt(v)}</b></div>`;
      h +=
        `<div class="us-sec"><div class="us-row"><b>Esta conversa</b><span>${t.turns} ${t.turns === 1 ? 'turno' : 'turnos'} · ${fmtDur(t.durationMs)}</span></div><div class="us-grid">` +
        cell('Entrada', inTotal, 'Tudo que os modelos leram: mensagens, arquivos, prompt de sistema') +
        cell('Do cache', t.cacheRead, 'Parte da entrada reaproveitada do cache (bem mais barata)') +
        cell('Gravado no cache', t.cacheWrite, 'Entrada nova guardada no cache para os próximos turnos') +
        cell('Saída', t.output, 'Texto e chamadas de ferramenta que os modelos escreveram') +
        cell('Raciocínio', t.thought, 'Tokens de pensamento (já contam na saída)') +
        '</div>';
      if (t.hasCost && t.costUsd) h += `<div class="us-row"><span>Custo equivalente na API</span><b>US$ ${t.costUsd.toFixed(4).replace('.', ',')}</b></div><div class="us-hint">Sua assinatura cobre. Serve de régua do peso de cada pedido.</div>`;
      const models = Object.entries(t.byModel).sort((a, b) => b[1].tokens - a[1].tokens);
      if (t.costIncomplete) h += '<div class="us-hint">Custo parcial: alguns agentes não informaram estimativa em dólares.</div>';
      if (models.length) {
        const max = models[0][1].tokens || 1;
        h += '<div class="us-sub">Por modelo</div>';
        models.forEach(([name, v]) => {
          h += `<div class="us-row"><span>${esc(name)}</span><span>${fmt(v.tokens)}${v.costUsd ? ' · US$ ' + v.costUsd.toFixed(4).replace('.', ',') : ''}</span></div>${bar(v.tokens / max).replace('ubar-fill', 'ubar-fill model')}`;
        });
      }
      h += '</div>';
    }
    const spend = Array.isArray(usage.spend) ? usage.spend : [];
    if (spend.length) {
      const max = spend[0].tokens || 1;
      h += '<div class="us-sec"><div class="us-row"><b>Gasto por conversa</b><span>últimos 7 dias</span></div>';
      spend.forEach((c) => {
        const per = Object.entries(c.byEngine || {})
          .sort((a, b) => b[1].tokens - a[1].tokens)
          .map(([k, v]) => `${ENGINE_LABEL[k] || k} ${fmt(v.tokens)}`)
          .join(' · ');
        const turns = Number(c.turns) || 0;
        const cached = Math.min(Number(c.cacheRead) || 0, c.tokens);
        const fresh = c.tokens - cached;
        h += `<div class="us-row" title="${esc(per)}"><span class="us-conv">${esc(c.title)}${c.current ? ' <i>(atual)</i>' : ''}</span><span>${fmt(c.tokens)}</span></div>`;
        h += bar(c.tokens / max).replace('ubar-fill', 'ubar-fill model');
        h += `<div class="us-hint">${esc(c.when)} · ${turns} ${turns === 1 ? 'turno' : 'turnos'}${cached ? ` · ${fmt(fresh)} novos, ${Math.round((cached / c.tokens) * 100)}% do cache` : ''}${per ? ' · ' + esc(per) : ''}</div>`;
      });
      h += '<div class="us-hint">Tokens processados (entrada, cache e saída). O que vem do cache sai bem mais barato na cota: o que pesa é a parte "novos". Conversa longa reprocessa o histórico a cada pedido: compactar ou abrir uma nova ajuda a cota durar.</div></div>';
    }
    if (!usage.ctx && !lims.length && !t.turns && !spend.length) h += '<div class="us-hint">Mande a primeira mensagem para ver o uso.</div>';
    const insOpen = usagePop.querySelector('.us-ins[open]');
    usagePop.innerHTML = h;
    if (insOpen) {
      const d = usagePop.querySelector('.us-ins');
      if (d) d.open = true;
    }
    setWidths(usagePop);
  }

  usagePop.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act="refreshUsage"]');
    if (b) post({ type: 'refreshUsage', force: true });
  });

  function renderContextBadge() {
    if (!ctxAuditBtn) return;
    if (!contextStats) {
      ctxAuditBtn.hidden = true;
      if (auditPop) auditPop.hidden = true;
      return;
    }
    const rawPct = contextStats.percent != null
      ? Number(contextStats.percent)
      : contextStats.maxChars
      ? (Number(contextStats.chars || 0) / Number(contextStats.maxChars)) * 100
      : 0;
    const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, Math.round(rawPct))) : 0;
    ctxAuditBtn.hidden = false;
    ctxAuditBtn.textContent = `Ctx ${pct}%`;
    ctxAuditBtn.classList.toggle('warn', pct >= 75 && pct < 90);
    ctxAuditBtn.classList.toggle('danger', pct >= 90);
    ctxAuditBtn.title = `Contexto: ${pct}% usado. Clique para auditar o último turno ou compactar.`;
    if (auditPop && !auditPop.hidden) renderAuditPop();
  }

  function auditItemsHtml(title, data) {
    if (data == null) return '';
    if (typeof data === 'number') {
      return `<div class="us-row"><span>${esc(title)}</span><span>${data}</span></div>`;
    }
    if (!Array.isArray(data)) return '';
    if (!data.length) {
      return `<div class="us-row"><span>${esc(title)}</span><span>0</span></div>`;
    }
    const listHtml = data
      .map((item) => {
        const label = typeof item === 'string' ? item : item && (item.text || item.name || item.title || item.id) || '';
        return `<li class="audit-item">${esc(label)}</li>`;
      })
      .join('');
    return `<details class="audit-group" data-group="${esc(title)}"><summary><span>${esc(title)}</span><span class="audit-cnt">${data.length}</span></summary><ul class="audit-list">${listHtml}</ul></details>`;
  }

  function renderAuditPop() {
    if (!auditPop) return;
    const openGroups = new Set([...auditPop.querySelectorAll('details.audit-group[open]')].map((d) => d.dataset.group).filter(Boolean));
    if (!contextStats) {
      auditPop.innerHTML = '<div class="pk-head">Auditoria de contexto</div><div class="us-hint">Sem dados de contexto ainda.</div>';
      return;
    }
    const m = contextStats;
    const chars = Number(m.chars) || 0;
    const maxChars = Number(m.maxChars) || 0;
    const rawPct = m.percent != null ? Number(m.percent) : maxChars ? (chars / maxChars) * 100 : 0;
    const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, Math.round(rawPct))) : 0;
    const audit = m.turnAudit && typeof m.turnAudit === 'object' ? m.turnAudit : {};
    const rulesData = audit.rules !== undefined ? audit.rules : m.rules;
    const memData = audit.memories !== undefined ? audit.memories : m.memories;
    const skillsData = audit.skills !== undefined ? audit.skills : m.skills;

    let h =
      '<div class="audit-head"><b>Contexto e auditoria</b><button type="button" class="x" data-act="closeAudit" title="Fechar" aria-label="Fechar auditoria">×</button></div>' +
      `<div class="us-sec"><div class="us-row"><b>Orçamento de contexto</b><span>${maxChars ? `${fmt(chars)} de ${fmt(maxChars)} (${pct}%)` : `${pct}%`}</span></div>${bar(pct / 100)}` +
      '<div class="audit-actions"><button type="button" class="btn small primary" data-act="compact">Compactar conversa</button></div></div>' +
      '<div class="us-sec"><div class="us-sub">Injetado no último turno</div>' +
      auditItemsHtml('Regras', rulesData) +
      auditItemsHtml('Memórias', memData) +
      auditItemsHtml('Skills', skillsData);
    if (audit.summary) h += `<div class="us-hint">${esc(audit.summary)}</div>`;
    if (audit.index) h += `<div class="us-hint">Índice do projeto: ${esc(audit.index)}</div>`;
    h += '</div>';

    auditPop.innerHTML = h;
    if (openGroups.size) {
      auditPop.querySelectorAll('details.audit-group').forEach((d) => {
        if (openGroups.has(d.dataset.group)) d.open = true;
      });
    }
    setWidths(auditPop);
  }

  if (auditPop) {
    auditPop.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      if (b.dataset.act === 'closeAudit') {
        closeAllPops(true);
      } else if (b.dataset.act === 'compact') {
        closeAllPops(false);
        post({ type: 'compact' });
      }
    });
  }

  if (ctxAuditBtn) {
    ctxAuditBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePop(auditPop);
    });
  }

  function renderQueue() {
    if (!queueBar) return;
    if (!queue.length) {
      queueBar.hidden = true;
      queueBar.innerHTML = '';
      return;
    }
    queueBar.hidden = false;
    let h = `<div class="q-head"><b>Fila (${queue.length})</b><span>Os pedidos entram depois do turno atual</span></div>`;
    queue.forEach((item, i) => {
      const txt = typeof item === 'string' ? item : (item && item.text) || '';
      const attCount = item && Array.isArray(item.attachments) ? item.attachments.length : 0;
      const suffix = attCount ? ` (+${attCount} ${attCount === 1 ? 'img' : 'imgs'})` : '';
      h +=
        `<div class="q-item"><span class="q-text" title="${esc(txt)}">${esc(txt)}${esc(suffix)}</span>` +
        `<div class="q-acts"><button type="button" class="btn small" title="Interromper o turno atual e seguir este pedido" data-qact="steer" data-qi="${i}">Redirecionar agora</button>` +
        `<button type="button" class="x" data-qact="remove" data-qi="${i}" title="Remover" aria-label="Remover item da fila">×</button></div></div>`;
    });
    queueBar.innerHTML = h;
  }

  if (queueBar) {
    queueBar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-qact]');
      if (!b) return;
      const idx = Number(b.dataset.qi);
      if (!Number.isInteger(idx) || idx < 0 || idx >= queue.length) return;
      const item = queue[idx];
      const txt = typeof item === 'string' ? item : (item && item.text) || '';
      if (b.dataset.qact === 'steer') {
        post({ type: 'steer', id: item?.id, index: idx, text: txt });
      } else if (b.dataset.qact === 'remove') {
        post({ type: 'queueRemove', id: item?.id, index: idx });
      }
    });
  }

  function renderWorktrees() {
    if (!wtBar) return;
    if (!worktrees.length) {
      wtBar.hidden = true;
      wtBar.innerHTML = '';
      return;
    }
    wtBar.hidden = false;
    let h = `<div class="wt-head"><b>${worktrees.length} ${worktrees.length === 1 ? 'worktree ativo' : 'worktrees ativos'}</b></div>`;
    worktrees.forEach((w) => {
      const wid = esc(w.id);
      const name = w.branch || w.name || w.id || 'worktree';
      const meta = w.files != null ? ` (${Number(w.files)} ${Number(w.files) === 1 ? 'arq.' : 'arqs.'})` : '';
      h +=
        `<div class="wt-item"><span class="wt-name" title="${esc(w.path || name)}">${esc(name)}${esc(meta)}</span>` +
        `<div class="wt-acts"><button type="button" class="btn small" data-wtact="diff" data-wid="${wid}">Ver diff</button>` +
        `<button type="button" class="btn small primary" data-wtact="apply" data-wid="${wid}">Aplicar</button>` +
        `<button type="button" class="btn small" data-wtact="discard" data-wid="${wid}">Descartar</button></div></div>`;
    });
    wtBar.innerHTML = h;
  }

  if (wtBar) {
    wtBar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-wtact]');
      if (!b) return;
      post({ type: 'worktreeAction', action: b.dataset.wtact, id: b.dataset.wid });
    });
  }

  let quotas = [];
  const fbChip = $('fbChip');

  function quotaOfValue(v) {
    const [k, ...r] = String(v || '').split(':');
    if (k === 'claude') return 'claude';
    if (k === 'gpt') return 'gpt';
    if (k === 'unified') return 'unified';
    return /^gemini/i.test(r.join(':')) ? 'gemini' : 'agy3p';
  }

  function quotaFor(value) {
    return quotas.find((q) => q.key === quotaOfValue(value)) || null;
  }

  function renderFallback(fb) {
    fbChip.hidden = !fb;
    if (!fb) return;
    const from = String(fb.from || 'a IA principal');
    fbChip.textContent = `Usando reserva · ${from} volta ${fb.untilText || 'depois'}`;
    fbChip.title = `${from} atingiu o limite${fb.reason ? ' (' + fb.reason + ')' : ''}. O Apotheosys trocou sozinho para ${orchLabel || 'outra IA'}. Na próxima conversa nova ele volta para ${from} se o limite já tiver zerado. Clique para ver o uso.`;
    fbChip.setAttribute('aria-label', fbChip.title);
  }
  fbChip.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePop(usagePop);
  });

  function currentOrch() {
    return orchestrators.find((o) => o.value === orchestrator) || null;
  }

  function renderModelBtn() {
    const o = currentOrch();
    modelBtn.hidden = !o;
    if (!o) return;
    modelBtn.innerHTML =
      `<span class="eng-dot eng-${esc(String(o.value || '').split(':')[0])}"></span><span class="mb-name">${esc(o.name)}</span>` +
      (effort && o.efforts && o.efforts.length > 1 ? `<span class="mb-eff">${effortAuto ? 'Auto · ' : ''}${esc(EFF_LABEL[effort] || effort)}</span>` : '') +
      ICON_CHEVRON;
  }

  function renderModelLock() {
    const names = Object.entries(modelPolicy).filter(([, policy]) => policy?.enabled === true)
      .map(([id]) => modelCatalog.find(provider => provider.id === id)?.name || id);
    modelLockBtn.textContent = names.length ? 'Trava de IAs ativa' : 'Trava de IAs';
    modelLockBtn.classList.toggle('active', names.length > 0);
    modelLockBtn.title = names.length ? `Configurar a trava ativa em ${names.join(', ')}` : 'Configurar modelos e esforços permitidos';
  }

  function renderPicker() {
    const previousTop = picker.querySelector('.pk-list')?.scrollTop;
    const focused = document.activeElement && picker.contains(document.activeElement) ? document.activeElement : null;
    const previousFocus = focused?.id;
    const previousChoice = focused?.dataset.choice;
    const previousSources = picker.querySelector('.pk-sources')?.open;
    const filters = { sort: 'type', ...state.modelPicker };
    picker.innerHTML = '';
    const head = el('div', 'pk-toolbar', '<div class="pk-head">Escolha o orquestrador</div>');
    const controls = el('div', 'pk-controls');
    const list = el('div', 'pk-list');
    const groups = [...new Set(orchestrators.map(choice => choice.group))];
    if (!groups.includes(filters.group)) filters.group = '';
    const groupSelect = pickerSelect('pk-provider', 'Provedor', [['', 'Todos'], ...groups.map(group => [group, group])], filters.group);
    const effortSelect = pickerSelect('pk-level', 'Comparar esforço', [['', 'Todos'], ...ModelPicker.levels.map(level => [level, EFF_LABEL[level]])], filters.effort || '');
    const sortSelect = pickerSelect('pk-sort', 'Ordenar por', [['type', 'Tipo'], ['score', 'Maior nota'], ['name', 'Nome (A–Z)']], filters.sort);
    for (const [key, { field, select }] of [['group', groupSelect], ['effort', effortSelect], ['sort', sortSelect]]) {
      controls.appendChild(field);
      select.addEventListener('change', () => {
        filters[key] = select.value;
        state.modelPicker = filters;
        vscode.setState(state);
        renderPickerList(list, filters);
        list.scrollTop = 0;
      });
    }
    head.appendChild(controls);
    const sources = new Map(orchestrators.filter(choice => choice.benchmark).map(choice => [choice.benchmark.kind, choice.benchmark]));
    if (sources.size) {
      const details = el('details', 'pk-sources', '<summary id="pk-sources-summary">Fontes das notas /100</summary>');
      details.open = !!previousSources;
      const links = el('div', 'pk-source-links');
      for (const { label, url } of sources.values()) {
        const link = el('button', 'linkbtn', esc(label));
        link.type = 'button';
        link.addEventListener('click', () => post({ type: 'openLink', href: url }));
        links.appendChild(link);
      }
      details.appendChild(links);
      details.appendChild(el('div', 'pk-desc', 'A ordenação compara notas do mesmo benchmark. Ao filtrar um esforço, usa a nota daquele nível. s/d indica falta de medição.'));
      head.appendChild(details);
    }
    picker.appendChild(head);
    picker.appendChild(list);
    renderPickerList(list, filters);
    renderPickerFooter();
    if (previousTop != null) list.scrollTop = previousTop;
    else picker.querySelector('.pk-item.sel')?.scrollIntoView({ block: 'nearest' });
    if (previousFocus) picker.querySelector('#' + cssEsc(previousFocus))?.focus({ preventScroll: true });
    if (previousChoice) [...list.querySelectorAll('.pk-item')].find(item => item.dataset.choice === previousChoice)?.focus({ preventScroll: true });
  }

  function pickerSelect(id, caption, options, value) {
    const field = el('label', 'pk-field', '<span>' + esc(caption) + '</span>');
    const select = el('select', 'opt');
    select.id = id;
    for (const [key, label] of options) {
      const option = el('option', '', esc(label));
      option.value = key;
      select.appendChild(option);
    }
    select.value = value;
    field.appendChild(select);
    return { field, select };
  }

  function pickerScores(choice, highlighted) {
    if (!choice.benchmark) {
      if (/^unified:|:default$|orchestrator/.test(choice.value)) return '';
      if (!choice.efforts?.length) return '<div class="pk-desc">Esforço definido pelo provedor</div>';
      return '<div class="pk-desc">Sem nota publicada para os esforços disponíveis</div>';
    }
    const { scores, kind, label, reference } = choice.benchmark;
    const category = reference ? 'Referência Claude' : { archive: 'Índice anterior', coding: 'Teste de código' }[kind];
    const parts = ModelPicker.levels.filter(level => choice.efforts?.includes(level)).map(level => {
      const score = scores[level];
      const value = Number.isFinite(score) ? scoreFormat.format(score) : 's/d';
      const title = Number.isFinite(score) ? [`${value}/100`, label, reference].filter(Boolean).join(' · ') : 'Sem medição publicada';
      return `<span class="pk-score${level === highlighted ? ' active' : ''}" title="${esc(title)}">${esc(EFF_LABEL[level])} <b>${esc(value)}</b></span>`;
    });
    return '<div class="pk-scores">' + parts.join('') + (category ? `<span class="pk-score-source" title="${esc(reference || label)}">${esc(category)}</span>` : '') + '</div>';
  }

  function renderPickerList(list, filters) {
    list.innerHTML = '';
    let previousSection;
    const rows = ModelPicker.modelPickerRows(orchestrators, filters);
    if (!rows.length) list.appendChild(el('div', 'pk-empty', 'Nenhum modelo disponível com estes filtros.'));
    for (const { choice: o, section } of rows) {
      if (section && section !== previousSection) list.appendChild(el('div', 'pk-group', esc(section)));
      previousSection = section;
      const sel = o.value === orchestrator;
      const q = quotaFor(o.value);
      const out = q && q.exhausted;
      const guidance = {
        'gpt:gpt-6-luna': 'Tarefas pontuais com escopo claro. Comece no Baixo.',
        'gpt:gpt-6.2-sol': 'Padrão para código. Use Baixo no dia a dia e Médio quando o problema exigir mais investigação.',
        'gpt:gpt-6.3-astra': 'Investigações difíceis e decisões de arquitetura.',
      };
      const desc = out ? `Sem cota agora${q.untilText ? ', volta ' + q.untilText : ''}` : guidance[o.value] || o.description || '';
      const it = el(
        'button',
        'pk-item' + (sel ? ' sel' : '') + (out ? ' out' : ''),
        `<div class="pk-text"><div class="pk-name">${esc(o.name)}${filters.sort !== 'type' && filters.group !== o.group ? ` <span class="pk-provider-name">${esc(o.group)}</span>` : ''}</div><div class="pk-desc">${esc(desc)}</div>${pickerScores(o, filters.effort)}</div>${sel ? ICON_CHECK : ''}`
      );
      it.type = 'button';
      it.dataset.choice = o.value;
      if (sel) it.setAttribute('aria-current', 'true');
      it.addEventListener('click', () => {
        closeAllPops(false);
        if (o.value === orchestrator) return;
        orchestrator = o.value;
        effort = null;
        effortAuto = false;
        renderModelBtn();
        post({ type: 'setConfig', configId: 'orchestrator', value: o.value });
      });
      list.appendChild(it);
    }
  }

  function renderPickerFooter() {
    const gateRow = el('div', 'pk-gate');
    const available = gateOptions.filter(g => g.available);
    const gateChoices = [['', 'Desligada'], ...available.map(g => [g.value, g.name + (g.recommended ? ' · recomendado' : '')])];
    if (gateModel && !available.some(g => g.value === gateModel)) gateChoices.push([gateModel, 'Modelo indisponível']);
    const gate = pickerSelect('pk-gate-model', 'Porta de entrada', gateChoices, gateModel);
    gateRow.appendChild(gate.field);
    const chip = (track, on, html, title, click) => {
      const b = el('button', 'gate-opt' + (on ? ' on' : ''), html);
      b.type = 'button';
      b.title = title;
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.addEventListener('click', click);
      track.appendChild(b);
      return b;
    };
    gate.select.addEventListener('change', () => {
      gateModel = gate.select.value;
      renderPicker();
      post({ type: 'setConfig', configId: 'gate', value: gateModel });
    });
    const picked = gateOptions.find((g) => g.value === gateModel);
    if (picked && picked.efforts && picked.efforts.length > 1) {
      gateRow.appendChild(el('span', 'pk-gate-name muted', 'Esforço da porta'));
      const levels = el('div', 'gate-track gate-effort');
      ['auto', ...picked.efforts].forEach((lv) => {
        const label = lv === 'auto' ? 'Auto' : EFF_LABEL[lv] || lv;
        const score = picked.benchmark?.scores[lv];
        const badge = Number.isFinite(score) ? ' · ' + scoreFormat.format(score) : '';
        const title = badge ? [label + badge, picked.benchmark.label, picked.benchmark.reference].filter(Boolean).join(' · ') : label;
        const button = chip(levels, gateEffort === lv, esc(label + badge), lv === 'auto' ? 'Escolhe o esforço conforme o pedido.' : title, () => {
          if (gateEffort === lv) return;
          gateEffort = lv;
          renderPicker();
          post({ type: 'setConfig', configId: 'gateEffort', value: lv });
        });
        button.id = 'pk-gate-effort-' + lv;
      });
      gateRow.appendChild(levels);
    }
    const foot = el('div', 'pk-foot');
    foot.appendChild(gateRow);
    const o = currentOrch();
    if (o && o.efforts && o.efforts.length > 1) {
      const row = el('div', 'pk-effort', `<span>Esforço <span class="muted">(${effortAuto ? 'automático, conforme o pedido' : esc(EFF_LABEL[effort] || effort || '')})</span></span>`);
      const track = el('div', 'eff-track');
      const idx = effortAuto ? -1 : o.efforts.indexOf(effort);
      const auto = el('button', 'gate-opt' + (effortAuto ? ' on' : ''), 'Auto');
      auto.type = 'button';
      auto.id = 'pk-effort-auto';
      auto.title = 'Escolhe o esforço conforme o pedido: baixo para pergunta, médio para construir, alto para revisão e arquitetura.';
      auto.setAttribute('aria-pressed', effortAuto ? 'true' : 'false');
      auto.addEventListener('click', () => {
        if (effortAuto) return;
        effortAuto = true;
        renderPicker();
        renderModelBtn();
        post({ type: 'setConfig', configId: 'effort', value: 'auto' });
      });
      track.appendChild(auto);
      o.efforts.forEach((lv, i) => {
        const d = el('button', 'edot' + (i === idx ? ' on' : i < idx ? ' past' : ''));
        d.type = 'button';
        const lbl = EFF_LABEL[lv] || lv;
        d.title = lbl;
        d.setAttribute('aria-label', 'Esforço: ' + lbl);
        d.setAttribute('aria-pressed', i === idx ? 'true' : 'false');
        d.addEventListener('click', () => {
          if (lv === effort && !effortAuto) return;
          effort = lv;
          effortAuto = false;
          renderPicker();
          renderModelBtn();
          const again = picker.querySelectorAll('.edot')[i];
          if (again) again.focus({ preventScroll: true });
          post({ type: 'setConfig', configId: 'effort', value: lv });
        });
        track.appendChild(d);
      });
      row.appendChild(track);
      foot.appendChild(row);
    } else if (o && String(o.value).startsWith('unified')) {
      foot.appendChild(el('div', 'pk-effort', '<span>Esforço <span class="muted">(automático: o Apotheosys escolhe a IA e o esforço pelo pedido)</span></span>'));
    }
    picker.appendChild(foot);
  }

  const POPS = [picker, usagePop, accountsPop, auditPop].filter(Boolean);
  function fitComposerMenus() {
    if (!composerEl) return;
    const space = Math.floor(composerEl.getBoundingClientRect().top) - 8;
    composerEl.style.setProperty('--menu-space', `${Math.max(0, space)}px`);
  }
  if (composerEl && typeof ResizeObserver === 'function') new ResizeObserver(fitComposerMenus).observe(composerEl);
  window.addEventListener('resize', fitComposerMenus);
  function syncAriaExpanded() {
    if (modelBtn) modelBtn.setAttribute('aria-expanded', picker && !picker.hidden ? 'true' : 'false');
    if (usageEl) usageEl.setAttribute('aria-expanded', usagePop && !usagePop.hidden ? 'true' : 'false');
    if (acctsBtn) acctsBtn.setAttribute('aria-expanded', accountsPop && !accountsPop.hidden ? 'true' : 'false');
    if (ctxAuditBtn) ctxAuditBtn.setAttribute('aria-expanded', auditPop && !auditPop.hidden ? 'true' : 'false');
    if (cfgBtn) cfgBtn.setAttribute('aria-expanded', settingsEl && !settingsEl.hidden ? 'true' : 'false');
    if (modelLockBtn) modelLockBtn.setAttribute('aria-expanded', settingsEl && !settingsEl.hidden ? 'true' : 'false');
  }
  function restoreFocusIfNeeded(restoreFocus) {
    if (!restoreFocus) return;
    const t = lastTriggerEl;
    lastTriggerEl = null;
    if (t && t.isConnected && typeof t.focus === 'function') t.focus();
  }
  function closeAllPops(restoreFocus) {
    POPS.forEach((x) => (x.hidden = true));
    syncAriaExpanded();
    restoreFocusIfNeeded(restoreFocus);
  }
  function closeSettings(restoreFocus) {
    if (settingsEl) settingsEl.hidden = true;
    syncAriaExpanded();
    restoreFocusIfNeeded(restoreFocus);
  }
  function openPop(p, fromHost) {
    if (!p) return;
    if (!fromHost && (!settingsEl || settingsEl.hidden) && POPS.every((x) => x.hidden)) {
      const ae = document.activeElement;
      if (ae && ae !== document.body) lastTriggerEl = ae;
    }
    if (settingsEl) settingsEl.hidden = true;
    hidePopup();
    POPS.forEach((x) => x !== p && (x.hidden = true));
    p.hidden = false;
    fitComposerMenus();
    syncAriaExpanded();
    if (p === picker) {
      picker.innerHTML = '';
      renderPicker();
      if (!fromHost) {
        const s = picker.querySelector('.pk-item.sel') || picker.querySelector('.pk-item');
        if (s) s.focus({ preventScroll: true });
      }
    }
    if (p === usagePop) {
      renderUsagePop();
      if (!fromHost) post({ type: 'refreshUsage' });
    }
    if (p === accountsPop) renderAccounts();
    if (p === auditPop) renderAuditPop();
  }
  function togglePop(p) {
    if (!p) return;
    if (p.hidden) openPop(p, false);
    else closeAllPops(false);
  }
  syncAriaExpanded();
  picker.addEventListener('keydown', (e) => {
    if (!e.target.closest('.pk-item')) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
    const items = [...picker.querySelectorAll('.pk-item')];
    if (!items.length) return;
    e.preventDefault();
    const idx = items.indexOf(document.activeElement);
    let next = 0;
    if (e.key === 'End') next = items.length - 1;
    else if (e.key === 'ArrowDown') next = idx < 0 ? 0 : (idx + 1) % items.length;
    else if (e.key === 'ArrowUp') next = idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length;
    items[next].focus();
  });
  modelBtn.setAttribute('aria-haspopup', 'true');
  usageEl.setAttribute('aria-haspopup', 'true');
  modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePop(picker);
  });
  usageEl.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePop(usagePop);
  });
  document.addEventListener('click', (e) => {
    if (e.target.closest('.pop, #modelBtn, #usage, #accts, #ctxAuditBtn, .turn-meta')) return;
    closeAllPops(false);
  });

  const ENGINE_LABEL = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity', agyc: 'Claude (via Antigravity)', gemini: 'Gemini', gpt: 'Codex' };
  // membro do modo unificado -> cota que ele gasta
  const ENGINE_QUOTA = { claude: 'claude', codex: 'gpt', gpt: 'gpt', agy: 'gemini', gemini: 'gemini', agyc: 'agy3p' };
  // modo unificado: o roteador avisa quem vai responder e por quê (engine_selected); o selo da IA
  // mostra esse motivo para a escolha não ficar invisível
  let pendingRoute = null;
  function routeText(r) {
    if (!r) return '';
    if (r.failoverFrom) {
      const reason = r.failoverReason === 'limite de uso' ? 'atingiu o limite' : 'ficou indisponível';
      return `assumiu: ${ENGINE_LABEL[r.failoverFrom] || r.failoverFrom} ${reason}`;
    }
    const parts = [];
    if (r.tierName) parts.push(`tarefa ${r.tierName}`);
    if (r.reason) parts.push(r.reason);
    return parts.join(': ');
  }

  function markEngine(u) {
    if (!u.engine || !/^(agent_message_chunk|tool_call)$/.test(u.sessionUpdate)) return;
    ensureTurn();
    if (ENGINE_QUOTA[u.engine] && lastEngineQuota !== ENGINE_QUOTA[u.engine]) {
      lastEngineQuota = ENGINE_QUOTA[u.engine];
      renderUsage();
    }
    if (turn._engine === u.engine) return;
    turn._engine = u.engine;
    closeThought();
    cur = null;
    const route = pendingRoute && pendingRoute.engine === u.engine ? pendingRoute : null;
    pendingRoute = null;
    const why = routeText(route);
    const badgeReason = route?.failoverFrom ? '' : why;
    const model = route && route.model ? ` · ${route.model}${route.effort ? ' ' + route.effort : ''}` : '';
    const badge = el('div', 'engine-badge', esc(ENGINE_LABEL[u.engine] || u.engine) + (badgeReason ? `<span class="eb-why"> · ${esc(badgeReason)}</span>` : ''));
    if (why || model) badge.title = `${ENGINE_LABEL[u.engine] || u.engine}${model}${why ? ' · ' + why : ''}`;
    turn.appendChild(badge);
  }

  function onUpdate(u) {
    if (u.sessionUpdate === 'engine_selected') {
      pendingRoute = u;
      return;
    }
    markEngine(u);
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        chunk('text', u.content);
        flowMgr.setLocalPhase(turn?._flow, 'preparando a resposta');
        flowMgr.gateReply(turn?._flow, u.content?.type === 'text' ? u.content.text : '');
        return;
      case 'agent_thought_chunk':
        return chunk('thought', u.content);
      case 'user_message_chunk': {
        if (!loading) return;
        const t = u.content && u.content.type === 'text' ? u.content.text : '';
        if (!t) return;
        if (lastUser && !turn) {
          lastUser._text += t;
          lastUser.querySelector('.user-text').innerHTML = formatUserText(lastUser._text);
        } else addUser(t, null);
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        return toolCall(u);
      case 'agent_wait': {
        const t = ensureTurn();
        flowMgr.setWaiting(t._flow || flowMgr.createFlow(), u.pending || 0, !!u.synthesizing);
        renderWorking();
        return;
      }
      case 'gate_status': {
        const t = ensureTurn();
        flowMgr.gate(t._flow || flowMgr.createFlow(), u);
        return;
      }
      case 'codex_agents': {
        ensureTurn();
        for (const sub of u.list || []) {
          let parentId = sub.parentId && sub.parentId !== u.rootId ? `codex:${sub.parentId}` : 'root';
          if (parentId === 'root' && u.promptKey && turn._flow) {
            const parent = [...turn._flow.nodes.values()].find(n => n.tool && n.tool.data.nativePromptKey === u.promptKey && !n.tool.data.nativeAgent);
            if (parent) parentId = parent.id;
          }
          toolCall({ toolCallId: `codex:${sub.id}`, kind: 'gpt', name: 'Codex · subagente', title: sub.task || sub.name || 'Subagente GPT',
            nativeAgent: true, nativeParentId: parentId, nativeName: sub.name || 'GPT',
            status: sub.status === 'cancelled' ? 'completed' : sub.status, nativeStopped: sub.status === 'cancelled',
            rawInput: { prompt: sub.task || '', model: sub.model || '' },
            ...(sub.result ? { rawOutput: { output: sub.result } } : {}),
            agentStats: { model: sub.model, activity: sub.activity, startedAt: sub.startedAt },
          });
        }
        return;
      }
      case 'plan':
        return plan(u);
      case 'available_commands_update':
        commands = u.availableCommands || [];
        return;
      case 'usage_update':
        if (u.size) {
          usage.ctx = { used: u.used || 0, size: u.size };
          renderUsage();
        }
        return;
      case 'subagents_status':
        flowMgr.applySubagents(u.list);
        finalizePending();
        return;
      case 'rate_limits':
        usage.limits = { ...(usage.limits || {}), ...(u.windows || {}) };
        renderUsage();
        return;
      case 'current_mode_update': {
        const s = optsEl.querySelector('select[data-id="mode"]');
        if (s) s.value = u.currentModeId;
        return;
      }
      case 'config_option_update':
        return;
    }
  }

  function renderWorking() {
    const label = working.querySelector('.w-label');
    const stop = $('stopLink');
    let timeEl = working.querySelector('.w-time');
    if (!timeEl) {
      timeEl = el('span', 'w-time');
      timeEl.setAttribute('aria-hidden', 'true');
      const dots = working.querySelector('.dots');
      working.insertBefore(timeEl, dots ? dots.nextSibling : stop);
    }
    if (busy && !workTimer) {
      workTimer = setInterval(() => {
        if (!busy) return;
        timeEl.textContent = busySince ? fmtDur(Date.now() - busySince) : '';
        if (stalledFor() || working.dataset.state === 'stalled') renderWorking();
      }, 1000);
    } else if (!busy && workTimer) {
      clearInterval(workTimer);
      workTimer = null;
    }
    timeEl.textContent = busy && busySince ? fmtDur(Date.now() - busySince) : '';
    const waitingPerm = busy && !!msgs.querySelector('.perm:not(.done)');
    const flow = turn?._flow;
    const stalled = !waitingPerm && !verificationActive && !flow?.waiting && stalledFor();
    const state = busy ? (waitingPerm ? 'waiting' : stalled ? 'stalled' : 'working') : bgRunning ? 'bg' : doneInfo ? doneInfo.state : '';
    working.dataset.state = state;
    working.classList.remove('done', 'stopped', 'error');
    stop.hidden = false;
    if (composerEl) {
      composerEl.classList.toggle('is-working', state === 'working' || state === 'bg' || state === 'stalled');
      composerEl.classList.toggle('is-waiting', state === 'waiting');
    }
    input.placeholder =
      state === 'working' || state === 'bg' || state === 'stalled'
        ? 'A IA está trabalhando… o que você mandar agora entra na fila'
        : state === 'waiting'
        ? 'A IA está esperando você responder a permissão acima'
        : PLACEHOLDER;
    if (busy) {
      working.hidden = false;
      working.classList.remove('bg');
      working.classList.toggle('waiting', waitingPerm);
      const base = waitingPerm
        ? 'Esperando você: aprovar permissão'
        : verificationActive
        ? 'Executando verificações'
        : flow?.waiting
        ? `Aguardando ${flow.waiting} ${flow.waiting === 1 ? 'agente' : 'agentes'}`
        : flow?.synthesizing
        ? 'Sintetizando os resultados'
        : stalled
        ? `Sem sinal da IA há ${Math.floor(stalled / 60000)} min`
        : 'Trabalhando';
      let diag = working.querySelector('.w-diag');
      if (stalled && !diag) {
        diag = el('button', 'linkbtn w-diag', 'gerar diagnóstico');
        diag.type = 'button';
        diag.title = 'Gera um relatório do que está acontecendo, sem segredos, para entender o travamento';
        diag.addEventListener('click', () => post({ type: 'diagnostics' }));
        working.insertBefore(diag, stop);
      }
      if (diag) diag.hidden = !stalled;
      if (stalled) working.title = 'Pode ser só um comando demorado. Se continuar assim, gere o diagnóstico ou pare.';
      if (label.textContent !== base + (bgRunning ? ` · ${bgRunning} em segundo plano` : '')) {
        label.textContent = base + (bgRunning ? ` · ${bgRunning} em segundo plano` : '');
      }
      working.title = 'Continua rodando mesmo se você fechar o chat ou a aba. Só para com Esc ou em "parar".';
      stop.textContent = 'parar (Esc)';
      stop.dataset.mode = 'cancel';
    } else if (bgRunning) {
      working.hidden = false;
      working.classList.remove('waiting');
      working.classList.add('bg');
      label.textContent = `${bgRunning} ${bgRunning === 1 ? 'subagente rodando' : 'subagentes rodando'} em segundo plano`;
      stop.textContent = bgRunning === 1 ? 'encerrar' : 'encerrar todos';
      stop.dataset.mode = 'killAll';
    } else if (doneInfo) {
      working.hidden = false;
      working.classList.remove('waiting', 'bg');
      working.classList.add(doneInfo.state);
      label.textContent = doneInfo.label;
      timeEl.textContent = '';
      stop.hidden = true;
    } else {
      working.hidden = true;
    }
  }

  function clearDone() {
    if (!doneInfo) return;
    doneInfo = null;
    renderWorking();
  }

  function hasPendingDraft() {
    return Boolean(input.value.trim() || attachments.length);
  }

  function syncSendBtn() {
    const isStop = busy && !hasPendingDraft();
    const mode = isStop ? 'stop' : busy ? 'queue' : 'send';
    if (sendBtn.dataset.mode === mode) return;
    sendBtn.dataset.mode = mode;
    sendBtn.classList.toggle('stop', isStop);
    if (isStop) {
      sendBtn.title = 'Parar (Esc)';
      sendBtn.setAttribute('aria-label', 'Parar execução');
      sendBtn.innerHTML = ICON_STOP;
    } else if (busy) {
      sendBtn.title = 'Enfileirar mensagem (Enter)';
      sendBtn.setAttribute('aria-label', 'Enfileirar mensagem');
      sendBtn.innerHTML = ICON_SEND;
    } else {
      sendBtn.title = 'Enviar (Enter)';
      sendBtn.setAttribute('aria-label', 'Enviar mensagem');
      sendBtn.innerHTML = ICON_SEND;
    }
  }

  function setBusy(b) {
    const was = busy;
    busy = !!b;
    renderPauseExecution();
    if (busy && !was) {
      busySince = turnStartedAt && Date.now() - turnStartedAt < 5000 ? turnStartedAt : Date.now();
      doneInfo = null;
      lastStop = '';
    }
    if (!busy && was && !replaying) {
      const took = busySince ? fmtDur(Date.now() - busySince) : '';
      doneInfo =
        lastStop === 'cancelled'
          ? { state: 'stopped', label: 'Parado por você' }
          : lastStop === 'error'
          ? { state: 'error', label: 'Parou com erro: veja a mensagem acima' }
          : { state: 'done', label: took ? `Pronto ✓ · terminou em ${took}` : 'Pronto ✓' };
    }
    if (!busy) busySince = 0;
    syncSendBtn();
    renderWorking();
    if (!busy && document.hasFocus() && (!settingsEl || settingsEl.hidden) && POPS.every((x) => x.hidden)) input.focus();
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 240) + 'px';
  }

  const BUILTIN = [
    { name: 'nova', description: 'Começar uma conversa nova', local: false },
    { name: 'conversas', description: 'Abrir as conversas salvas' },
    { name: 'regra', description: 'Criar uma regra deste projeto (a IA valida). Ex.: /regra nunca use travessão' },
    { name: 'regra-global', description: 'Criar uma regra que vale em todo projeto' },
    { name: 'regras', description: 'Abrir o gerenciador de regras' },
    { name: 'lembrar', description: 'Guardar algo na memória deste projeto (a IA etiqueta)' },
    { name: 'lembrar-global', description: 'Guardar algo na memória global' },
    { name: 'memoria', description: 'Buscar na memória. Ex.: /memoria deploy' },
    { name: 'memorias', description: 'Abrir a aba de memórias nas configurações', local: true },
    { name: 'skill', description: 'Criar uma skill descrevendo em texto livre' },
    { name: 'skills', description: 'Abrir a aba de skills nas configurações', local: true },
    { name: 'exportar', description: 'Exportar esta conversa em Markdown' },
    { name: 'context', description: 'Ver o que está ocupando o contexto agora' },
    { name: 'contexto', description: 'Ver o que está ocupando o contexto agora' },
    { name: 'compact', description: 'Compactar a conversa (ex.: /compact foco na migração)' },
    { name: 'compactar', description: 'Compactar a conversa e renovar o contexto' },
    { name: 'voltar-sessao', description: 'Desfazer a última renovação de sessão (volta ao histórico completo)' },
    { name: 'editor', description: 'Abrir o chat em uma aba de editor no meio do VS Code' },
    { name: 'config', description: 'Abrir as configurações', local: true },
    { name: 'uso', description: 'Ver o uso e os limites', local: true },
  ];

  function runBuiltin(name, arg) {
    if (name === 'config') return openSettings();
    if (name === 'memorias') return openSettings('memoria');
    if (name === 'skills') return openSettings('skills');
    if (name === 'uso') return openPop(usagePop);
    post({ type: 'command', name, arg });
  }

  let attachments = [];
  const attsEl = $('atts');

  function renderAtts() {
    if (!attsEl) return;
    attsEl.innerHTML = '';
    attsEl.hidden = !attachments.length;
    attachments.forEach((a, i) => {
      const w = el('div', 'att');
      const im = document.createElement('img');
      im.src = a.url;
      im.alt = 'Imagem anexada ' + (i + 1);
      const x = el('button', 'x', '×');
      x.type = 'button';
      x.title = 'Tirar';
      x.setAttribute('aria-label', 'Remover imagem ' + (i + 1));
      x.addEventListener('click', () => {
        attachments.splice(i, 1);
        renderAtts();
        syncSendBtn();
        input.focus();
      });
      w.append(im, x);
      attsEl.appendChild(w);
    });
    syncSendBtn();
  }

  function addImageFile(file) {
    if (!file) return;
    if (!ALLOWED_IMG_MIME.has(file.type)) {
      return setBanner('Formato de imagem não suportado. Use PNG, JPEG, WebP ou GIF.', 'error');
    }
    if (file.size > 8 * 1024 * 1024) return setBanner('Imagem grande demais (máximo 8 MB).', 'error');
    if (attachments.length + pendingReads >= 6) return setBanner('No máximo 6 imagens por mensagem.', 'error');
    pendingReads++;
    const r = new FileReader();
    r.onload = () => {
      pendingReads = Math.max(0, pendingReads - 1);
      const url = String(r.result);
      if (!isSafeImageSrc(url) || attachments.length >= 6) return;
      attachments.push({ url, mimeType: file.type, data: url.slice(url.indexOf(',') + 1) });
      renderAtts();
    };
    r.onerror = () => {
      pendingReads = Math.max(0, pendingReads - 1);
      setBanner('Não consegui ler essa imagem.', 'error');
    };
    r.readAsDataURL(file);
  }
  let pendingReads = 0;

  input.addEventListener('paste', (e) => {
    const items = [...((e.clipboardData && e.clipboardData.items) || [])].filter((it) => it.kind === 'file' && /^image\//.test(it.type));
    if (!items.length) return;
    e.preventDefault();
    items.forEach((it) => addImageFile(it.getAsFile()));
  });
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    const files = [...((e.dataTransfer && e.dataTransfer.files) || [])].filter((f) => /^image\//.test(f.type));
    if (!files.length) return;
    e.preventDefault();
    files.forEach(addImageFile);
  });

  function send() {
    const text = input.value.trim();
    if (!text && !attachments.length) return;
    clearDone();
    const cmd = text.match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/);
    if (cmd && BUILTIN.some((b) => b.name === cmd[1].toLowerCase())) {
      runBuiltin(cmd[1].toLowerCase(), cmd[2] || '');
      input.value = '';
      autosize();
      hidePopup();
      syncSendBtn();
      return;
    }
    const imgs = attachments;
    const body = text || 'Veja a imagem.';
    if (text) lastSent = text;
    const useFile = attach && activeFile;
    const label = useFile ? activeFile.rel + (activeFile.selection ? ' · ' + activeFile.selection : '') : null;
    if (busy) {
      const attPayload = imgs.map((a) => ({ mimeType: a.mimeType, data: a.data }));
      post({ type: 'enqueue', text: body, attachments: attPayload, attach: !!useFile, label });
      attachments = [];
      renderAtts();
      input.value = '';
      autosize();
      hidePopup();
      syncSendBtn();
      return;
    }
    const submission = ++submissionSequence;
    const bubble = addUser(body, label, imgs);
    bubble._submission = submission;
    if (orchestrator) flowMgr.createFlow(body);
    post({ type: 'send', submission, text: body, attach: !!useFile, label, images: imgs.map((a) => ({ mimeType: a.mimeType, data: a.data })) });
    attachments = [];
    renderAtts();
    input.value = '';
    autosize();
    hidePopup();
    setBusy(true);
  }

  function renderCtx() {
    if (!activeFile) {
      ctxBtn.hidden = true;
      return;
    }
    ctxBtn.hidden = false;
    ctxBtn.classList.toggle('off', !attach);
    ctxBtn.innerHTML = ICON_FILE + '<span>' + esc(activeFile.name) + '</span>' + (activeFile.selection ? `<span class="sel">${esc(activeFile.selection)}</span>` : '');
    ctxBtn.title = (attach ? 'Anexando ' : 'Não anexar ') + activeFile.rel + (activeFile.selection ? ' (seleção ' + activeFile.selection + ')' : '') + '. Clique para alternar.';
  }

  const OPT_ORDER = { orchestrator: 0, autonomy: 1, model: 2, thought_level: 3 };
  function renderOptions(list) {
    optsEl.innerHTML = '';
    (list || [])
      .filter((o) => o.type === 'select' && Array.isArray(o.options))
      .sort((a, b) => (OPT_ORDER[a.id] ?? 9) - (OPT_ORDER[b.id] ?? 9))
      .forEach((o) => {
        const safeId = String(o.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const s = el('select', 'opt opt-' + safeId);
        const curOpt = o.options.find((x) => x.value === o.currentValue);
        s.title = o.name + (curOpt && curOpt.description ? ': ' + curOpt.description : '');
        s.setAttribute('aria-label', o.name || safeId);
        s.dataset.id = o.id;
        const groups = {};
        o.options.forEach((x) => {
          const op = document.createElement('option');
          op.value = x.value;
          op.textContent = x.name;
          if (x.description) op.title = x.description;
          if (x.group) {
            if (!groups[x.group]) {
              groups[x.group] = document.createElement('optgroup');
              groups[x.group].label = x.group;
              s.appendChild(groups[x.group]);
            }
            groups[x.group].appendChild(op);
          } else s.appendChild(op);
        });
        s.value = o.currentValue;
        s.addEventListener('change', () => post({ type: 'setConfig', configId: o.id, value: s.value }));
        optsEl.appendChild(s);
      });
  }

  function setBanner(text, kind, actions) {
    banner.innerHTML = '';
    if (!text) {
      banner.hidden = true;
      return;
    }
    banner.className = kind || '';
    banner.appendChild(el('span', 'banner-text', esc(text)));
    (actions || []).forEach(([label, msg]) => {
      const b = el('button', 'btn small');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', () => {
        setBanner(null);
        post(msg);
      });
      banner.appendChild(b);
    });
    const x = el('button', 'x', '×');
    x.type = 'button';
    x.title = 'Fechar';
    x.setAttribute('aria-label', 'Fechar aviso');
    x.addEventListener('click', () => setBanner(null));
    banner.appendChild(x);
    banner.hidden = false;
  }

  let mentions = [];
  let popMode = null;
  let mentionStart = -1;
  const MENTION_KIND = { agent: 'Agente', ia: 'IA', skill: 'Skill', tool: 'Navegador' };

  function hidePopup() {
    slashEl.hidden = true;
    slashItems = [];
    popMode = null;
    if (input) {
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
    }
  }

  function highlightSlashItem() {
    const items = slashEl.children;
    for (let i = 0; i < items.length; i++) {
      const sel = i === slashIdx;
      items[i].classList.toggle('sel', sel);
      items[i].setAttribute('aria-selected', sel ? 'true' : 'false');
    }
    const curItem = items[slashIdx];
    if (curItem) {
      if (input) input.setAttribute('aria-activedescendant', curItem.id);
      curItem.scrollIntoView({ block: 'nearest' });
    }
  }

  function moveSlashSelection(delta) {
    if (!slashItems.length) return;
    slashIdx = (slashIdx + delta + slashItems.length) % slashItems.length;
    highlightSlashItem();
  }

  function renderSlashList() {
    if (POPS.some((p) => !p.hidden)) closeAllPops(false);
    slashIdx = Math.max(0, Math.min(slashIdx, slashItems.length - 1));
    slashEl.innerHTML = '';
    slashItems.forEach((c, i) => {
      const kindSafe = esc(c.kind || '');
      const tag = popMode === 'mention' ? `<i class="mk mk-${kindSafe}">${esc(MENTION_KIND[c.kind] || '')}</i>` : c.from === 'IA' ? '<i class="mk">IA</i>' : '';
      const it = el('div', 'slash-item' + (i === slashIdx ? ' sel' : ''), `${tag}<b>${popMode === 'mention' ? '@' : '/'}${esc(c.name)}</b><span>${esc(c.description || '')}</span>`);
      it.id = 'slash-opt-' + i;
      it.setAttribute('role', 'option');
      it.setAttribute('tabindex', '-1');
      it.setAttribute('aria-selected', i === slashIdx ? 'true' : 'false');
      it.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pickSlash(i);
      });
      it.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          pickSlash(i);
        }
      });
      slashEl.appendChild(it);
    });
    slashEl.hidden = false;
    fitComposerMenus();
    if (input) input.setAttribute('aria-expanded', 'true');
    highlightSlashItem();
  }

  function updateSlash() {
    const caret = input.selectionStart || 0;
    const before = input.value.slice(0, caret);
    const sm = input.value.match(/^\/(\S*)$/);
    const mm = before.match(/(^|\s)@([\w.-]*)$/);
    if (sm) {
      popMode = 'slash';
      const q = sm[1].toLowerCase();
      const engineCmds = commands.filter((c) => !BUILTIN.some((b) => b.name === c.name)).map((c) => ({ ...c, from: 'IA' }));
      slashItems = [...BUILTIN.map((b) => ({ ...b, from: 'Apotheosys' })), ...engineCmds].filter((c) => c.name.toLowerCase().includes(q)).slice(0, 18);
    } else if (mm && mentions.length) {
      popMode = 'mention';
      mentionStart = caret - mm[2].length - 1;
      const q = mm[2].toLowerCase();
      slashItems = mentions.filter((c) => c.name.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q)).slice(0, 18);
    } else return hidePopup();
    if (!slashItems.length) return hidePopup();
    renderSlashList();
  }

  function pickSlash(i) {
    const item = slashItems[i];
    if (!item) return;
    if (popMode === 'mention') {
      const caret = input.selectionStart || 0;
      const v = input.value;
      input.value = v.slice(0, mentionStart) + '@' + item.name + ' ' + v.slice(caret);
      const pos = mentionStart + item.name.length + 2;
      input.setSelectionRange(pos, pos);
    } else {
      const b = BUILTIN.find((x) => x.name === item.name);
      if (b && (b.local || ['nova', 'conversas', 'regras', 'exportar', 'compact', 'compactar', 'voltar-sessao', 'context', 'contexto', 'editor'].includes(b.name))) {
        input.value = '';
        hidePopup();
        autosize();
        syncSendBtn();
        return runBuiltin(b.name, '');
      }
      input.value = '/' + item.name + ' ';
    }
    hidePopup();
    input.focus();
    autosize();
    syncSendBtn();
  }

  input.addEventListener('input', () => {
    autosize();
    slashIdx = 0;
    updateSlash();
    syncSendBtn();
  });

  input.addEventListener('keydown', (e) => {
    if (!slashEl.hidden) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        return moveSlashSelection(e.key === 'ArrowDown' ? 1 : -1);
      }
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
        e.preventDefault();
        return pickSlash(slashIdx);
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
      return;
    }
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !input.value && lastSent && slashEl.hidden) {
      e.preventDefault();
      input.value = lastSent;
      autosize();
      input.setSelectionRange(input.value.length, input.value.length);
      syncSendBtn();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (tabMenu) {
      e.preventDefault();
      closeTabMenu();
      return;
    }
    if (!slashEl.hidden) {
      e.preventDefault();
      hidePopup();
      return;
    }
    const openPopEl = POPS.some((x) => !x.hidden);
    if ((settingsEl && !settingsEl.hidden) || openPopEl) {
      e.preventDefault();
      if (settingsEl) settingsEl.hidden = true;
      POPS.forEach((x) => (x.hidden = true));
      syncAriaExpanded();
      restoreFocusIfNeeded(true);
      return;
    }
    if (busy) {
      e.preventDefault();
      post({ type: 'cancel' });
    }
  });

  sendBtn.addEventListener('click', () => {
    if (busy && !hasPendingDraft()) post({ type: 'cancel' });
    else send();
  });
  $('stopLink').addEventListener('click', (e) => post({ type: e.currentTarget.dataset.mode === 'killAll' ? 'killAllSubagents' : 'cancel' }));
  if ($('pauseExecution')) $('pauseExecution').addEventListener('click', () => post({ type: executionPaused ? 'resumePaused' : 'pause' }));
  ctxBtn.addEventListener('click', () => {
    attach = !attach;
    state = { ...state, attach };
    vscode.setState(state);
    renderCtx();
  });

  msgs.addEventListener('click', (e) => {
    const copy = e.target.closest('.copy');
    if (copy) {
      const box = copy.closest('.code');
      const codeEl = box && box.querySelector('code');
      if (!codeEl) return;
      post({ type: 'copy', text: codeEl.textContent });
      copy.textContent = 'Copiado';
      copy.setAttribute('aria-label', 'Código copiado');
      clearTimeout(copy._t);
      copy._t = setTimeout(() => {
        copy.textContent = 'Copiar';
        copy.setAttribute('aria-label', 'Copiar código');
      }, 1200);
      return;
    }
    const a = e.target.closest('[data-href]');
    if (a) {
      e.preventDefault();
      post({ type: 'openLink', href: a.dataset.href, line: a.dataset.line ? Number(a.dataset.line) : undefined });
    }
  });

  msgs.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const a = e.target.closest('code.path[data-href]');
    if (a) {
      e.preventDefault();
      post({ type: 'openLink', href: a.dataset.href, line: a.dataset.line ? Number(a.dataset.line) : undefined });
    }
  });

  let providers = [];
  const emptyAccounts = $('emptyAccounts');
  const ACCT_STATUS = { connected: 'conectado', disconnected: 'desconectado', missing: 'não instalado', checking: 'verificando…' };

  function accountsInto(container, closable) {
    container.innerHTML = '';
    const head = el('div', 'acct-head', '<b>Suas IAs</b>');
    const refresh = el('button', 'linkbtn', 'Verificar de novo');
    refresh.type = 'button';
    refresh.addEventListener('click', () => post({ type: 'refreshProviders' }));
    head.appendChild(refresh);
    if (closable) {
      const x = el('button', 'x', '×');
      x.type = 'button';
      x.title = 'Fechar';
      x.setAttribute('aria-label', 'Fechar contas');
      x.addEventListener('click', () => closeAllPops(true));
      head.appendChild(x);
    }
    container.appendChild(head);
    providers.forEach((p) => {
      const safeStatus = String(p.status || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
      const row = el('div', 'acct st-' + safeStatus);
      const detail = p.loggingIn ? 'Esperando você entrar no terminal…' : p.detail || ACCT_STATUS[p.status] || '';
      row.innerHTML =
        `<span class="acct-dot st-${esc(safeStatus)}"></span>` +
        `<div class="acct-info"><div class="acct-name">${esc(p.name)} <span class="acct-via">via ${esc(p.via)}</span></div>` +
        `<div class="acct-detail">${esc(detail)}</div></div>`;
      if (p.status === 'connected') {
        const on = p.enabled !== false;
        const sw = el('button', 'switch small' + (on ? ' on' : ''), '<span></span>');
        sw.type = 'button';
        sw.setAttribute('role', 'switch');
        sw.setAttribute('aria-checked', on ? 'true' : 'false');
        sw.setAttribute('aria-label', (on ? 'Desligar ' : 'Ligar ') + (p.name || ''));
        sw.title = on ? `Desligar ${p.name} sem sair da conta` : `Ligar ${p.name}`;
        sw.addEventListener('click', () => post({ type: 'toggleProvider', provider: p.id, on: !on }));
        row.insertBefore(sw, row.firstChild);
        if (!on) {
          row.classList.add('off');
          row.querySelector('.acct-detail').textContent = 'Desligado: não orquestra nem vira agente';
        }
      }
      let btn = null;
      if (p.status === 'connected' && p.canLogout && p.enabled !== false) {
        btn = el('button', 'btn small');
        btn.type = 'button';
        btn.textContent = 'Desconectar';
        btn.addEventListener('click', () => post({ type: 'logout', provider: p.id }));
      } else if (p.status === 'disconnected') {
        btn = el('button', 'btn small primary');
        btn.type = 'button';
        btn.textContent = p.loggingIn ? 'Abrir de novo' : 'Conectar';
        btn.addEventListener('click', () => post({ type: 'login', provider: p.id }));
      } else if (p.status === 'missing') {
        btn = el('button', 'btn small' + (p.installing ? '' : ' primary'));
        btn.type = 'button';
        btn.textContent = p.installing ? 'Instalando…' : 'Instalar';
        btn.disabled = !!p.installing;
        if (p.installing) row.querySelector('.acct-detail').textContent = 'Instalando… pode levar alguns minutos';
        btn.addEventListener('click', () => post({ type: 'install', provider: p.id }));
      }
      if (btn) row.appendChild(btn);
      // várias contas (Claude e GPT): conta em uso nesta janela e o menu de contas
      if (p.account && p.status === 'connected' && p.enabled !== false) {
        const a = p.account;
        const info = row.querySelector('.acct-detail');
        if (info) info.textContent = `Conta: ${a.label || 'da máquina'}${a.total > 1 ? ` · ${a.pos} de ${a.total} na fila` : ''}`;
        const more = el('button', 'btn small');
        more.type = 'button';
        more.textContent = a.total > 1 ? 'Contas' : '+ Conta';
        more.title = 'Adicionar outra conta ou mudar a fila de uso desta janela';
        more.addEventListener('click', () => post({ type: 'manageAccounts', provider: p.id }));
        row.appendChild(more);
      }
      container.appendChild(row);
    });
    container.appendChild(
      el('div', 'acct-hint', 'Conectar abre o login oficial da IA no navegador (sem terminal). Assim que você entrar, a IA aparece aqui sozinha e os modelos dela entram na lista de orquestradores.')
    );
  }

  function renderAccounts() {
    const any = providers.some((p) => p.status === 'connected');
    const allChecking = providers.length && providers.every((p) => p.status === 'checking');
    emptyAccounts.hidden = any || allChecking || !providers.length;
    if (!emptyAccounts.hidden) accountsInto(emptyAccounts, false);
    if (!accountsPop.hidden) accountsInto(accountsPop, true);
    if (acctsBtn) {
      acctsBtn.innerHTML =
        providers
          .map((p) => {
            const off = p.status === 'connected' && p.enabled === false;
            const safeStatus = String(p.status || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
            return `<span class="acct-dot st-${off ? 'off' : esc(safeStatus)}" title="${esc(p.name)}: ${off ? 'desligado' : esc(ACCT_STATUS[p.status] || '')}"></span>`;
          })
          .join('') + '<span>IAs</span>';
    }
  }

  if (acctsBtn) {
    acctsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePop(accountsPop);
    });
  }

  const accessChip = $('accessChip');
  let access = null;
  let limitsCfg = null;

  const LEVELS = [
    { id: 'ask', name: 'Pedir tudo', desc: 'Pede sua permissão antes de editar arquivos e antes de rodar qualquer comando.' },
    { id: 'edits', name: 'Edita sem pedir', desc: 'Edita arquivos direto. Pede antes de rodar comandos no terminal.' },
    { id: 'auto', name: 'Quase tudo', desc: 'Edita e roda comandos seguros sozinho. Só pede antes de ações irreversíveis.', tag: 'recomendado' },
    { id: 'full', name: 'Acesso total', desc: 'A IDE dispensa confirmações de ferramentas. As regras de acesso dos provedores e do sistema continuam valendo.', danger: true },
  ];

  function toggleHtml(key, on, label, hint, disabled) {
    const checked = on ? 'true' : 'false';
    return (
      `<div class="set-row${disabled ? ' disabled' : ''}"><div class="set-text"><div class="set-label">${esc(label)}</div>${hint ? `<div class="set-hint">${esc(hint)}</div>` : ''}</div>` +
      `<button type="button" role="switch" aria-checked="${checked}" aria-label="${esc(label)}" class="switch${on ? ' on' : ''}" data-key="${esc(key)}"${disabled ? ' disabled' : ''}><span></span></button></div>`
    );
  }

  function settingToggleHtml(settingKey, on, label, hint, disabled) {
    const checked = on ? 'true' : 'false';
    return (
      `<div class="set-row${disabled ? ' disabled' : ''}"><div class="set-text"><div class="set-label">${esc(label)}</div>${hint ? `<div class="set-hint">${esc(hint)}</div>` : ''}</div>` +
      `<button type="button" role="switch" aria-checked="${checked}" aria-label="${esc(label)}" class="switch${on ? ' on' : ''}" data-setting="${esc(settingKey)}" data-on="${checked}"${disabled ? ' disabled' : ''}><span></span></button></div>`
    );
  }

  let setTab = state.setTab || 'acesso';
  let kb = null;
  const kbBusy = {};
  const kbMsg = {};
  const drafts = {};
  const kbScope = { rule: 'project', memory: 'project', skill: 'global' };
  let memFilter = '';
  let memTag = null;
  const TABS = [
    ['acesso', 'Acesso'],
    ['modelos', 'Modelos'],
    ['regras', 'Regras'],
    ['memoria', 'Memória'],
    ['skills', 'Skills'],
    ['ferramentas', 'Ferramentas'],
    ['limites', 'Limites'],
  ];

  const COMPOSER_LABELS = { rule: 'Texto da nova regra', memory: 'Texto da nova memória', skill: 'Descrição da nova skill' };

  function enforceProjectScopes() {
    if (kb && !kb.hasProject) {
      kbScope.rule = 'global';
      kbScope.memory = 'global';
      kbScope.skill = 'global';
    }
  }

  function scopeSeg(key) {
    enforceProjectScopes();
    const noProj = Boolean(kb && !kb.hasProject);
    const v = noProj ? 'global' : kbScope[key];
    const eKey = esc(key);
    return (
      `<div class="seg scope-seg"><button type="button" class="seg-btn${v === 'project' ? ' on' : ''}" data-scope="${eKey}:project"${noProj ? ' disabled title="Abra uma pasta para usar o escopo de projeto"' : ''}>Este projeto</button>` +
      `<button type="button" class="seg-btn${v === 'global' ? ' on' : ''}" data-scope="${eKey}:global">Global</button></div>`
    );
  }

  function composerHtml(key, placeholder, button, busyText) {
    const busyNow = !!kbBusy[key];
    const msg = kbMsg[key];
    const eKey = esc(key);
    const ariaLabel = COMPOSER_LABELS[key] || placeholder;
    return (
      `<div class="kb-add"><textarea class="kb-input" data-input="${eKey}" rows="2" aria-label="${esc(ariaLabel)}" placeholder="${esc(placeholder)}"${busyNow ? ' disabled' : ''}>${esc(drafts[key] || '')}</textarea>` +
      `<div class="kb-add-bar">${scopeSeg(key)}<span class="grow"></span>` +
      `<button type="button" class="btn small primary" data-kbadd="${eKey}"${busyNow ? ' disabled' : ''}>${busyNow ? `<span class="spin"></span> ${esc(busyText)}` : esc(button)}</button></div>` +
      (msg ? `<div class="kb-msg ${msg.ok ? 'ok' : 'no'}">${esc(msg.message)}</div>` : '') +
      '</div>'
    );
  }

  function scopeBadge(scope) {
    const cls = scope === 'project' ? 'project' : 'global';
    return `<span class="scope-badge ${cls}">${cls === 'project' ? 'Projeto' : 'Global'}</span>`;
  }

  function accessTab() {
    if (!access) return '<div class="set-hint">Carregando...</div>';
    let h = '<div class="set-sec"><div class="set-title">O que os agentes podem fazer</div><div class="levels" role="radiogroup" aria-label="O que os agentes podem fazer">';
    LEVELS.forEach((l) => {
      const sel = access.level === l.id;
      h +=
        `<button type="button" role="radio" aria-checked="${sel ? 'true' : 'false'}" class="level${sel ? ' sel' : ''}${l.danger ? ' danger' : ''}" data-level="${esc(l.id)}">` +
        `<span class="radio"></span><span class="lv-text"><span class="lv-name">${esc(l.name)}${l.tag ? ` <span class="lv-tag">${esc(l.tag)}</span>` : ''}</span>` +
        `<span class="lv-desc">${esc(l.desc)}</span></span></button>`;
    });
    h += '</div><div class="set-hint">"Só planejar", no seletor de autonomia, sempre trava edições, mesmo com acesso total.</div></div>';
    h += '<div class="set-sec"><div class="set-title">Onde podem mexer</div><div class="set-hint">A pasta do projeto aberto sempre está liberada.</div>';
    h += toggleHtml('wholeComputer', access.wholeComputer, 'Computador inteiro', access.wholeComputer ? 'Liberado: ' + (access.dirs || []).join('  ') : 'Todas as unidades (C:, D:, ...)');
    if (!access.wholeComputer) {
      h += '<div class="folders">';
      (access.folders || []).forEach((f) => {
        h += `<div class="folder"><span title="${esc(f)}">${esc(f)}</span><button type="button" class="x" data-remove="${esc(f)}" title="Remover" aria-label="Remover pasta">×</button></div>`;
      });
      h += '<button type="button" class="btn small" data-act="addFolder">+ Adicionar pasta</button></div>';
    }
    h += '</div><div class="set-sec"><div class="set-title">Administrador</div>';
    if (access.isAdmin) h += '<div class="set-note ok">O VS Code está rodando como administrador: os comandos dos agentes já têm privilégio de admin.</div>';
    else {
      h += toggleHtml(
        'admin',
        access.admin,
        'Deixar pedir elevação',
        'Quando precisar, o agente abre o comando como administrador e o Windows mostra o aviso do UAC para você aprovar. Para não ter aviso nenhum, abra o VS Code como administrador.'
      );
    }
    h += '</div><div class="set-sec"><div class="set-title">Internet</div>';
    h += toggleHtml('web', access.web, 'Buscar e ler páginas na web', 'Pesquisa e leitura de sites pelos agentes.');
    h += '</div><div class="set-sec"><div class="set-title">Credenciais</div>';
    h += toggleHtml('chatCredentials', access.chatCredentials, 'Permitir credenciais fornecidas no chat', 'Permite login no serviço e na demanda que você autorizar, sem exigir o cofre. O provedor de IA recebe esses dados e eles podem ficar no histórico.');
    return h + '</div>';
  }

  // aviso da faxina (regra ou skill que merece revisão)
  function hygieneHtml(bucket, key) {
    const list = (kb && kb.hygiene && kb.hygiene[bucket] && kb.hygiene[bucket][key]) || [];
    return list.length ? `<div class="kb-warn" title="Sugestão de revisão: nada muda sozinho">⚠ ${list.map(esc).join(' · ')}</div>` : '';
  }
  function hygieneSummary(bucket, label) {
    const n = Object.keys((kb && kb.hygiene && kb.hygiene[bucket]) || {}).length;
    return n ? `<div class="kb-warn sum">⚠ ${n} ${n === 1 ? label + ' merece' : label + 's merecem'} revisão (marcada abaixo). Desligue o que não vale mais.</div>` : '';
  }

  function rulesTab() {
    if (!kb) return '<div class="set-hint">Carregando...</div>';
    const c = kb.config;
    const noProj = !kb.hasProject;
    let h = '<div class="set-sec">' + toggleHtml('kb:rulesOn', c.rulesOn, 'Usar regras', 'As regras ativas valem para o orquestrador e para todo agente que ele criar.');
    h += '<button type="button" class="btn primary manage" data-act="openRules">Abrir o gerenciador de regras</button>';
    h += composerHtml('rule', 'Escreva uma regra em texto livre. Ex.: nunca use travessão nos textos', 'Validar e adicionar', 'Validando…');
    h += '<div class="set-hint">Uma IA rápida confere se a regra é clara, aplicável e se não briga com as outras. Se passar, ela entra reescrita e já vale na próxima mensagem.</div></div>';
    h += `<div class="set-sec"><div class="set-title">Regras (${kb.rules.length})</div>` + hygieneSummary('rules', 'regra');
    if (!kb.rules.length) h += '<div class="set-hint">Nenhuma regra ainda.</div>';
    kb.rules.forEach((r) => {
      const on = r.enabled !== false;
      const scopeCls = r.scope === 'project' ? 'project' : 'global';
      const nextScope = scopeCls === 'project' ? 'global' : 'project';
      const disScope = noProj && nextScope === 'project';
      const rid = esc(r.id);
      h +=
        `<div class="kb-item rule${on ? '' : ' off'}"><button type="button" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${on ? 'Desativar regra' : 'Ativar regra'}" class="switch small${on ? ' on' : ''}" data-kb="ruleToggle" data-id="${rid}" data-on="${on}" title="${on ? 'Desativar' : 'Ativar'}"><span></span></button>` +
        `<div class="kb-text" title="${r.original && r.original !== r.text ? 'Você escreveu: ' + esc(r.original) : ''}">${esc(r.text)}${hygieneHtml('rules', r.id)}</div>` +
        `<button type="button" class="scope-badge ${scopeCls} clickable" data-kb="ruleScope" data-id="${rid}" data-scope-to="${nextScope}"${disScope ? ' disabled' : ''} title="${disScope ? 'Abra uma pasta para mudar para este projeto' : 'Clique para mudar para ' + (scopeCls === 'project' ? 'global' : 'este projeto')}">${scopeCls === 'project' ? 'Projeto' : 'Global'}</button>` +
        `<button type="button" class="x" data-kb="ruleRemove" data-id="${rid}" title="Apagar" aria-label="Apagar regra">×</button></div>`;
    });
    return h + '</div>';
  }

  function memList() {
    const q = normText(memFilter);
    const list = kb.memories.filter((m) => {
      if (memTag && !(m.tags || []).includes(memTag)) return false;
      if (!q) return true;
      const hay = normText(`${m.text} ${(m.tags || []).join(' ')} ${m.context || ''}`);
      return q.split(/\s+/).every((w) => hay.includes(w));
    });
    if (!list.length) return '<div class="set-hint">Nada por aqui.</div>';
    return list
      .map(
        (m) =>
          `<div class="kb-item mem"><div class="kb-body"><div class="kb-text">${esc(m.text)}</div>` +
          `<div class="kb-tags">${(m.tags || []).map((t) => `<button type="button" class="tag${t === memTag ? ' on' : ''}" data-tag="${esc(t)}">${esc(t)}</button>`).join('')}${scopeBadge(m.scope)}</div>` +
          (m.context ? `<div class="kb-ctx">útil quando: ${esc(m.context)}</div>` : '') +
          `</div><button type="button" class="x" data-kb="memoryRemove" data-id="${esc(m.id)}" title="Apagar" aria-label="Apagar memória">×</button></div>`
      )
      .join('');
  }

  function memoryTab() {
    if (!kb) return '<div class="set-hint">Carregando...</div>';
    const c = kb.config;
    let h = '<div class="set-sec">';
    h += toggleHtml('kb:memoryOn', c.memoryOn, 'Usar memória', 'Memórias que batem com a sua mensagem entram junto, e o orquestrador pode buscar mais quando precisar.');
    h += toggleHtml('kb:autoSave', c.autoSave, 'A IA guarda memórias sozinha', 'Quando você disser uma preferência ou decisão, ou ela aprender algo que vai valer de novo, ela guarda com etiquetas.', !c.memoryOn);
    h += '<div class="set-row"><div class="set-text"><div class="set-label">Memórias por mensagem</div><div class="set-hint">Quantas memórias relevantes entram automaticamente em cada pedido.</div></div><div class="seg">';
    [0, 3, 5, 8].forEach((v) => (h += `<button type="button" class="seg-btn${c.perMessage === v ? ' on' : ''}" data-permsg="${v}">${v}</button>`));
    h += '</div></div>';
    h += composerHtml('memory', 'Algo que a IA deve lembrar. Ex.: o deploy deste site é na Vercel', 'Guardar', 'Etiquetando…');
    h += '</div>';
    h += `<div class="set-sec"><div class="set-title">Memórias (${kb.memories.length})</div>`;
    h += `<input class="kb-search" data-input="memsearch" placeholder="Buscar na memória…" aria-label="Buscar na memória" value="${esc(memFilter)}">`;
    if (kb.topics.length) {
      h += `<div class="kb-tags topics">${kb.topics.map((t) => `<button type="button" class="tag${t.tag === memTag ? ' on' : ''}" data-tag="${esc(t.tag)}" aria-pressed="${t.tag === memTag ? 'true' : 'false'}">${esc(t.tag)} <span>${Number(t.count) || 0}</span></button>`).join('')}</div>`;
    }
    h += `<div id="memList">${memList()}</div>`;
    return h + '</div>';
  }

  function skillsTab() {
    if (!kb) return '<div class="set-hint">Carregando...</div>';
    const c = kb.config;
    let h = '<div class="set-sec">' + toggleHtml('kb:skillsOn', c.skillsOn, 'Usar skills', 'O orquestrador recebe só o nome e a descrição de cada skill e carrega o resto quando a tarefa pede.');
    h += composerHtml('skill', 'Descreva a skill. Ex.: revisar acessibilidade de telas React com checklist WCAG', 'Criar com IA', 'Escrevendo…');
    h += '<div class="set-hint">Mesmo formato do Claude Code (SKILL.md): o que você criar aqui também aparece lá.</div></div>';
    h += `<div class="set-sec"><div class="set-title">Skills (${kb.skills.length})</div>` + hygieneSummary('skills', 'skill');
    if (!kb.skills.length) h += '<div class="set-hint">Nenhuma skill em ~/.claude/skills nem em .claude/skills do projeto.</div>';
    kb.skills.forEach((s) => {
      const sName = esc(s.name);
      h +=
        `<div class="kb-item skill${s.enabled ? '' : ' off'}"><button type="button" role="switch" aria-checked="${s.enabled ? 'true' : 'false'}" aria-label="${s.enabled ? 'Desativar skill ' : 'Ativar skill '}${sName}" class="switch small${s.enabled ? ' on' : ''}" data-kb="skillToggle" data-name="${sName}" data-on="${s.enabled}"><span></span></button>` +
        `<div class="kb-body"><div class="kb-text"><b>${sName}</b> ${scopeBadge(s.scope)}</div><div class="kb-ctx">${esc(s.description)}</div>${hygieneHtml('skills', s.name)}</div>` +
        `<button type="button" class="linkbtn" data-kb="skillOpen" data-name="${sName}">abrir</button>` +
        (s.ours ? `<button type="button" class="x" data-kb="skillRemove" data-name="${sName}" title="Apagar" aria-label="Apagar skill">×</button>` : '') +
        '</div>';
    });
    return h + '</div>';
  }

  function toolsTab() {
    const customTools = Array.isArray(toolsmith.tools) ? toolsmith.tools : [];
    const mcps = Array.isArray(toolsmith.mcps) ? toolsmith.mcps : [];
    let h = `<div class="set-sec"><div class="set-title">Ferramentas personalizadas (${customTools.length})</div>`;
    if (!customTools.length) {
      h += '<div class="set-hint">Nenhuma ferramenta criada ainda. Quando o orquestrador ou o Toolsmith criar ferramentas, elas aparecem aqui para aprovação.</div>';
    } else {
      customTools.forEach((t) => {
        const name = String(t.name || '');
        const eName = esc(name);
        const approved = t.approved === true || t.status === 'approved';
        h +=
          `<div class="tool-card"><div class="tool-card-top"><span class="tool-card-name">${eName}</span>` +
          `<span class="tool-status ${approved ? 'approved' : 'pending'}">${approved ? 'Aprovada' : 'Pendente'}</span>` +
          (t.scope ? scopeBadge(t.scope) : '') +
          '</div>' +
          (t.description ? `<div class="kb-ctx">${esc(t.description)}</div>` : '') +
          '<div class="tool-acts">' +
          (!approved ? `<button type="button" class="btn small primary" data-toolact="approve" data-name="${eName}">Aprovar</button>` : '') +
          `<button type="button" class="btn small" data-toolact="open" data-name="${eName}">Ver código</button>` +
          `<button type="button" class="btn small" data-toolact="remove" data-name="${eName}">Remover</button>` +
          '</div></div>';
      });
    }
    h += `</div><div class="set-sec"><div class="set-title">Servidores MCP (${mcps.length})</div>`;
    if (!mcps.length) {
      h += '<div class="set-hint">Nenhum servidor MCP extra configurado.</div>';
    } else {
      mcps.forEach((mc) => {
        const name = String(mc.name || '');
        const eName = esc(name);
        const approved = mc.approved === true || mc.status === 'approved';
        const on = mc.enabled !== false;
        h +=
          `<div class="tool-card${on ? '' : ' off'}"><div class="tool-card-top">` +
          `<button type="button" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${on ? 'Desligar MCP ' : 'Ligar MCP '}${eName}" class="switch small${on ? ' on' : ''}" data-mcpact="toggle" data-name="${eName}" data-on="${on}"><span></span></button>` +
          `<span class="tool-card-name">${eName}</span>` +
          `<span class="tool-status ${approved ? 'approved' : 'pending'}">${approved ? 'Aprovada' : 'Pendente'}</span>` +
          '</div>' +
          (mc.description || mc.command ? `<div class="kb-ctx">${esc(mc.description || mc.command)}</div>` : '') +
          '<div class="tool-acts">' +
          (!approved ? `<button type="button" class="btn small primary" data-mcpact="approve" data-name="${eName}">Aprovar</button>` : '') +
          `<button type="button" class="btn small" data-mcpact="remove" data-name="${eName}">Remover</button>` +
          '</div></div>';
      });
    }
    return h + '</div>';
  }

  function limitsTab() {
    if (!limitsCfg) return '<div class="set-hint">Carregando...</div>';
    const routingSmart = automationCfg.routingSmart !== false;
    const verifyEnabled = automationCfg.verifyEnabled !== false;
    const verifyMaxCycles = Math.max(1, Math.min(5, Number(automationCfg.verifyMaxCycles) || 2));
    const checkpointsEnabled = automationCfg.checkpointsEnabled !== false;

    let h = '<div class="set-sec"><div class="set-title">Automação e proteção</div>';
    h += settingToggleHtml(
      'routing.smart',
      routingSmart,
      'Roteamento inteligente',
      'Orienta o orquestrador a distribuir subtarefas entre modelos rápidos, de construção e críticos.'
    );
    h += settingToggleHtml(
      'verify.enabled',
      verifyEnabled,
      'Verificar antes de entregar',
      'Pede ao orquestrador para rodar testes, lint, checagem de tipos ou build antes de concluir.'
    );
    h +=
      `<div class="set-row${verifyEnabled ? '' : ' disabled'}"><div class="set-text"><div class="set-label">Ciclos máximos de verificação</div>` +
      '<div class="set-hint">Quantas tentativas automáticas de correção rodar quando uma verificação falha.</div></div><div class="seg">';
    [1, 2, 3, 4, 5].forEach((v) => {
      h += `<button type="button" class="seg-btn${verifyMaxCycles === v ? ' on' : ''}" data-setting-num="verify.maxCycles" data-v="${v}"${verifyEnabled ? '' : ' disabled'}>${v}</button>`;
    });
    h += '</div></div>';
    h += settingToggleHtml(
      'checkpoints.enabled',
      checkpointsEnabled,
      'Checkpoints de desfazer turno',
      'Captura o estado antes de edições para oferecer o botão "Desfazer turno" no rodapé.'
    );
    const compactAuto = automationCfg.compactAuto !== false;
    const compactIdle = Number(automationCfg.compactIdleMinutes) || 10;
    const compactThr = Number(automationCfg.compactThreshold) || 50;
    h += settingToggleHtml(
      'compact.auto',
      compactAuto,
      'Compactar quando eu estiver ausente',
      'Se o chat ficar parado e o contexto já estiver cheio, resume a conversa sozinho para você voltar com contexto renovado.'
    );
    h +=
      `<div class="set-row${compactAuto ? '' : ' disabled'}"><div class="set-text"><div class="set-label">Ausente depois de</div>` +
      '<div class="set-hint">Tempo sem atividade no chat antes de compactar.</div></div><div class="seg">';
    [5, 10, 20, 30, 60].forEach((v) => {
      h += `<button type="button" class="seg-btn${compactIdle === v ? ' on' : ''}" data-setting-num="compact.idleMinutes" data-v="${v}"${compactAuto ? '' : ' disabled'}>${v} min</button>`;
    });
    h += '</div></div>';
    h +=
      `<div class="set-row${compactAuto ? '' : ' disabled'}"><div class="set-text"><div class="set-label">Contexto mínimo</div>` +
      '<div class="set-hint">Só compacta se o contexto estiver pelo menos nesse nível.</div></div><div class="seg">';
    [30, 50, 70, 85].forEach((v) => {
      h += `<button type="button" class="seg-btn${compactThr === v ? ' on' : ''}" data-setting-num="compact.threshold" data-v="${v}"${compactAuto ? '' : ' disabled'}>${v}%</button>`;
    });
    h += '</div></div>';
    h += '</div><div class="set-sec"><div class="set-title">Economia e avisos</div>';
    const econRow = (key, cur, label, hint, opts, off) => {
      let r = `<div class="set-row${off ? ' disabled' : ''}"><div class="set-text"><div class="set-label">${esc(label)}</div><div class="set-hint">${esc(hint)}</div></div><div class="seg">`;
      opts.forEach(([v, txt]) => {
        r += `<button type="button" class="seg-btn${Number(cur) === v ? ' on' : ''}" data-setting-num="${key}" data-v="${v}"${off ? ' disabled' : ''}>${esc(txt)}</button>`;
      });
      return r + '</div></div>';
    };
    h += econRow('spend.alertTokens', automationCfg.spendAlertTokens, 'Avisar quando a conversa passar de', 'Tokens processados na conversa (entrada, cache e saída) antes de sugerir compactar ou abrir outra.', [
      [0, 'Nunca'],
      [10000000, '10 mi'],
      [20000000, '20 mi'],
      [50000000, '50 mi'],
      [100000000, '100 mi'],
    ]);
    h += econRow('compact.hardPercent', automationCfg.compactHardPercent, 'Compactar logo após o turno a partir de', 'Uso do contexto que compacta sem esperar você ficar ausente.', [
      [60, '60%'],
      [75, '75%'],
      [85, '85%'],
      [95, '95%'],
    ]);
    h += econRow('compact.maxChars', automationCfg.compactMaxChars, 'Tamanho máximo da conversa', 'Em caracteres. Útil nas janelas enormes do Gemini, onde o contexto quase nunca enche.', [
      [300000, '300 mil'],
      [600000, '600 mil'],
      [1000000, '1 mi'],
      [2000000, '2 mi'],
    ]);
    h += econRow('compact.failoverTurns', automationCfg.compactFailoverTurns, 'Depois de trocar de IA, compactar a cada', 'Pedidos até compactar quando outra IA assumiu por falta de cota.', [
      [0, 'Nunca'],
      [5, '5'],
      [10, '10'],
      [20, '20'],
    ]);
    h += econRow('compact.failoverPercent', automationCfg.compactFailoverPercent, 'Depois de trocar de IA, compactar a partir de', 'Uso do contexto que compacta depois de um failover.', [
      [15, '15%'],
      [25, '25%'],
      [40, '40%'],
      [60, '60%'],
    ]);
    h += settingToggleHtml(
      'gemini.probeOnUpdate',
      automationCfg.probeOnUpdate !== false,
      'Conferir o Gemini quando o agy atualizar',
      'Três chamadas curtas no flash confirmam que o modo plan só lê, o edit grava no projeto e os comandos rodam no sandbox.'
    );
    h += settingToggleHtml('updates.check', automationCfg.updatesCheck !== false, 'Avisar quando sair versão nova', 'Confere as versões publicadas no GitHub uma vez por dia.');
    h += '</div><div class="set-sec"><div class="set-title">Limites das assinaturas</div>';
    h += toggleHtml(
      'autoSwitch',
      limitsCfg.autoSwitch,
      'Trocar de IA sozinho no limite',
      'Se o orquestrador ou um agente ficar sem cota, a IDE tenta retomar o pedido automaticamente com outra IA permitida, usando o contexto e as alterações já feitas.'
    );
    h += '<div class="set-row"><div class="set-text"><div class="set-label">Considerar esgotada a partir de</div><div class="set-hint">Trocar um pouco antes evita parar no meio de uma tarefa.</div></div><div class="seg">';
    [0.85, 0.9, 0.95, 1].forEach((v) => {
      h += `<button type="button" class="seg-btn${Math.abs(limitsCfg.threshold - v) < 0.001 ? ' on' : ''}" data-threshold="${v}">${Math.round(v * 100)}%</button>`;
    });
    h += '</div></div>';
    const st = quotas
      .map((q) => `<div class="us-row"><span>${esc(q.name)}</span><span class="${q.exhausted ? 'q-out' : ''}">${q.exhausted ? 'sem cota' + (q.untilText ? ', volta ' + esc(q.untilText) : '') : esc(U.quotaDisplay(q.worst, q.key).detailText)}</span></div>`)
      .join('');
    if (st) h += '<div class="q-list">' + st + '</div>';
    h += '</div><div class="set-sec"><div class="set-title">Subagentes</div>';
    h += '<div class="set-hint">Avisa (ou encerra) o subagente que ficar preso numa busca longa. Vale para os subagentes do Gemini, que rodam em segundo plano.</div>';
    const segRow = (label, hint, key, values, unit) =>
      `<div class="set-row"><div class="set-text"><div class="set-label">${esc(label)}</div><div class="set-hint">${esc(hint)}</div></div><div class="seg">` +
      values.map((v) => `<button type="button" class="seg-btn${Number(limitsCfg[key]) === v ? ' on' : ''}" data-sublim="${esc(key)}" data-v="${v}">${v ? v + esc(unit) : 'sem'}</button>`).join('') +
      '</div></div>';
    h += segRow('Tempo máximo', 'Depois disso o nó fica laranja e você recebe um aviso.', 'maxMinutes', [5, 10, 20, 0], ' min');
    h += segRow('Passos máximos', 'Cada leitura, busca ou comando conta um passo.', 'maxSteps', [50, 80, 150, 0], '');
    h += toggleHtml('autoKill', !!limitsCfg.autoKill, 'Encerrar sozinho', 'Em vez de só avisar, o orquestrador encerra o subagente que passar do limite e conta o que ele já tinha achado.');
    return h + '</div>';
  }

  function modelsTab() {
    let h = '<div class="set-sec"><div class="set-title">Modelos e esforços permitidos</div><div class="set-hint">A trava vale para a IDE e a extensão do VS Code neste computador, inclusive para agentes e trocas automáticas. Ative por provedor, marque o que pode rodar e salve. A mudança vale a partir do próximo turno.</div><button type="button" class="seg-btn" data-refresh-models="true">Atualizar catálogo</button> <button type="button" class="seg-btn on" data-model-save="true"' + (!modelPolicyActions.length || modelPolicySaving ? ' disabled' : '') + '>' + (modelPolicySaving ? 'Salvando…' : 'Salvar limites') + '</button>' + (modelPolicyActions.length ? '<div class="set-hint">Há alterações não salvas.</div><button type="button" class="seg-btn" data-model-discard="true">Descartar alterações</button>' : '') + '</div>';
    if (!modelCatalog.length) return h + '<div class="set-sec">Conecte uma IA para carregar os modelos.</div>';
    for (const p of modelCatalog) {
      const policy = (modelPolicyDraft || modelPolicy)[p.id] || {};
      const limited = policy.enabled === true;
      h += `<div class="set-sec"><div class="set-title">${esc(p.name)}</div><div class="set-row"><div class="set-text"><div class="set-label">Limitar modelos do ${esc(p.name)}</div><div class="set-hint">${limited ? 'Somente as combinações marcadas podem ser usadas. Modelos novos começam bloqueados.' : 'Sem restrições adicionais. Ative para escolher uma lista de modelos e esforços permitidos.'}</div></div><button type="button" role="switch" aria-checked="${limited}" aria-label="Limitar modelos do ${esc(p.name)}" class="switch${limited ? ' on' : ''}" data-model-provider="${esc(p.id)}" data-model-limit="${!limited}"><span></span></button></div>`;
      if (!(p.models || []).length) h += '<div class="set-hint">Catálogo indisponível nesta conexão. Atualize o catálogo ou conecte o provedor.</div>';
      for (const c of p.models || []) {
        const rule = policy.models && policy.models[c.value];
        const enabled = !limited || !!(rule && rule.enabled);
        const unknown = c.value.endsWith(':default');
        const levels = c.efforts || [];
        h += `<div class="model-policy-row"><div class="set-row"><div class="set-text"><div class="set-label">${esc(c.name)}</div><div class="set-hint">${esc(c.value)}${unknown ? ' · descubra o modelo real antes de permitir' : ''}</div></div><button type="button" role="switch" aria-checked="${enabled && !unknown}" aria-label="Permitir ${esc(c.name)}" class="switch${enabled && !unknown ? ' on' : ''}" data-model-provider="${esc(p.id)}" data-model-value="${esc(c.value)}" data-model-allowed="${!enabled}"${!limited || unknown ? ' disabled' : ''}><span></span></button></div>`;
        if (levels.length) {
          h += '<div class="seg model-policy-efforts" role="group" aria-label="Esforços permitidos de ' + esc(c.name) + '">';
          for (const lv of levels) {
            const allowed = !limited || !!(rule && (rule.efforts || []).includes(lv));
            h += `<button type="button" aria-pressed="${allowed}" class="seg-btn${allowed ? ' on' : ''}" data-model-provider="${esc(p.id)}" data-model-value="${esc(c.value)}" data-model-effort="${esc(lv)}" data-model-allowed="${!allowed}"${!limited || !enabled ? ' disabled' : ''}>${esc(lv)}</button>`;
          }
          h += '</div>';
          if (limited && enabled && !(rule && (rule.efforts || []).some(e => levels.includes(e)))) h += '<div class="set-hint">Nenhum esforço permitido: este modelo está bloqueado até você marcar um nível.</div>';
        } else if (!unknown) h += '<div class="set-hint">Este catálogo não oferece seleção de esforço para o modelo.</div>';
        h += '</div>';
      }
      h += '</div>';
    }
    return h;
  }

  function renderSettings() {
    accessChip.hidden = !(access && access.level === 'full');
    if (settingsEl.hidden) return;
    enforceProjectScopes();

    const ae = document.activeElement;
    let focusInput = '';
    let focusSig = '';
    let selStart = null;
    let selEnd = null;
    if (ae && settingsEl.contains(ae) && ae.dataset && !ae.dataset.input && U.focusSignature) {
      try {
        focusSig = U.focusSignature(ae);
      } catch {
        focusSig = '';
      }
    }
    if (ae && settingsEl.contains(ae) && ae.dataset && ae.dataset.input) {
      focusInput = ae.dataset.input;
      if (focusInput === 'memsearch') memFilter = ae.value;
      else drafts[focusInput] = ae.value;
      if (typeof ae.selectionStart === 'number') {
        selStart = ae.selectionStart;
        selEnd = typeof ae.selectionEnd === 'number' ? ae.selectionEnd : selStart;
      }
    }

    let h = '<div class="set-head"><b>Configurações</b><button type="button" class="x" data-act="close" title="Fechar" aria-label="Fechar configurações">×</button></div>';
    h +=
      '<div class="set-tabs" role="tablist">' +
      TABS.map(([id, name]) => `<button type="button" role="tab" aria-selected="${setTab === id ? 'true' : 'false'}" class="set-tab${setTab === id ? ' on' : ''}" data-tab="${esc(id)}">${esc(name)}</button>`).join('') +
      '</div>';
    const body = { acesso: accessTab, modelos: modelsTab, regras: rulesTab, memoria: memoryTab, skills: skillsTab, ferramentas: toolsTab, limites: limitsTab }[setTab] || accessTab;
    h += body();
    const scrollTop = settingsEl.scrollTop;
    settingsEl.innerHTML = h;
    settingsEl.scrollTop = scrollTop;

    if (focusInput) {
      const restored = settingsEl.querySelector(`[data-input="${cssEsc(focusInput)}"]`);
      if (restored) {
        restored.focus();
        if (selStart != null && restored.setSelectionRange) {
          restored.setSelectionRange(selStart, selEnd != null ? selEnd : selStart);
        }
      }
    } else if (focusSig) {
      let again = null;
      try {
        again = settingsEl.querySelector(focusSig);
      } catch {
        again = null;
      }
      if (again && !again.disabled) again.focus({ preventScroll: true });
    }
  }

  settingsEl.addEventListener('keydown', (e) => {
    const tab = e.target && e.target.closest ? e.target.closest('.set-tab') : null;
    if (!tab || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const tabs = [...settingsEl.querySelectorAll('.set-tab')];
    const idx = tabs.indexOf(tab);
    if (idx < 0) return;
    e.preventDefault();
    let next = idx;
    if (e.key === 'ArrowRight') next = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else next = tabs.length - 1;
    tabs[next].focus();
    tabs[next].click();
  });

  settingsEl.addEventListener('input', (e) => {
    const key = e.target.dataset && e.target.dataset.input;
    if (!key) return;
    if (key === 'memsearch') {
      memFilter = e.target.value;
      const l = settingsEl.querySelector('#memList');
      if (l && kb) l.innerHTML = memList();
    } else {
      drafts[key] = e.target.value;
    }
  });

  settingsEl.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    const d = t.dataset;
    if (d.refreshModels) return post({ type: 'refreshModelCatalog' });
    if (d.modelSave) {
      if (modelPolicySaving || !modelPolicyActions.length) return;
      modelPolicySaving = true;
      renderSettings();
      return post({ type: 'setModelPolicy', actions: modelPolicyActions.slice() });
    }
    if (d.modelDiscard) {
      if (modelPolicySaving) return;
      modelPolicyDraft = null;
      modelPolicyActions = [];
      return renderSettings();
    }
    if (d.modelProvider) {
      if (modelPolicySaving) return;
      const action = { provider: d.modelProvider };
      if (d.modelLimit !== undefined) action.enabled = d.modelLimit === 'true';
      else { action.model = d.modelValue; action.allowed = d.modelAllowed === 'true'; if (d.modelEffort) action.effort = d.modelEffort; }
      modelPolicyDraft = modelPolicyDraft || JSON.parse(JSON.stringify(modelPolicy));
      const provider = modelCatalog.find(p => p.id === action.provider);
      if (!provider) return;
      const saved = modelPolicyDraft[action.provider] || {};
      if (!action.model) {
        modelPolicyDraft[action.provider] = { enabled: action.enabled, models: saved.models || {} };
      } else {
        const c = (provider.models || []).find(c => c.value === action.model);
        if (!c || !saved.enabled) return;
        const models = (saved.models ||= {});
        const rule = models[action.model] || { enabled: false, efforts: c.efforts || [] };
        if (action.effort) rule.efforts = action.allowed ? [...new Set([...(rule.efforts || []), action.effort])] : (rule.efforts || []).filter(e => e !== action.effort);
        else rule.enabled = action.allowed;
        models[action.model] = rule;
      }
      modelPolicyActions.push(action);
      return renderSettings();
    }
    if (d.act === 'close') {
      closeSettings(true);
      return;
    }
    if (d.act === 'openRules') return post({ type: 'openRules' });
    if (d.tab) {
      setTab = d.tab;
      state = { ...state, setTab };
      vscode.setState(state);
      return renderSettings();
    }
    if (d.toolact) {
      return post({ type: 'toolAction', action: d.toolact, name: d.name });
    }
    if (d.mcpact) {
      if (d.mcpact === 'toggle') return post({ type: 'mcpAction', action: 'toggle', name: d.name, enabled: d.on !== 'true' });
      return post({ type: 'mcpAction', action: d.mcpact, name: d.name });
    }
    if (d.setting) {
      const next = d.on !== 'true';
      const prop = {
        'routing.smart': 'routingSmart',
        'verify.enabled': 'verifyEnabled',
        'checkpoints.enabled': 'checkpointsEnabled',
        'compact.auto': 'compactAuto',
        'gemini.probeOnUpdate': 'probeOnUpdate',
        'updates.check': 'updatesCheck',
      }[d.setting];
      if (prop) automationCfg = { ...automationCfg, [prop]: next };
      renderSettings();
      return post({ type: 'setSetting', key: d.setting, value: next });
    }
    if (d.settingNum) {
      const val = Number(d.v);
      const numProp = {
        'verify.maxCycles': 'verifyMaxCycles',
        'compact.idleMinutes': 'compactIdleMinutes',
        'compact.threshold': 'compactThreshold',
        'compact.hardPercent': 'compactHardPercent',
        'compact.failoverTurns': 'compactFailoverTurns',
        'compact.failoverPercent': 'compactFailoverPercent',
        'compact.maxChars': 'compactMaxChars',
        'spend.alertTokens': 'spendAlertTokens',
      }[d.settingNum];
      if (numProp) automationCfg = { ...automationCfg, [numProp]: val };
      renderSettings();
      return post({ type: 'setSetting', key: d.settingNum, value: val });
    }
    if (d.scope) {
      const [key, scope] = d.scope.split(':');
      if (scope === 'project' && kb && !kb.hasProject) return;
      kbScope[key] = scope;
      return renderSettings();
    }
    if (d.kbadd) {
      const key = d.kbadd;
      const text = (drafts[key] || '').trim();
      if (!text) return;
      kbMsg[key] = null;
      enforceProjectScopes();
      const action = { rule: 'addRule', memory: 'addMemory', skill: 'createSkill' }[key];
      return post({ type: 'kb', action, text, scope: kbScope[key] });
    }
    if (d.tag) {
      memTag = memTag === d.tag ? null : d.tag;
      return renderSettings();
    }
    if (d.permsg) return post({ type: 'kb', action: 'config', patch: { perMessage: Number(d.permsg) } });
    if (d.kb) {
      if (d.kb === 'ruleToggle') return post({ type: 'kb', action: 'ruleToggle', id: d.id, enabled: d.on !== 'true' });
      if (d.kb === 'ruleScope') {
        if (d.scopeTo === 'project' && kb && !kb.hasProject) return;
        return post({ type: 'kb', action: 'ruleScope', id: d.id, scope: d.scopeTo });
      }
      if (d.kb === 'skillToggle') return post({ type: 'kb', action: 'skillToggle', name: d.name, enabled: d.on !== 'true' });
      return post({ type: 'kb', action: d.kb, id: d.id, name: d.name });
    }
    if (d.act === 'addFolder') return post({ type: 'addFolder' });
    if (d.remove) return post({ type: 'removeFolder', folder: d.remove });
    if (d.level) {
      if (!access) return;
      if (d.level !== access.level) post({ type: 'setAccess', patch: { level: d.level } });
      return;
    }
    if (d.threshold) {
      if (!limitsCfg) return;
      return post({ type: 'setAccess', patch: { threshold: Number(d.threshold) } });
    }
    if (d.sublim) {
      if (!limitsCfg) return;
      return post({ type: 'setAccess', patch: { [d.sublim]: Number(d.v) } });
    }
    if (d.key === 'autoKill') {
      if (!limitsCfg) return;
      return post({ type: 'setAccess', patch: { autoKill: !limitsCfg.autoKill } });
    }
    if (d.key && d.key.startsWith('kb:')) {
      if (!kb) return;
      const k = d.key.slice(3);
      return post({ type: 'kb', action: 'config', patch: { [k]: !(kb && kb.config[k]) } });
    }
    if (d.key === 'autoSwitch') {
      if (!limitsCfg) return;
      return post({ type: 'setAccess', patch: { autoSwitch: !limitsCfg.autoSwitch } });
    }
    if (d.key) {
      if (!access) return;
      post({ type: 'setAccess', patch: { [d.key]: !access[d.key] } });
    }
  });

  function openSettings(tab, fromHost) {
    if (tab && TABS.some(([id]) => id === tab)) {
      setTab = tab;
      state = { ...state, setTab };
      vscode.setState(state);
    }
    if (!fromHost && settingsEl.hidden && POPS.every((x) => x.hidden)) {
      const ae = document.activeElement;
      if (ae && ae !== document.body) lastTriggerEl = ae;
    }
    POPS.forEach((x) => (x.hidden = true));
    settingsEl.hidden = false;
    syncAriaExpanded();
    if (!fromHost) post({ type: 'openSettings' });
    renderSettings();
    if (!settingsEl.contains(document.activeElement)) {
      const t = settingsEl.querySelector('.set-tab.on') || settingsEl.querySelector('button');
      if (t) t.focus({ preventScroll: true });
    }
  }
  accessChip.addEventListener('click', () => openSettings('acesso', false));
  modelLockBtn.addEventListener('click', () => openSettings('modelos', false));
  if (cfgBtn) {
    cfgBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (settingsEl.hidden) openSettings(null, false);
      else closeSettings(false);
    });
  }

  function restoreScrollForActive() {
    const saved = dockActive ? dockScroll.get(dockActive) : null;
    const apply = () => {
      if (saved && !saved.stick) {
        stick = false;
        msgs.scrollTop = saved.top;
      } else {
        scroll(true);
      }
    };
    apply();
    requestAnimationFrame(apply);
  }

  function replay(events, live, liveAgents) {
    replaying = true;
    try {
      (events || []).forEach((ev) => {
        if (ev.type === 'user') {
          addUser(ev.text, ev.label, ev.images || 0);
          if (orchestrator) flowMgr.createFlow(ev.text);
        } else if (ev.type === 'update') onUpdate(ev.update || {});
        else if (ev.type === 'turnEnd') endTurn(ev);
        else if (ev.type === 'verifyStatus') renderVerifyStatus(ev);
        else if (ev.type === 'note') add(el('div', 'note', esc(ev.text)));
      });
      // agentes em segundo plano que a IA de agora não está rodando já morreram
      flowMgr.stopBackground(liveAgents);
      if (live) {
        replaying = false;
        archiveAfterReplay();
        restoreScrollForActive();
        return;
      }
      finalizePending('interrupted');
      // o último pedido não chegou ao fim (sem turnEnd): a conversa foi fechada no meio. Nada continua
      // rodando; o que estava "rodando" fica como interrompido e o chat diz por quê.
      if (turn) markUnfinished(turn);
      if (turn && turn._flow) {
        if (!flowMgr.agentCount(turn._flow) && !turn._flow.gated) {
          flowMgr.removeFlow(turn._flow);
          turn._flow = null;
        } else flowMgr.finishFlow(turn._flow, 'interrupted');
      }
      finalizeCur();
      turn = cur = null;
    } finally {
      replaying = false;
    }
    bgRunning = 0;
    renderWorking();
    if ((events || []).length) add(el('div', 'note resumed', 'Conversa reaberta. Pode continuar de onde parou.'));
    archiveAfterReplay();
    restoreScrollForActive();
  }

  // ferramentas deste turno que ficaram "rodando" sem resposta: o turno acabou, elas não rodam mais.
  // Agentes em segundo plano ficam de fora (seguem rodando depois do turno e avisam quando terminam).
  function closeOpenTools(t) {
    tools.forEach((x) => {
      const st = x.data.status || 'pending';
      if ((st !== 'pending' && st !== 'in_progress') || x.data.background || x.data.asyncAgent) return;
      if (t && x.node && !t.contains(x.node)) return;
      x.data.status = 'interrupted';
      renderTool(x);
    });
  }

  function markUnfinished(t) {
    closeOpenTools(t);
    t.appendChild(
      el(
        'div',
        'note',
        'Este pedido não terminou: a conversa foi fechada antes da resposta (a IDE fechou, a janela foi recarregada ou a IA parou). Nada está rodando agora. Para seguir de onde parou, mande "continua".'
      )
    );
  }

  function archiveAfterReplay() {
    const saved = dockActive ? dockScroll.get(dockActive) : null;
    if (saved && !saved.stick) return;
    let guard = 20;
    while (guard-- > 0 && liveNodes().length > ARCHIVE_MAX) {
      const before = archived.length;
      archiveOld(true);
      if (archived.length === before) break;
    }
  }

  const recentEl = $('recent');
  function renderRecent(list) {
    if (!recentEl) return;
    recentEl.innerHTML = '';
    recentEl.hidden = !list || !list.length;
    if (recentEl.hidden) return;
    recentEl.appendChild(el('div', 'recent-h', 'Continuar uma conversa'));
    list.forEach((s) => {
      const turns = Number(s.turns) || 0;
      const b = el('button', 'recent-item', `<span class="recent-title">${esc(s.title)}</span><span class="recent-meta">${esc(s.when)} · ${turns} ${turns === 1 ? 'mensagem' : 'mensagens'}</span>`);
      b.type = 'button';
      b.title = s.orchestratorName ? `Orquestrada por ${s.orchestratorName}` : '';
      b.addEventListener('click', () => post({ type: 'openSession', id: s.id }));
      recentEl.appendChild(b);
    });
    const all = el('button', 'linkbtn', 'Ver todas as conversas');
    all.type = 'button';
    all.addEventListener('click', () => post({ type: 'history' }));
    recentEl.appendChild(all);
  }

  const tabstrip = $('tabstrip');
  let dockTabs = [];
  let dockActive = null;
  const dockDrafts = new Map();
  const dockScroll = new Map();
  let dragTabId = null;
  let cancelActiveTabDrag = null;
  let justDraggedTab = false;
  let pendingTabRender = false;
  let tabMenu = null;

  function closeTabMenu() {
    if (tabMenu) tabMenu.remove();
    tabMenu = null;
  }

  function showMenuItems(items, x, y) {
    closeTabMenu();
    tabMenu = el('div', 'tab-menu');
    tabMenu.setAttribute('role', 'menu');
    items.forEach((it) => {
      if (!it) {
        tabMenu.appendChild(el('div', 'tab-menu-sep'));
        return;
      }
      const [label, msg] = it;
      const b = el('button', 'tab-menu-item', esc(label));
      b.type = 'button';
      b.setAttribute('role', 'menuitem');
      b.addEventListener('click', () => {
        closeTabMenu();
        post(msg);
      });
      tabMenu.appendChild(b);
    });
    document.body.appendChild(tabMenu);
    const r = tabMenu.getBoundingClientRect();
    tabMenu.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 4)) + 'px';
    tabMenu.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) + 'px';
    const first = tabMenu.querySelector('button');
    if (first) first.focus();
  }

  function openTabMenu(t, x, y) {
    const items = [
      ['Nova aba', { type: 'tabNew' }],
      ['Abrir no centro (editor)', { type: 'tabToEditor', id: t.id }],
    ];
    if (t.pinned) {
      items.push(['Limpar conversa', { type: 'tabClear', id: t.id }]);
    } else {
      items.push(['Fechar aba', { type: 'tabClose', id: t.id }]);
    }
    if (dockTabs.filter((k) => !k.pinned).length > (t.pinned ? 0 : 1)) {
      items.push(['Fechar outras abas', { type: 'tabCloseOthers', id: t.id }]);
    }
    showMenuItems(items, x, y);
  }

  function openChromeMoreMenu(anchor) {
    const r = anchor.getBoundingClientRect();
    showMenuItems(
      [
        ['Nova aba em branco', { type: 'tabNew' }],
        ['Abrir no centro (editor)', { type: 'tabToEditor', id: dockActive }],
        ['Destacar em nova janela', { type: 'tabAction', action: 'popOut' }],
        null,
        ['Conversas salvas', { type: 'tabAction', action: 'history' }],
        ['Suas IAs (contas)', { type: 'tabAction', action: 'accounts' }],
        ['Configurações', { type: 'tabAction', action: 'settings' }],
        ['Gerenciar regras', { type: 'tabAction', action: 'rules' }],
        null,
        ['Exportar conversa', { type: 'tabAction', action: 'export' }],
        ['Reiniciar orquestrador', { type: 'tabAction', action: 'restart' }],
      ],
      r.right,
      r.bottom + 4
    );
  }

  function switchDraft(next) {
    if (dockActive === next) return;
    const keepOld = dockActive && dockTabs.some((t) => t.id === dockActive);
    if (keepOld) {
      dockDrafts.set(dockActive, { text: input.value, attachments: attachments.slice() });
      dockScroll.set(dockActive, { top: msgs.scrollTop, stick });
    }
    const d = dockDrafts.get(next);
    input.value = d ? d.text : '';
    attachments = d && Array.isArray(d.attachments) ? d.attachments.slice() : [];
    dockDrafts.delete(next);
    renderAtts();
    autosize();
  }

  function pruneDockMaps() {
    const live = new Set(dockTabs.map((t) => t.id));
    for (const k of dockDrafts.keys()) if (!live.has(k)) dockDrafts.delete(k);
    for (const k of dockScroll.keys()) if (!live.has(k)) dockScroll.delete(k);
  }

  function renderTabs() {
    if (!tabstrip) return;
    if (dragTabId) {
      pendingTabRender = true;
      return;
    }
    pendingTabRender = false;
    tabstrip.hidden = false;
    const prevList = tabstrip.querySelector('.tab-list');
    const prevScroll = prevList ? prevList.scrollLeft : 0;
    const focusedEl = document.activeElement && tabstrip.contains(document.activeElement) ? document.activeElement.closest('.tab') : null;
    const focusedId = focusedEl ? focusedEl.dataset.id : null;
    tabstrip.innerHTML = '';
    const list = el('div', 'tab-list');
    dockTabs.forEach((t, i) => {
      const on = t.id === dockActive;
      const tab = el('div', 'tab' + (on ? ' on' : '') + (t.pinned ? ' pinned' : ''));
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      tab.title = t.pinned ? `${t.label} (orquestrador do projeto)` : t.label;
      tab.dataset.id = t.id;
      const st = t.waiting ? 'waiting' : t.busy ? 'busy' : t.unseen ? 'unseen' : 'idle';
      const tabLabel = t.pinned ? 'Principal' : t.label;
      tab.appendChild(el('span', 'tab-dot ' + st));
      tab.appendChild(el('span', 'tab-label', esc(tabLabel)));
      if (!t.pinned) {
        const x = el('button', 'tab-x', '<svg viewBox="0 0 16 16" class="ic"><path fill="currentColor" d="M4.3 3.6 8 7.3l3.7-3.7.7.7L8.7 8l3.7 3.7-.7.7L8 8.7l-3.7 3.7-.7-.7L7.3 8 3.6 4.3z"/></svg>');
        x.type = 'button';
        x.title = 'Fechar aba';
        x.setAttribute('aria-label', 'Fechar aba');
        x.tabIndex = -1;
        x.addEventListener('click', (e) => {
          e.stopPropagation();
          post({ type: 'tabClose', id: t.id });
        });
        tab.appendChild(x);
      }
      let pActive = false;
      let pMoved = false;
      let pStartX = 0;
      let pStartY = 0;
      let pRaf = 0;
      let pQueued = null;
      const flushDrag = (msg) => {
        if (msg.phase === 'end' || msg.phase === 'cancel') {
          if (pRaf) cancelAnimationFrame(pRaf);
          pRaf = 0;
          pQueued = null;
          post(msg);
          return;
        }
        pQueued = msg;
        if (!pRaf) {
          pRaf = requestAnimationFrame(() => {
            pRaf = 0;
            const next = pQueued;
            pQueued = null;
            if (next && dragTabId === t.id) post(next);
          });
        }
      };
      const findReorderTarget = (cx) => {
        if (t.pinned) return null;
        const nodes = tabstrip.querySelectorAll('.tab');
        for (let k = 0; k < nodes.length; k++) {
          const n = nodes[k];
          if (n.dataset.id === t.id) continue;
          const r = n.getBoundingClientRect();
          if (cx >= r.left && cx <= r.right) {
            const idx = dockTabs.findIndex((item) => item.id === n.dataset.id);
            if (idx < 0) return null;
            const after = !!dockTabs[idx].pinned || cx > r.left + r.width / 2;
            return { node: n, idx, after };
          }
        }
        return null;
      };
      const isInsideStrip = (cx, cy) => {
        const sr = tabstrip.getBoundingClientRect();
        return cx >= sr.left - 4 && cx <= sr.right + 4 && cy >= sr.top - 10 && cy <= sr.bottom + 10;
      };
      const endPointerVisuals = (pointerId) => {
        pActive = false;
        if (pointerId != null) {
          try {
            tab.releasePointerCapture(pointerId);
          } catch {}
        }
        dragTabId = null;
        if (cancelActiveTabDrag) cancelActiveTabDrag = null;
        document.body.classList.remove('tab-dragging');
        tabstrip.querySelectorAll('.tab').forEach((n) => n.classList.remove('dragging', 'drop-before', 'drop-after'));
        if (pendingTabRender) renderTabs();
      };
      tab.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || (e.target && e.target.closest && e.target.closest('.tab-x'))) return;
        pActive = true;
        pMoved = false;
        pStartX = e.clientX;
        pStartY = e.clientY;
        try {
          tab.setPointerCapture(e.pointerId);
        } catch {}
        cancelActiveTabDrag = () => {
          const wasMoved = pMoved;
          pMoved = false;
          endPointerVisuals(e.pointerId);
          if (wasMoved) flushDrag({ type: 'tabPointerDrag', phase: 'cancel', id: t.id });
        };
      });
      tab.addEventListener('pointermove', (e) => {
        if (!pActive) return;
        if (!pMoved) {
          if (Math.hypot(e.clientX - pStartX, e.clientY - pStartY) < 5) return;
          pMoved = true;
          dragTabId = t.id;
          tab.classList.add('dragging');
          document.body.classList.add('tab-dragging');
          closeTabMenu();
        }
        tabstrip.querySelectorAll('.tab').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
        if (isInsideStrip(e.clientX, e.clientY)) {
          const hit = findReorderTarget(e.clientX);
          if (hit) {
            hit.node.classList.toggle('drop-after', hit.after);
            hit.node.classList.toggle('drop-before', !hit.after);
          }
          flushDrag({ type: 'tabPointerDrag', phase: 'inStrip', id: t.id, label: tabLabel, clientX: e.clientX, clientY: e.clientY });
        } else {
          flushDrag({ type: 'tabPointerDrag', phase: 'move', id: t.id, label: tabLabel, clientX: e.clientX, clientY: e.clientY });
        }
      });
      tab.addEventListener('pointerup', (e) => {
        if (!pActive) return;
        if (!pMoved) {
          endPointerVisuals(e.pointerId);
          return;
        }
        justDraggedTab = true;
        setTimeout(() => {
          justDraggedTab = false;
        }, 60);
        const inStrip = isInsideStrip(e.clientX, e.clientY);
        const hit = inStrip ? findReorderTarget(e.clientX) : null;
        endPointerVisuals(e.pointerId);
        if (inStrip) {
          flushDrag({ type: 'tabPointerDrag', phase: 'cancel', id: t.id });
          if (hit && !t.pinned) {
            const from = dockTabs.findIndex((x) => x.id === t.id);
            let to = hit.after ? hit.idx + 1 : hit.idx;
            if (from >= 0 && from < to) to--;
            post({ type: 'tabMove', id: t.id, to });
          }
        } else {
          flushDrag({
            type: 'tabPointerDrag',
            phase: 'end',
            id: t.id,
            label: tabLabel,
            clientX: e.clientX,
            clientY: e.clientY,
            innerW: window.innerWidth,
            innerH: window.innerHeight,
          });
        }
      });
      tab.addEventListener('pointercancel', (e) => {
        if (!pActive) return;
        const wasMoved = pMoved;
        pMoved = false;
        endPointerVisuals(e.pointerId);
        if (wasMoved) flushDrag({ type: 'tabPointerDrag', phase: 'cancel', id: t.id });
      });
      tab.addEventListener('click', () => {
        if (justDraggedTab || on) return;
        switchDraft(t.id);
        dockActive = t.id;
        renderTabs();
        post({ type: 'tabSelect', id: t.id });
      });
      tab.addEventListener('auxclick', (e) => {
        if (e.button === 1 && !t.pinned) {
          e.preventDefault();
          post({ type: 'tabClose', id: t.id });
        }
      });
      tab.addEventListener('mousedown', (e) => {
        if (e.button === 1) e.preventDefault();
      });
      tab.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openTabMenu(t, e.clientX, e.clientY);
      });
      tab.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
          e.preventDefault();
          const n = dockTabs[(i + (e.key === 'ArrowRight' ? 1 : dockTabs.length - 1)) % dockTabs.length];
          const node = n && tabstrip.querySelector(`.tab[data-id="${cssEsc(n.id)}"]`);
          if (node) node.focus();
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          tab.click();
        } else if (e.key === 'Delete' && !t.pinned) {
          e.preventDefault();
          post({ type: 'tabClose', id: t.id });
        }
      });
      list.appendChild(tab);
    });
    tabstrip.appendChild(list);
    const addBtn = el('button', 'tab-new', '<svg viewBox="0 0 16 16" class="ic"><path fill="currentColor" d="M8.5 3.5v4h4v1h-4v4h-1v-4h-4v-1h4v-4h1z"/></svg>');
    addBtn.type = 'button';
    addBtn.title = 'Nova aba em branco';
    addBtn.setAttribute('aria-label', 'Nova aba em branco');
    addBtn.addEventListener('click', () => post({ type: 'tabNew' }));
    tabstrip.appendChild(addBtn);
    tabstrip.appendChild(el('span', 'tabstrip-spacer'));
    const actions = el('div', 'tabstrip-actions');
    const histBtn = el(
      'button',
      'tab-act',
      '<svg viewBox="0 0 16 16" class="ic"><path fill="currentColor" d="M8 2a6 6 0 1 1-5.2 3H1.5V2h1v1.9A7 7 0 1 0 8 1v1zm-.5 2.5v4l3.2 1.9.5-.8L8.5 8V4.5h-1z"/></svg>'
    );
    histBtn.type = 'button';
    histBtn.title = 'Conversas salvas';
    histBtn.setAttribute('aria-label', 'Conversas salvas');
    histBtn.addEventListener('click', () => post({ type: 'tabAction', action: 'history' }));
    const moreBtn = el(
      'button',
      'tab-act',
      '<svg viewBox="0 0 16 16" class="ic"><circle cx="8" cy="3.2" r="1.25" fill="currentColor"/><circle cx="8" cy="8" r="1.25" fill="currentColor"/><circle cx="8" cy="12.8" r="1.25" fill="currentColor"/></svg>'
    );
    moreBtn.type = 'button';
    moreBtn.title = 'Mais opções';
    moreBtn.setAttribute('aria-label', 'Mais opções');
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (tabMenu) closeTabMenu();
      else openChromeMoreMenu(moreBtn);
    });
    // fecha o painel do chat (a conversa continua; reabre pelo ícone do Apotheosys)
    const closeBtn = el(
      'button',
      'tab-act',
      '<svg viewBox="0 0 16 16" class="ic"><path fill="currentColor" d="M8 7.3l3.6-3.6.7.7L8.7 8l3.6 3.6-.7.7L8 8.7l-3.6 3.6-.7-.7L7.3 8 3.7 4.4l.7-.7L8 7.3z"/></svg>'
    );
    closeBtn.type = 'button';
    closeBtn.title = 'Fechar o painel do chat';
    closeBtn.setAttribute('aria-label', 'Fechar o painel do chat');
    closeBtn.addEventListener('click', () => post({ type: 'tabAction', action: 'closePanel' }));
    actions.append(histBtn, moreBtn, closeBtn);
    tabstrip.appendChild(actions);
    list.scrollLeft = prevScroll;
    if (focusedId) {
      const fNode = list.querySelector(`.tab[data-id="${cssEsc(focusedId)}"]`);
      if (fNode) fNode.focus();
    }
    const activeNode = list.querySelector('.tab.on');
    if (activeNode && activeNode.scrollIntoView) activeNode.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  if (tabstrip) {
    tabstrip.addEventListener('dblclick', (e) => {
      if (
        e.target === tabstrip ||
        (e.target && e.target.classList && (e.target.classList.contains('tab-list') || e.target.classList.contains('tabstrip-spacer')))
      ) {
        post({ type: 'tabNew' });
      }
    });
    tabstrip.addEventListener(
      'wheel',
      (e) => {
        const list = tabstrip.querySelector('.tab-list');
        if (!list || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        list.scrollLeft += e.deltaY;
        e.preventDefault();
      },
      { passive: false }
    );
    document.addEventListener('mousedown', (e) => {
      if (tabMenu && !tabMenu.contains(e.target)) closeTabMenu();
    });
    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && cancelActiveTabDrag) {
          e.preventDefault();
          e.stopPropagation();
          cancelActiveTabDrag();
        }
      },
      true
    );
    window.addEventListener('blur', closeTabMenu);
  }

  let errorsSent = 0;
  const reportError = (what, e) => {
    if (errorsSent++ > 20) return;
    try {
      post({ type: 'clientError', text: `${what}: ${(e && (e.stack || e.message)) || String(e)}`.slice(0, 2000) });
    } catch {}
  };
  window.addEventListener('error', (ev) => reportError('erro no chat', ev && (ev.error || ev.message)));
  window.addEventListener('unhandledrejection', (ev) => reportError('promessa rejeitada no chat', ev && ev.reason));

  window.addEventListener('message', (ev) => {
    if (!ev.data || typeof ev.data !== 'object') return;
    const m = ev.data;
    if (m.type === 'busy' || m.type === 'turnEnd' || m.type === 'permission' || (m.type === 'update' && m.update && !QUIET_UPDATES.test(m.update.sessionUpdate || '')))
      lastSignalAt = Date.now();
    switch (m.type) {
      case 'tabs':
        dockTabs = Array.isArray(m.tabs) ? m.tabs : [];
        pruneDockMaps();
        if (dockActive && m.active && m.active !== dockActive) switchDraft(m.active);
        dockActive = m.active || null;
        renderTabs();
        break;
      case 'status':
        if (m.state === 'starting') setBanner(m.text || 'Iniciando…', 'info');
        else if (m.state === 'ready') setBanner(null);
        else if (m.state === 'stopped') setBanner(m.text || 'O orquestrador parou.', 'error', [['Reiniciar', { type: 'restart' }]]);
        else if (m.state === 'noProviders') {
          setBanner(null);
          renderAccounts();
        }
        break;
      case 'session':
        executionPaused = !!m.paused;
        renderPauseExecution();
        renderOptions(m.configOptions);
        subtitleEl.textContent = m.subtitle || '';
        subtitleEl.hidden = !m.subtitle;
        document.body.dataset.engine = m.engine || '';
        engineKind = m.engine || '';
        orchestrators = m.orchestrators || [];
        modelCatalog = m.modelCatalog || modelCatalog;
        modelPolicy = m.modelPolicy || modelPolicy;
        renderModelLock();
        orchestrator = m.orchestrator;
        orchLabel = m.orchestratorName || '';
        effort = m.effort;
        gateModel = m.gate || '';
        gateEffort = m.gateEffort || 'auto';
        gateOptions = m.gateOptions || [];
        effortAuto = !!m.effortAuto;
        usage.plans = m.plans || {};
        quotas = m.quotas || [];
        subLimits = m.subLimits || subLimits;
        renderFallback(m.fallback);
        if (!settingsEl.hidden) renderSettings();
        renderModelBtn();
        if (!picker.hidden) renderPicker();
        if (!usagePop.hidden) renderUsagePop();
        break;
      case 'modelPolicySaved':
        modelPolicy = m.policy || {};
        renderModelLock();
        modelPolicyDraft = null;
        modelPolicyActions = [];
        modelPolicySaving = false;
        renderSettings();
        break;
      case 'modelPolicySaveError':
        modelPolicySaving = false;
        renderSettings();
        break;
      case 'note':
        add(el('div', 'note', esc(m.text)));
        break;
      case 'providers':
        providers = m.list || [];
        renderAccounts();
        renderUsage();
        break;
      case 'mentions':
        mentions = m.list || [];
        break;
      case 'replay':
        replay(m.events, !!m.live, m.liveAgents || []);
        break;
      case 'recent':
        renderRecent(m.list);
        break;
      case 'kb':
        kb = m;
        if (Array.isArray(m.tools) || Array.isArray(m.mcps)) {
          toolsmith = {
            tools: Array.isArray(m.tools) ? m.tools : toolsmith.tools,
            mcps: Array.isArray(m.mcps) ? m.mcps : toolsmith.mcps,
          };
        }
        enforceProjectScopes();
        renderSettings();
        break;
      case 'toolsmith':
        toolsmith = {
          tools: Array.isArray(m.tools) ? m.tools : [],
          mcps: Array.isArray(m.mcps) ? m.mcps : [],
        };
        if (!settingsEl.hidden) renderSettings();
        break;
      case 'kbBusy':
        kbBusy[m.key] = m.on;
        renderSettings();
        break;
      case 'kbResult':
        kbMsg[m.key] = { ok: m.ok, message: m.message };
        if (m.ok) drafts[m.key] = '';
        renderSettings();
        break;
      case 'settings':
        access = m.access;
        limitsCfg = m.limits || null;
        if (m.automation && typeof m.automation === 'object') automationCfg = m.automation;
        renderSettings();
        break;
      case 'showSettings':
        openSettings(m.tab, true);
        break;
      case 'showUsage':
        openPop(usagePop, true);
        break;
      case 'subUsage':
        usage.subs = m.usage || {};
        usage.loading = m.loading || [];
        usage.spend = Array.isArray(m.spend) ? m.spend : [];
        renderUsage();
        break;
      case 'showAccounts':
        openPop(accountsPop, true);
        break;
      case 'reset':
        executionPaused = false;
        reset(m.loading, m);
        renderPauseExecution();
        break;
      case 'loaded':
        loading = false;
        closeThought();
        turn = cur = null;
        scroll(true);
        break;
      case 'update':
        onUpdate(m.update || {});
        break;
      case 'permission':
        permission(m);
        break;
      case 'permissionsCancelled':
        permissionsCancelled();
        break;
      case 'pauseState':
        executionPaused = !!m.paused;
        renderPauseExecution();
        break;
      case 'busy':
        setBusy(m.busy);
        if (busy && Number(m.since) > 0 && Number(m.since) <= Date.now()) {
          busySince = Number(m.since);
          renderWorking();
        }
        break;
      case 'turnEnd':
        endTurn(m);
        break;
      case 'activeFile':
        activeFile = m.file;
        renderCtx();
        break;
      case 'queue':
        queue = Array.isArray(m.items) ? m.items : [];
        renderQueue();
        break;
      case 'turnCheckpoint':
        attachCheckpoint(m.id, m.files);
        break;
      case 'undoResult':
        handleUndoResult(m);
        break;
      case 'undoFileResult':
        handleUndoFileResult(m);
        break;
      case 'contextStats':
        contextStats = m;
        renderContextBadge();
        break;
      // a mensagem foi para a fila (a IA ainda respondia): o balão sai daqui e volta quando for a vez
      case 'retractUser': {
        const bubble = m.submission != null
          ? [...msgs.querySelectorAll('.user')].find((node) => node._submission === m.submission)
          : lastUser && lastUser._text === String(m.text || '') ? lastUser : null;
        if (bubble) {
          bubble.remove();
          if (lastUser === bubble) lastUser = null;
        }
        if (turn && turn._flow && !flowMgr.agentCount(turn._flow)) {
          flowMgr.removeFlow(turn._flow);
          turn._flow = null;
        }
        break;
      }
      case 'userBubble': {
        const rawAtts = Array.isArray(m.attachments) ? m.attachments : [];
        const imgs = [];
        let imgCount = 0;
        rawAtts.forEach((a) => {
          if (a && a.url) imgs.push({ url: a.url });
          else if (a && a.data && ALLOWED_IMG_MIME.has(String(a.mimeType || '').toLowerCase())) {
            imgs.push({ url: `data:${String(a.mimeType).toLowerCase()};base64,${a.data}` });
          } else if (a) {
            imgCount++;
          }
        });
        const bubbleText = String(m.text || '');
        addUser(bubbleText, m.label || null, imgs.length ? imgs : imgCount);
        if (orchestrator) flowMgr.createFlow(bubbleText);
        break;
      }
      case 'learnSuggestion':
        renderLearnSuggestion(m);
        break;
      case 'learningResult':
        handleLearningResult(m);
        break;
      case 'verifyStatus':
        renderVerifyStatus(m);
        break;
      case 'worktrees':
        worktrees = Array.isArray(m.items) ? m.items : [];
        renderWorktrees();
        break;
      case 'error': {
        const actions = m.login
          ? [['Fazer login no terminal', { type: 'login' }], ['Tentar de novo', { type: 'restart' }]]
          : m.running
          ? []
          : [['Reiniciar', { type: 'restart' }]];
        // junta versões, cotas e o fim do log num arquivo para mandar a quem for ajudar
        if (!m.login) actions.push(['Gerar diagnóstico', { type: 'diagnostics' }]);
        setBanner(m.message, 'error', actions);
        break;
      }
    }
  });

  setBusy(false);
  autosize();
  input.focus();
  post({ type: 'ready' });
})();
