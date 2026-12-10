(function () {
  'use strict';
  // a Central (hub.js) e as seções dividem a mesma webview: acquireVsCodeApi só pode ser chamado uma vez
  const vscode = window.__apoVs || (window.__apoVs = acquireVsCodeApi());
  // multi: todas as seções numa página só, abrindo e fechando no tamanho do conteúdo (uma rolagem só)
  const multiRoot = document.getElementById('side-all');
  const multi = !!multiRoot;
  const root = multiRoot || document.getElementById('side');
  const kind = document.body.dataset.kind || '';
  const post = (m) => vscode.postMessage(m);
  const U = window.ApoUtils || {};
  const esc = U.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const cssEsc = U.cssEsc || ((s) => String(s == null ? '' : s).replace(/([^\w-])/g, '\\$1'));
  const Md = window.ApoMd || null;
  const ST = { connected: 'conectado', disconnected: 'desconectado', missing: 'não instalado', checking: 'verificando…' };
  const AG_ST = { running: 'rodando', done: 'concluído', failed: 'falhou', killed: 'encerrado' };
  let lastHtml = '';

  function btn(label, action, attrs, cls) {
    let a = '';
    Object.keys(attrs || {}).forEach((k) => {
      a += ` data-${k}="${esc(attrs[k])}"`;
    });
    return `<button type="button" class="btn${cls ? ' ' + cls : ''}" data-key="${esc(action + (attrs && (attrs.id || attrs.name || attrs.index) ? '-' + (attrs.id || attrs.name || attrs.index) : ''))}" data-a="${esc(action)}"${a}>${esc(label)}</button>`;
  }

  function link(label, action, attrs) {
    let a = '';
    Object.keys(attrs || {}).forEach((k) => {
      a += ` data-${k}="${esc(attrs[k])}"`;
    });
    return `<button type="button" class="linkbtn" data-key="${esc(action + (attrs && (attrs.id || attrs.name) ? '-' + (attrs.id || attrs.name) : ''))}" data-a="${esc(action)}"${a}>${esc(label)}</button>`;
  }

  const inTab = document.body.dataset.intab === '1';

  function head(title, sub) {
    // na página única o título já está no cabeçalho da seção
    if (multi) return `<div class="side-top acc-sub"><div class="ag-row">${sub ? `<span>${esc(sub)}</span>` : ''}<span class="grow"></span>${link('abrir em aba', 'openSideTab')}${link('janela', 'popOutSideTab')}</div></div>`;
    const acts = inTab
      ? `<span class="grow"></span>${link('destacar janela', 'popOutSideTab')}`
      : `<span class="grow"></span>${link('aba', 'openSideTab')}${link('janela', 'popOutSideTab')}`;
    return `<div class="side-top"><div class="ag-row"><b>${esc(title)}</b>${acts}</div>${sub ? `<span>${esc(sub)}</span>` : ''}</div>`;
  }

  function elapsed(ms) {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' min';
    return Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
  }

  function agentRow(a) {
    const st = a.status || 'running';
    const started = Number(a.startedAt) || 0;
    const dur = !started ? '' : a.endedAt ? elapsed(Number(a.endedAt) - started) : elapsed(Date.now() - started);
    // o modelo fica à vista, ao lado do nome, e não perdido na linha de detalhes
    const model = a.model ? `<span class="side-tag ag-model" title="Modelo deste agente">${esc(a.model)}</span>` : '';
    let h = `<div class="ag st-${esc(st)}"><div class="ag-row"><span class="ag-dot"></span><b>${esc(a.role || 'agente')}</b>${model}<span class="ag-st">${esc(AG_ST[st] || st)}</span></div>`;
    if (a.task) h += `<div class="ag-task">${esc(a.task)}</div>`;
    const meta = [];
    if (a.engine) meta.push(a.engine);
    if (dur) meta.push(dur);
    const steps = Number(a.steps) || 0;
    if (steps) meta.push(steps + (steps === 1 ? ' passo' : ' passos'));
    if (a.session) meta.push(a.session);
    h += `<div class="ag-meta">${esc(meta.join(' · '))}</div>`;
    if (st === 'running' && a.activity) h += `<div class="ag-act">${esc(a.activity)}</div>`;
    return h + '</div>';
  }

  function renderAgents(s) {
    const active = s.active || [];
    const history = s.history || [];
    const defined = s.defined || [];
    const hub = s.projectHub || null;
    const orch = s.orchestrator ? 'orquestrador: ' + s.orchestrator + (s.orchestratorModel ? ' · agora: ' + s.orchestratorModel : '') : '';
    let h = head('Agentes', orch);
    if (hub && hub.enabled) {
      const roleTxt = hub.role === 'client' ? 'conectado ao orquestrador em outra janela' : 'orquestrador único ativo nesta janela';
      const channels = hub.channels || [];
      const chSt = { running: 'orquestrando', queued: 'na fila', idle: 'ocioso' };
      h += `<div class="sec"><div class="sec-h">Orquestrador do projeto<span class="grow"></span>${link('+ novo chat', 'newChatTab')}</div>`;
      h += `<div class="muted-line">${esc(hub.projectName || '')} · ${esc(roleTxt)}${Number(hub.queueLength) ? ` · ${Number(hub.queueLength)} na fila` : ''}</div>`;
      channels.forEach((c) => {
        const st = c.status || 'idle';
        const stCls = st === 'running' ? 'running' : st === 'queued' ? 'checking' : 'done';
        const openBtn = !c.isRemote ? link('abrir', 'focusChannel', { id: c.channelId }) : '<span class="side-tag">outra janela</span>';
        h += `<div class="ag st-${esc(stCls)}"><div class="ag-row"><span class="ag-dot"></span><b>${esc(c.label || c.channelId)}</b><span class="ag-st">${esc(chSt[st] || st)}</span>${openBtn}</div>`;
        if (c.lastPrompt) h += `<div class="ag-task">${esc(c.lastPrompt)}</div>`;
        h += '</div>';
      });
      h += '</div>';
    }
    h += `<div class="sec"><div class="sec-h">Ativos agora<span class="grow"></span>${link('abrir chat', 'openChat')}</div>`;
    if (!active.length) h += '<div class="muted-line">Nenhum agente rodando.</div>';
    active.forEach((a) => (h += agentRow(a)));
    h += '</div>';
    h += '<div class="sec"><div class="sec-h">Histórico</div>';
    if (!history.length) h += '<div class="muted-line">O que cada agente fez aparece aqui.</div>';
    history.forEach((a) => (h += agentRow(a)));
    h += '</div>';
    h += '<div class="sec"><div class="sec-h">Agentes disponíveis</div>';
    if (!defined.length) h += '<div class="muted-line">Nenhum agente definido em .claude/agents.</div>';
    defined.forEach((d) => {
      h += `<div class="item"><div class="item-t"><b>${esc(d.name)}</b><span class="side-tag">${d.scope === 'project' ? 'projeto' : 'global'}</span></div>${d.description ? `<div class="item-d">${esc(d.description)}</div>` : ''}</div>`;
    });
    return h + '</div>';
  }

  function renderAis(s) {
    const providers = s.providers || [];
    let h = head('IAs', 'contas conectadas ao Apotheosys');
    h += '<div class="sec">';
    providers.forEach((p) => {
      const off = p.status === 'connected' && p.enabled === false;
      const stCls = off ? 'off' : esc(String(p.status || 'unknown').replace(/[^\w-]/g, ''));
      const pid = esc(p.id);
      const limits = Array.isArray(p.limits) ? p.limits : [];
      // só a cota principal da IA marca a linha dela como sem cota (o Claude via Antigravity é outra cota)
      const outLim = !off && p.status === 'connected' ? limits.find((l) => l && l.exhausted && l.primary !== false) : null;
      const stText = off ? 'desligado' : outLim ? 'sem cota' + (outLim.until ? ', volta ' + outLim.until : '') : ST[p.status] || p.status;
      h += `<div class="ia${off ? ' off' : ''}${outLim ? ' out' : ''}"><div class="ia-row"><span class="acct-dot st-${outLim ? 'out' : stCls}"></span><b>${esc(p.name)}</b><span class="ia-st${outLim ? ' q-out' : ''}">${esc(stText)}</span>`;
      if (p.status === 'connected') {
        h += `<button type="button" role="switch" aria-checked="${off ? 'false' : 'true'}" aria-label="${off ? 'Ligar' : 'Desligar'} ${esc(p.name)}" class="switch small${off ? '' : ' on'}" data-key="prov-${pid}" data-a="toggleProvider" data-id="${pid}" data-on="${off ? 'true' : 'false'}"><span></span></button>`;
      }
      if (p.status === 'disconnected') h += `<button type="button" class="linkbtn" data-key="login-${pid}" data-a="login" data-id="${pid}">conectar</button>`;
      if (p.status === 'missing') h += `<button type="button" class="linkbtn" data-key="install-${pid}" data-a="install" data-id="${pid}">instalar</button>`;
      h += '</div>';
      const sideBar = (util) => `<div class="ubar"><div class="ubar-fill${util > 0.8 ? ' warn' : util > 0.5 ? ' mid' : ''}" data-w="${Math.round(util * 1000) / 10}"></div></div>`;
      const accts = !off && p.status === 'connected' && Array.isArray(p.accounts) && p.accounts.length ? U.accountsHtml(p, sideBar) : '';
      if (accts) h += accts;
      else
        (off ? [] : limits).forEach((l) => {
          if (!l) return;
          const util = l.exhausted ? 1 : Math.min(1, Math.max(0, Number(l.utilization) || 0));
          const txt = U.quotaText ? U.quotaText(l) : l.exhausted ? 'esgotado' : Math.round(util * 100) + '%';
          h += `<div class="lim-row"><span>${esc(l.label)}</span><span class="${l.exhausted ? 'q-out' : ''}">${esc(txt)}</span></div>${sideBar(util)}`;
          if (l.forecast) h += `<div class="lim-fc${/acaba/.test(l.forecast) ? ' soon' : ''}">${esc(l.forecast)}</div>`;
        });
      h += '</div>';
    });
    h += '</div>';
    h += `<div class="side-actions">${btn('Conectar outra IA', 'connectOther', {}, 'primary big')}${btn('Gerenciar contas', 'accounts', {}, 'big')}${btn('Atualizar uso', 'refreshUsageNow', {}, 'big')}${btn('Uso detalhado', 'usage', {}, 'big')}</div>`;
    return h;
  }

  function renderConfig(s) {
    const effText = s.effort ? (U.EFF_LABEL && U.EFF_LABEL[s.effort] ? U.EFF_LABEL[s.effort] : s.effort) : '';
    let h = head('Configuração', 'o que os agentes podem fazer');
    h += '<div class="sec"><div class="sec-h">Orquestrador</div>';
    h += `<div class="kv"><span>Modelo</span><b>${esc(s.orchestrator || '-')}${effText ? ` <i>${esc(String(effText).toLowerCase())}</i>` : ''}</b></div>`;
    h += `<div class="kv"><span>Autonomia</span><b>${esc(s.autonomy || '')}</b></div>`;
    h += `<div class="kv"><span>Acesso</span><b class="${s.accessLevel === 'full' ? 'danger' : ''}">${esc(s.accessLabel || '')}</b></div>`;
    if (s.fallback) h += `<div class="kv warn"><span>Reserva</span><b>${esc(s.fallback)}</b></div>`;
    h += '</div><div class="sec"><div class="sec-h">Conhecimento</div>';
    h += `<div class="kv"><span>Regras ativas</span><b>${Number(s.rulesActive) || 0}</b></div>`;
    h += `<div class="kv"><span>Memórias</span><b>${Number(s.memories) || 0}</b></div>`;
    h += `<div class="kv"><span>Skills ativas</span><b>${Number(s.skills) || 0}</b></div></div>`;
    h += '<div class="side-actions">';
    h += btn('Acesso e permissões', 'settings', { tab: 'acesso' }, 'big');
    h += btn('Limites', 'settings', { tab: 'limites' }, 'big');
    h += btn('Modelos permitidos', 'settings', { tab: 'modelos' }, 'big');
    h += btn('Memória', 'settings', { tab: 'memoria' }, 'big');
    h += btn('Regras', 'rules', {}, 'big');
    h += btn('Configurações do VS Code', 'vscodeSettings', {}, 'big');
    return h + '</div>';
  }

  function renderSkills(s) {
    const skills = s.skills || [];
    const mcps = s.mcps || [];
    const tools = s.tools || [];
    let h = head('Skills e MCP', 'o que a IA pode usar');
    h += `<div class="sec"><div class="sec-h">Skills<span class="grow"></span>${link('gerenciar', 'settings', { tab: 'skills' })}</div>`;
    if (!skills.length) h += '<div class="muted-line">Nenhuma skill encontrada.</div>';
    skills.forEach((k) => {
      h += `<div class="item${k.enabled ? '' : ' off'}"><div class="item-t"><b>${esc(k.name)}</b><span class="side-tag">${k.enabled ? 'ativa' : 'desligada'}</span><span class="grow"></span>${link('abrir', 'skillOpen', { name: k.name })}</div>${k.description ? `<div class="item-d">${esc(k.description)}</div>` : ''}</div>`;
    });
    h += `</div><div class="sec"><div class="sec-h">Servidores MCP<span class="grow"></span>${link('gerenciar', 'settings', { tab: 'ferramentas' })}</div>`;
    if (!mcps.length) h += '<div class="muted-line">Nenhum servidor MCP próprio. Peça no chat para a IA conectar um.</div>';
    mcps.forEach((m) => {
      h += `<div class="item${m.approved ? '' : ' off'}"><div class="item-t"><b>${esc(m.name)}</b><span class="side-tag">${m.enabled === false ? 'desligado' : m.approved ? 'aprovado' : 'aguardando'}</span></div>${m.description ? `<div class="item-d">${esc(m.description)}</div>` : ''}</div>`;
    });
    h += '</div><div class="sec"><div class="sec-h">Ferramentas criadas pela IA</div>';
    if (!tools.length) h += '<div class="muted-line">Nenhuma ferramenta criada ainda.</div>';
    tools.forEach((t) => {
      h += `<div class="item${t.approved ? '' : ' off'}"><div class="item-t"><b>${esc(t.name)}</b><span class="side-tag">${t.approved ? 'aprovada' : 'aguardando'}</span></div>${t.description ? `<div class="item-d">${esc(t.description)}</div>` : ''}</div>`;
    });
    return h + '</div>';
  }

  function renderVault(s) {
    let h = head('Cofre', 'segredos guardados com segurança');
    if (s.unavailable) return h + `<div class="sec"><div class="muted-line">${esc(s.unavailable)}</div></div>`;
    const list = s.items || [];
    h += `<div class="side-actions">${btn('Adicionar segredo', 'vaultAdd', {}, 'primary big')}</div>`;
    h += '<div class="sec"><div class="sec-h">Segredos</div>';
    if (!list.length) h += '<div class="muted-line">Nenhum segredo guardado. Os valores nunca aparecem aqui, só os nomes.</div>';
    list.forEach((v) => {
      h += `<div class="item"><div class="item-t"><b>${esc(v.name)}</b><span class="grow"></span>${link('remover', 'vaultRemove', { name: v.name })}</div>${v.description ? `<div class="item-d">${esc(v.description)}</div>` : ''}${v.when ? `<div class="item-d">${esc(v.when)}</div>` : ''}</div>`;
    });
    return h + '</div>';
  }

  function panelBody(p) {
    let h = '';
    if (p.kind === 'html') return `<div class="panel-html">${p.html || ''}</div>`;
    if (p.content) h += `<div class="panel-md">${Md && Md.md ? Md.md(p.content) : esc(p.content)}</div>`;
    if (p.kind === 'list') {
      (p.items || []).forEach((it) => {
        h += `<div class="item"><div class="item-t"><b>${esc(it.title)}</b></div>${it.description ? `<div class="item-d">${esc(it.description)}</div>` : ''}</div>`;
      });
    }
    if (p.kind === 'commands') {
      h += '<div class="cmd-grid">';
      (p.commands || []).forEach((c, i) => {
        h += `<button type="button" class="btn" data-key="cmd-${esc(p.id)}-${i}" data-a="runCommand" data-panel="${esc(p.id)}" data-index="${i}" title="${c.allowed ? 'Roda o comando ' + esc(c.command) : 'Comando não permitido: ' + esc(c.command)}"${c.allowed ? '' : ' disabled'}>${esc(c.label)}</button>`;
      });
      h += '</div>';
    }
    return h;
  }

  function renderPanels(s) {
    const panels = s.panels || [];
    let h = s.only ? '' : head('Painéis', 'criados pela IA para você');
    if (!panels.length) return h + '<div class="sec"><div class="muted-line">Nenhum painel ainda. Peça no chat, por exemplo: crie um painel com os atalhos do meu projeto.</div></div>';
    panels.forEach((p) => {
      h += `<div class="sec panel"><div class="sec-h"><b class="panel-t">${esc(p.title)}</b><span class="grow"></span>`;
      if (!s.only) h += link('abrir em aba', 'openTab', { id: p.id });
      h += link('remover', 'removePanel', { id: p.id });
      h += `</div>${panelBody(p)}</div>`;
    });
    return h;
  }

  const RENDER = { agents: renderAgents, ais: renderAis, config: renderConfig, skills: renderSkills, vault: renderVault, panels: renderPanels };

  const SECTIONS = [
    ['agents', 'Agentes'],
    ['config', 'Configuração'],
    ['skills', 'Skills e MCP'],
    ['vault', 'Cofre'],
    ['panels', 'Painéis'],
  ];
  const SECTION_KINDS = new Set(SECTIONS.map(([k]) => k));
  const lastByKind = {};
  const saved = (vscode.getState && vscode.getState()) || {};
  const openKinds = new Set(Array.isArray(saved.sideOpen) ? saved.sideOpen.filter((k) => RENDER[k] && SECTION_KINDS.has(k)) : []);

  function syncOpen() {
    const cur = (vscode.getState && vscode.getState()) || {};
    if (vscode.setState) vscode.setState({ ...cur, sideOpen: [...openKinds] });
    post({ type: 'sideSections', open: [...openKinds] });
  }

  function buildSections() {
    let h = '';
    SECTIONS.forEach(([k, title]) => {
      const open = openKinds.has(k);
      h += `<section class="acc${open ? ' open' : ''}" data-kind="${k}"><button type="button" class="acc-h" data-key="acc-${k}" data-acc="${k}" aria-expanded="${open}" aria-controls="acc-b-${k}"><span class="acc-chev" aria-hidden="true"></span>${esc(title)}</button><div class="acc-b" id="acc-b-${k}"${open ? '' : ' hidden'}><div class="muted-line">Carregando…</div></div></section>`;
    });
    root.innerHTML = h;
  }

  function toggleSection(k) {
    const sec = root.querySelector(`.acc[data-kind="${cssEsc(k)}"]`);
    if (!sec) return;
    const open = !openKinds.has(k);
    if (open) openKinds.add(k);
    else openKinds.delete(k);
    sec.classList.toggle('open', open);
    sec.querySelector('.acc-h').setAttribute('aria-expanded', String(open));
    sec.querySelector('.acc-b').hidden = !open;
    syncOpen();
  }

  function render(s, k) {
    if (!s || typeof s !== 'object') return;
    const which = multi ? k : kind;
    const fn = RENDER[which];
    if (!fn) return;
    const target = multi ? root.querySelector(`#acc-b-${cssEsc(which)}`) : root;
    if (!target) return;
    const h = fn(s);
    if (multi ? lastByKind[which] === h : h === lastHtml) return;
    if (multi) lastByKind[which] = h;
    else lastHtml = h;
    const scrollTop = window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
    const ae = document.activeElement;
    const focusKey = ae && target.contains(ae) && ae.dataset ? ae.dataset.key || '' : '';
    target.innerHTML = h;
    target.querySelectorAll('[data-w]').forEach((e) => {
      const w = Number(e.dataset.w);
      e.style.width = (Number.isFinite(w) ? Math.min(100, Math.max(0, w)) : 0) + '%';
    });
    window.scrollTo(0, scrollTop);
    if (focusKey) {
      const el = target.querySelector(`[data-key="${cssEsc(focusKey)}"]`);
      if (el) el.focus({ preventScroll: true });
    }
  }

  root.addEventListener('click', (e) => {
    const acc = e.target.closest('[data-acc]');
    if (acc && multi) {
      toggleSection(acc.dataset.acc);
      return;
    }
    const t = e.target.closest('[data-a]');
    if (!t || t.disabled) return;
    const msg = { type: t.dataset.a };
    ['id', 'on', 'tab', 'name', 'panel', 'index'].forEach((k) => {
      if (t.dataset[k] !== undefined) msg[k] = t.dataset[k];
    });
    if (multi) {
      const sec = t.closest('.acc');
      if (!sec) return;
      msg.kind = sec.dataset.kind;
    }
    post(msg);
  });

  // arrastar os cartões de conta (seção IAs) para mudar a ordem de uso
  if (U.wireAccountDrag) U.wireAccountDrag(root, (m) => post(multi ? { ...m, kind: 'ais' } : m));

  window.addEventListener('message', (ev) => {
    if (!ev.data || typeof ev.data !== 'object') return;
    if (ev.data.type !== 'state') return;
    if (multi) {
      if (ev.data.kind) render(ev.data.state, String(ev.data.kind));
    } else render(ev.data.state);
  });

  if (multi) {
    buildSections();
    syncOpen();
  } else post({ type: 'ready' });
})();
