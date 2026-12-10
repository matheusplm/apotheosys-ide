(function () {
  'use strict';

  const ESC_MAP = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ESC_MAP[c]);
  }

  function cssEsc(s) {
    const str = String(s == null ? '' : s);
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return str.replace(/([^\w-])/g, '\\$1');
  }

  function normText(s) {
    return String(s == null ? '' : s)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  }

  function safeHref(u) {
    const raw = String(u == null ? '' : u).trim();
    if (!raw) return null;
    if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
    const compact = raw.replace(/\s+/g, '');
    if (compact.startsWith('//')) return null;
    if (/^(https?|mailto):/i.test(compact)) return raw;
    if (/^[a-z][a-z0-9+.-]*:/i.test(compact)) return null;
    return raw;
  }

  // A turn has one orchestrator usage and separate bridge-agent receipts. Combine
  // once for display, including replay; retain original receipts for persistence.
  function usageWithAgents(usage, agents) {
    const rows = Object.entries(agents || {}).filter(([, a]) => a && a.tokens > 0);
    if (!usage && !rows.length) return null;
    const out = { ...(usage || {}), byModel: {} };
    const number = (v) => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0;
    for (const [name, value] of Object.entries((usage && usage.byModel) || {})) out.byModel[name] = { ...value };
    for (const [engine, agent] of rows) {
      for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'thought']) out[field] = number(out[field]) + number(agent[field]);
      if (agent.costUsd != null && (number(agent.costUsd) > 0 || (agent.byModel && !agent.costIncomplete))) out.costUsd = number(out.costUsd) + number(agent.costUsd);
      if (agent.costIncomplete || !agent.byModel || agent.costUsd == null) out.costIncomplete = true;
      const models = agent.byModel && Object.keys(agent.byModel).length ? agent.byModel : { [`${engine.toUpperCase()} (agentes; modelo não registrado)`]: { tokens: agent.tokens } };
      for (const [name, value] of Object.entries(models)) {
        const model = out.byModel[name] || (out.byModel[name] = { tokens: 0, costUsd: 0 });
        model.tokens = number(model.tokens) + number(value.tokens);
        model.costUsd = number(model.costUsd) + number(value.costUsd);
      }
    }
    return out;
  }

  // Quanto o turno poupou por ter passado trabalho a agentes mais baratos. Base: o custo por token
  // do próprio orquestrador neste turno. Agente sem custo informado (Gemini, GPT pela assinatura)
  // gasta outra cota: conta inteiro como poupado da cota do orquestrador. Estimativa, não fatura.
  function turnSavings(usage, agents) {
    const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
    const u = usage || {};
    const orchTokens = num(u.input) + num(u.output) + num(u.cacheRead) + num(u.cacheWrite);
    const rate = orchTokens && num(u.costUsd) ? num(u.costUsd) / orchTokens : 0;
    let tokens = 0;
    let saved = 0;
    let otherQuota = 0;
    for (const [engine, a] of Object.entries(agents || {})) {
      if (!a || !num(a.tokens)) continue;
      const models = a.byModel && Object.keys(a.byModel).length ? a.byModel : { [engine]: { tokens: a.tokens, costUsd: a.costIncomplete ? null : a.costUsd } };
      for (const m of Object.values(models)) {
        const t = num(m.tokens);
        if (!t) continue;
        const known = m.costUsd != null && num(m.costUsd) > 0;
        if (known) {
          const diff = t * rate - num(m.costUsd);
          if (diff <= 0) continue;
          saved += diff;
        } else {
          saved += t * rate;
          otherQuota += t;
        }
        tokens += t;
      }
    }
    return tokens ? { tokens, savedUsd: rate ? saved : null, otherQuota } : null;
  }

  const EFF_LABEL = {
    minimal: 'Mínimo',
    low: 'Baixo',
    medium: 'Médio',
    high: 'Alto',
    max: 'Máximo',
    xhigh: 'Extra alto',
  };

  const ALLOWED_IMG_MIME = new Set([
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
  ]);

  function fmtBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let idx = 0;
    let val = n;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    if (idx === 0) return `${Math.round(val)} B`;
    return `${val.toFixed(1).replace('.', ',')} ${units[idx]}`;
  }

  function fmtDuration(ms) {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}min ${s % 60}s`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return `${h}h ${m}min`;
  }

  function clamp01(p) {
    const n = Number(p);
    if (!Number.isFinite(n)) return 0;
    return Math.min(1, Math.max(0, n));
  }

  function quotaDisplay(utilization, provider) {
    const used = clamp01(utilization);
    const usedPercent = Math.round(used * 100);
    const usedText = `${usedPercent}% usado`;
    if (provider !== 'gpt') return { used, fill: used, shortText: `${usedPercent}%`, detailText: usedText };
    const remainingText = `${100 - usedPercent}% restante`;
    return { used, fill: 1 - used, shortText: remainingText, detailText: `${remainingText} · ${usedText}` };
  }

  function quotaText(l, provider) {
    if (!l || typeof l !== 'object') return '';
    if (l.exhausted) {
      const until = String(l.until || l.untilText || '').trim();
      return 'esgotado' + (until ? ', volta ' + until : '');
    }
    const display = quotaDisplay(l.utilization, provider);
    return provider === 'gpt' ? display.detailText : display.shortText;
  }

  function isSafeImageSrc(u) {
    const s = String(u == null ? '' : u).trim();
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return false;
    if (/^data:/i.test(s)) return /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(s);
    return /^(https:|vscode-resource:|vscode-webview-resource:|vscode-webview:)/i.test(s);
  }

  function archiveCount(liveCount, max, chunk) {
    const n = Math.floor(Number(liveCount) || 0);
    const lim = Math.max(1, Math.floor(Number(max) || 0));
    if (n <= lim) return 0;
    const step = Math.max(1, Math.floor(Number(chunk) || 1));
    return Math.min(n - 1, Math.max(step, n - lim));
  }

  function focusSignature(node, skip) {
    if (!node || !node.dataset) return '';
    const ignore = new Set(['on'].concat(skip || []));
    const parts = [];
    Object.keys(node.dataset)
      .sort()
      .forEach((k) => {
        if (ignore.has(k)) return;
        const attr = 'data-' + k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
        parts.push(`[${attr}="${cssEsc(node.dataset[k])}"]`);
      });
    if (!parts.length) return '';
    return String(node.tagName || '').toLowerCase() + parts.join('');
  }

  // ---------- contas de cada IA (Central e painel lateral) ----------
  // Lista de cartões: cada conta com as barras dela. Arrastar pela alça muda a ordem de uso.
  // p.accounts: [{ id, pos, label, inUse, exhausted, until, five, week, extra, ago }]
  // barHtml(used, fill) desenha a barra e colore o alerta pelo consumo.
  function accountsHtml(p, barHtml) {
    const list = Array.isArray(p.accounts) ? p.accounts : [];
    if (!list.length || p.status !== 'connected' || p.enabled === false) return '';
    const pid = esc(p.id);
    const machineWide = p.id === 'gemini';
    let h = `<div class="acct-list" data-prov="${pid}">`;
    h += `<div class="acct-list-h"><span>Contas${list.length > 1 ? ' · arraste para mudar a ordem de uso' : ''}</span><button type="button" class="linkbtn" data-key="acct-add-${pid}" data-a="addAccount" data-id="${pid}">+ conta</button></div>`;
    list.forEach((x) => {
      const key = `${p.id}:${x.id}`;
      const st = x.exhausted ? 'sem cota' + (x.until ? ', volta ' + x.until : '') : x.inUse ? 'em uso' : '';
      h += `<div class="acct-card${x.inUse ? ' in-use' : ''}${x.exhausted ? ' out' : ''}" draggable="${list.length > 1 ? 'true' : 'false'}" data-acct="${esc(x.id)}" title="${esc(x.ago ? 'uso lido ' + x.ago : x.loading ? 'lendo o uso desta conta…' : 'uso desta conta ainda não lido')}">`;
      h += '<div class="acct-card-row">';
      if (list.length > 1) h += '<span class="acct-grip" aria-hidden="true">⠿</span>';
      h += `<span class="acct-pos">${esc(String(x.pos))}</span><b class="acct-label">${esc(x.label)}</b>`;
      if (st) h += `<span class="acct-st${x.exhausted ? ' q-out' : ''}">${esc(st)}</span>`;
      h += '<span class="grow"></span>';
      if (!x.inUse) h += `<button type="button" class="linkbtn" data-key="acct-use-${esc(key)}" data-a="useAccount" data-id="${esc(key)}">usar agora</button>`;
      if (x.id !== 'machine') h += `<button type="button" class="acct-x" data-key="acct-rm-${esc(key)}" data-a="removeAccount" data-id="${esc(key)}" title="Remover esta conta" aria-label="Remover a conta ${esc(x.label)}">×</button>`;
      h += '</div>';
      const reading = x.five == null && x.week == null && !x.exhausted;
      if (reading && x.loading) h += '<div class="acct-reading">lendo o uso…</div>';
      else if (reading) {
        const why = x.error ? `sem leitura: ${esc(x.error)}${x.checkedAt ? ', tentado ' + esc(x.checkedAt) : ''}` : 'sem leitura ainda';
        const retry = p.id === 'claude' || x.inUse ? ` <button type="button" class="linkbtn" data-key="acct-retry-${esc(key)}" data-a="${x.inUse ? 'refreshUsageNow' : 'retryAccountUsage'}" data-id="${esc(key)}">tentar de novo</button>` : '';
        h += `<div class="acct-reading">${why}${retry}</div>`;
      }
      else {
        const rows = [
          ['5h', x.five],
          ['Semana', x.week],
        ];
        // cota separada do Claude/GPT pelo Antigravity: as duas janelas (a semana costuma ser a que enche)
        if (x.extra != null) rows.push(['Claude/GPT · 5h', x.extra]);
        if (x.extraWeek != null) rows.push(['Claude/GPT · semana', x.extraWeek]);
        rows.forEach(([label, v]) => {
          if (v == null) return;
          const display = quotaDisplay(v, p.id);
          const text = p.id === 'gpt' ? display.detailText : display.shortText;
          h += `<div class="lim-row acct-lim"><span>${esc(label)}</span><span>${esc(text)}</span></div>${barHtml(display.used, display.fill)}`;
        });
      }
      h += '</div>';
    });
    if (list.length > 1) h += `<div class="acct-hint">${machineWide ? 'A ordem do Gemini vale para a máquina toda.' : 'A ordem vale para esta janela.'} Quando a conta em uso acaba, segue a próxima.</div>`;
    return h + '</div>';
  }

  // arrastar e soltar os cartões de conta; ao soltar, manda a nova ordem
  function wireAccountDrag(root, post) {
    let dragged = null;
    root.addEventListener('dragstart', (e) => {
      const card = e.target.closest && e.target.closest('.acct-card[draggable="true"]');
      if (!card) return;
      dragged = card;
      card.classList.add('dragging');
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', card.dataset.acct);
      } catch {}
    });
    root.addEventListener('dragover', (e) => {
      if (!dragged) return;
      const card = e.target.closest && e.target.closest('.acct-card');
      if (!card || card === dragged || card.parentNode !== dragged.parentNode) return;
      e.preventDefault();
      const r = card.getBoundingClientRect();
      const before = e.clientY < r.top + r.height / 2;
      card.parentNode.insertBefore(dragged, before ? card : card.nextSibling);
    });
    root.addEventListener('drop', (e) => {
      if (dragged) e.preventDefault();
    });
    root.addEventListener('dragend', () => {
      if (!dragged) return;
      const list = dragged.closest('.acct-list');
      dragged.classList.remove('dragging');
      dragged = null;
      if (!list) return;
      const order = [...list.querySelectorAll('.acct-card')].map((c) => c.dataset.acct);
      post({ type: 'reorderAccounts', id: list.dataset.prov, order: order.join(',') });
    });
  }

  window.ApoUtils = {
    usageWithAgents,
    turnSavings,
    accountsHtml,
    wireAccountDrag,
    esc,
    cssEsc,
    normText,
    safeHref,
    EFF_LABEL,
    ALLOWED_IMG_MIME,
    fmtBytes,
    fmtDuration,
    clamp01,
    quotaDisplay,
    quotaText,
    isSafeImageSrc,
    archiveCount,
    focusSignature,
  };
})();
