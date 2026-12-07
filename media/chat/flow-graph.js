(function () {
  'use strict';

  const SVGNS = 'http://www.w3.org/2000/svg';
  const U = window.ApoUtils || {};
  const fmtDuration = U.fmtDuration || ((ms) => {
    const s = Math.max(0, Math.round((Number(ms) || 0) / 1000));
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}min ${s % 60}s`;
  });
  const normText = U.normText || ((s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, ''));

  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  function normRole(s) {
    return normText(s).replace(/[^a-z0-9]+/g, ' ').trim();
  }

  function createFlowManager(deps) {
    const flows = new Set();
    const subNodes = new Map();
    let tickTimer = null;

    function hasAnyRunning() {
      let running = false;
      flows.forEach((f) => {
        if (!f.el || !f.el.isConnected) {
          if (f.ro) f.ro.disconnect();
          flows.delete(f);
          return;
        }
        if (running) return;
        f.nodes.forEach((n) => {
          if (n.status === 'running') running = true;
        });
      });
      return running;
    }

    function syncTimer() {
      const need = hasAnyRunning();
      if (need && !tickTimer) {
        tickTimer = setInterval(() => {
          let stillRunning = false;
          flows.forEach((f) => {
            if (!f.el || !f.el.isConnected) {
              if (f.ro) f.ro.disconnect();
              flows.delete(f);
              return;
            }
            f.nodes.forEach((n) => {
              if (n.status === 'running') {
                stillRunning = true;
                paintNode(n);
              }
            });
          });
          if (!stillRunning && tickTimer) {
            clearInterval(tickTimer);
            tickTimer = null;
          }
        }, 1000);
      } else if (!need && tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    }

    function scheduleDraw(f) {
      if (!f || f.drawQueued) return;
      f.drawQueued = true;
      requestAnimationFrame(() => {
        f.drawQueued = false;
        drawFlow(f);
      });
    }

    function subOverLimit(n) {
      if (!n.subId || n.status !== 'running') return '';
      const lim = deps.getSubLimits() || {};
      const mins = (Date.now() - n.start) / 60000;
      if (lim.maxMinutes && mins > lim.maxMinutes) return `passou de ${lim.maxMinutes} min`;
      if (lim.maxSteps && n.actions > lim.maxSteps) return `passou de ${lim.maxSteps} passos`;
      return '';
    }

    function paintNode(n) {
      const warn = subOverLimit(n);
      n.el.className =
        `fnode eng-${n.eng || 'x'} st-${n.status}` +
        (n.root ? ' root' : '') +
        (n.id === 'gate' ? ' gate' : '') +
        (n.final ? ' final' : '') +
        (n.open ? ' open' : '') +
        (n.tool ? ' clickable' : '') +
        (warn ? ' warn' : '') +
        (n.killed ? ' killed' : '');
      if (n.tool) {
        n.el.setAttribute('tabindex', '0');
        n.el.setAttribute('role', 'button');
        n.el.setAttribute('aria-expanded', n.open ? 'true' : 'false');
      } else {
        n.el.removeAttribute('tabindex');
        n.el.removeAttribute('role');
        n.el.removeAttribute('aria-expanded');
      }
      n.titleEl.textContent = n.title || '';
      if (n.modelEl || n.model) {
        if (!n.modelEl) {
          n.modelEl = el('span', 'fn-model');
          n.titleEl.after(n.modelEl);
        }
        n.modelEl.textContent = n.model || '';
        n.modelEl.hidden = !n.model;
      }
      let subLabel = n.sub || '';
      if (n.tool) {
        if (n.status === 'running') {
          subLabel = (n.subId && n.activity) ? n.activity : n.sub || 'em andamento';
        } else if (n.status === 'done') {
          subLabel = n.sub && !n.subId ? `concluído · ${n.sub}` : 'concluído';
        } else if (n.status === 'stopped') {
          subLabel = 'encerrado (sem erro)';
        } else if (n.status === 'failed') {
          subLabel = n.sub && !n.subId ? `falhou · ${n.sub}` : 'falhou';
        }
      }
      if (n.why && !n.whyEl) {
        n.whyEl = el('div', 'fn-why');
        n.subEl.after(n.whyEl);
      }
      if (n.whyEl) n.whyEl.textContent = n.why ? `por quê: ${n.why}` : '';
      n.subEl.textContent = warn
        ? `⚠ ${warn}${n.activity ? ' · ' + n.activity : ''}`
        : subLabel;
      n.stEl.textContent = n.status === 'done' ? '✓' : n.status === 'stopped' ? '■' : n.status === 'failed' ? '✕' : '';
      const parts = [];
      if (n.actions) parts.push(`${n.actions} ${n.subId ? (n.actions === 1 ? 'passo' : 'passos') : n.actions === 1 ? 'ação' : 'ações'}`);
      if (n.tokens) parts.push(`${deps.fmt(n.tokens)} ${n.subId ? 'de contexto' : 'tokens'}`);
      if (!n.final && !n.request && n.status !== 'idle' && n.status !== 'skipped') parts.push(fmtDuration((n.end || Date.now()) - n.start));
      n.statsEl.textContent = parts.join(' · ');
      n.el.title =
        n.status === 'running' && n.activity
          ? `Agora: ${n.activity}`
          : n.status === 'done' && n.tool
          ? `Concluído${n.sub ? ': ' + n.sub : ''}`
          : n.status === 'stopped' && n.tool
          ? 'Encerrado antes do fim (não houve erro)'
          : n.status === 'failed' && n.tool
          ? `Falhou com erro${n.activity ? ': ' + n.activity : ''}`
          : n.sub || '';
      let kill = n.killEl;
      if (n.subId && n.status === 'running') {
        if (!kill) {
          kill = el('button', 'fn-kill', '■');
          kill.type = 'button';
          kill.title = 'Encerrar este subagente';
          kill.setAttribute('aria-label', 'Encerrar subagente ' + (n.title || ''));
          kill.addEventListener('click', (e) => {
            e.stopPropagation();
            deps.post({ type: 'killSubagent', id: n.subId });
          });
          kill.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') e.stopPropagation();
          });
          n.topEl.appendChild(kill);
          n.killEl = kill;
        } else {
          kill.setAttribute('aria-label', 'Encerrar subagente ' + (n.title || ''));
        }
      } else if (kill) {
        kill.remove();
        n.killEl = null;
      }
    }

    function toggleDetail(f, n) {
      if (!n.tool) return;
      const opening = !n.open;
      f.nodes.forEach((x) => {
        if (x.tool) {
          x.open = false;
          x.tool.node.hidden = true;
          paintNode(x);
        }
      });
      if (opening) {
        n.open = true;
        n.tool.node.hidden = false;
        n.tool.node.classList.add('open');
        const head = n.tool.node.querySelector('.tool-head');
        if (head) head.setAttribute('aria-expanded', 'true');
        paintNode(n);
      }
    }

    function prettyModel(m) {
      const s = String(m || '').trim();
      if (!s) return '';
      const c = s.match(/(opus|sonnet|haiku|fable)[-_ ]?(\d+)?(?:[-_.](\d+))?/i);
      if (c) {
        const name = c[1].charAt(0).toUpperCase() + c[1].slice(1).toLowerCase();
        const ver = c[2] ? (c[3] && c[3].length <= 2 ? `${c[2]}.${c[3]}` : c[2]) : '';
        return ver ? `${name} ${ver}` : name;
      }
      return s.replace(/^gemini-/, 'Gemini ').replace(/_/g, '-');
    }

    function makeNode(f, id, o) {
      const n = Object.assign({ id, f, start: Date.now(), end: null, actions: 0, tokens: 0 }, o);
      n.el = el(
        'div',
        'fnode',
        '<div class="fn-top"><span class="fn-dot"></span><span class="fn-title"></span><span class="fn-st"></span></div><div class="fn-sub"></div><div class="fn-stats"></div>'
      );
      n.topEl = n.el.querySelector('.fn-top');
      n.titleEl = n.el.querySelector('.fn-title');
      n.subEl = n.el.querySelector('.fn-sub');
      n.stEl = n.el.querySelector('.fn-st');
      n.statsEl = n.el.querySelector('.fn-stats');
      n.killEl = null;
      if (n.tool) {
        n.el.setAttribute('tabindex', '0');
        n.el.setAttribute('role', 'button');
        n.el.addEventListener('click', () => toggleDetail(f, n));
        n.el.addEventListener('keydown', (e) => {
          if (e.target !== n.el) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleDetail(f, n);
          }
        });
      }
      f.nodes.set(id, n);
      paintNode(n);
      syncTimer();
      return n;
    }

    function addRow(f, nodes, agents) {
      const r = el('div', 'flow-row');
      nodes.forEach((n) => r.appendChild(n.el));
      f.rowsEl.appendChild(r);
      f.rows.push({ el: r, nodes, agents: !!agents });
      scheduleDraw(f);
    }

    function agentCount(f) {
      if (!f) return 0;
      let n = 0;
      f.nodes.forEach((x) => x.tool && n++);
      return n;
    }

    function rootPhase(f) {
      if (!f) return;
      const root = f.nodes.get('root');
      if (!root || root.status !== 'running') return;
      const agents = [...f.nodes.values()].filter((x) => x.tool);
      root.sub = !agents.length
        ? 'analisando o pedido'
        : f.waiting
        ? 'esperando os subagentes voltarem'
        : agents.some((x) => x.status === 'running')
        ? 'distribuindo e acompanhando'
        : 'juntando as respostas';
      paintNode(root);
    }

    // Porta de entrada no desenho: pedido -> porta -> orquestrador, ou porta -> resposta (e o
    // orquestrador fica apagado ao lado, para ficar claro que não foi chamado).
    function gate(f, info) {
      if (!f || !info) return;
      const root = f.nodes.get('root');
      if (!root) return;
      let n = f.nodes.get('gate');
      if (!n) {
        n = makeNode(f, 'gate', { title: 'Porta de entrada', eng: 'claude', status: 'running', root: true });
        const row = el('div', 'flow-row');
        row.appendChild(n.el);
        const at = f.rows.findIndex((r) => r.nodes.includes(root));
        f.rowsEl.insertBefore(row, f.rows[at].el);
        f.rows.splice(at, 0, { el: row, nodes: [n], agents: false });
        f.gated = true;
      }
      const state = info.state;
      f.gateState = state;
      n.model = prettyModel(info.model);
      if (info.provider) n.eng = info.provider;
      n.sub =
        state === 'checking' ? 'lendo o pedido'
        : state === 'answered' ? 'respondeu sozinha'
        : state === 'subir' ? 'pedido pequeno: fazer direto'
        : state === 'orquestrar' ? 'passou para o orquestrador'
        : state === 'failed' ? 'não respondeu: o pedido seguiu direto'
        : `passou direto: ${info.reason || 'não é pedido simples'}`;
      n.status = state === 'checking' ? 'running' : state === 'failed' ? 'failed' : 'done';
      if (n.status !== 'running') {
        n.end = Date.now();
        // sem consulta ao modelo (passou direto) não há tempo gasto
        n.start = n.end - (state === 'skip' ? 0 : info.ms || 0);
      }
      if (state === 'checking') {
        root.status = 'idle';
        root.sub = 'esperando a porta';
      } else if (state === 'answered') {
        root.status = 'skipped';
        root.sub = 'não foi chamado';
        if (!f.nodes.get('final')) {
          const done = makeNode(f, 'final', { title: 'Resposta', sub: 'direto da porta de entrada', eng: 'claude', status: 'done', final: true });
          const row = f.rows.find((r) => r.nodes.includes(root));
          row.el.appendChild(done.el);
          row.nodes.push(done);
        }
      } else if (root.status === 'idle') {
        root.status = 'running';
        root.start = Date.now();
        root.sub = 'analisando o pedido';
      }
      paintNode(n);
      paintNode(root);
      flowSummary(f);
      scheduleDraw(f);
      syncTimer();
    }

    function flowSummary(f) {
      if (!f || !f.sumEl) return;
      const agents = [...f.nodes.values()].filter((n) => n.tool);
      if (!agents.length) {
        if (f.gated) {
          f.sumEl.textContent =
            f.gateState === 'answered' ? 'a porta de entrada respondeu, sem chamar o orquestrador'
            : f.gateState === 'checking' ? 'passando pela porta de entrada'
            : 'porta de entrada → orquestrador';
          return;
        }
        f.sumEl.textContent = 'decidindo quem faz o quê';
        return;
      }
      const running = agents.filter((n) => n.status === 'running').length;
      const done = agents.filter((n) => n.status === 'done').length;
      const stopped = agents.filter((n) => n.status === 'stopped').length;
      const failed = agents.filter((n) => n.status === 'failed').length;
      const tokens = agents.reduce((a, n) => a + (n.tokens || 0), 0);
      const parts = [`${agents.length} ${agents.length === 1 ? 'agente' : 'agentes'}`];
      if (f.gated) parts.unshift('porta de entrada');
      if (running) parts.push(`${running} rodando`);
      if (done) parts.push(`${done} ${done === 1 ? 'concluído' : 'concluídos'}`);
      if (stopped) parts.push(`${stopped} ${stopped === 1 ? 'encerrado' : 'encerrados'}`);
      if (failed) parts.push(`${failed} com erro`);
      if (tokens) parts.push(`${deps.fmt(tokens)} tokens`);
      f.sumEl.textContent = parts.join(' · ');
    }

    function toggleCollapse(f) {
      if (!f || !f.el) return;
      f.collapsed = !f.collapsed;
      f.el.classList.toggle('collapsed', f.collapsed);
      if (f.head) f.head.setAttribute('aria-expanded', f.collapsed ? 'false' : 'true');
      if (f.chevEl) f.chevEl.textContent = f.collapsed ? '▸' : '▾';
      if (!f.collapsed) scheduleDraw(f);
    }

    function collapseFinished(except) {
      flows.forEach((f) => {
        if (f === except || f.collapsed || !f.el || !f.el.isConnected) return;
        const root = f.nodes.get('root');
        if (root && root.status === 'running') return;
        let running = false;
        f.nodes.forEach((n) => {
          if (n.status === 'running') running = true;
        });
        if (!running) toggleCollapse(f);
      });
    }

    function createFlow(requestText) {
      const turn = deps.ensureTurn();
      deps.closeThought();
      deps.clearCur();
      const f = { rows: [], nodes: new Map(), edges: new Map(), drawQueued: false, collapsed: false, svgW: 0, svgH: 0 };
      f.el = el('div', 'flow');
      f.head = el('div', 'flow-head', '<span class="flow-title"><span class="flow-chev">▾</span>Fluxo de agentes</span><span class="flow-sum"></span>');
      f.head.setAttribute('role', 'button');
      f.head.setAttribute('tabindex', '0');
      f.head.setAttribute('aria-expanded', 'true');
      f.head.title = 'Fixo no topo da conversa. Clique para recolher ou expandir.';
      f.chevEl = f.head.querySelector('.flow-chev');
      f.sumEl = f.head.querySelector('.flow-sum');
      f.head.addEventListener('click', () => toggleCollapse(f));
      f.head.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          toggleCollapse(f);
        }
      });
      f.stage = el('div', 'flow-stage');
      f.svg = document.createElementNS(SVGNS, 'svg');
      f.svg.setAttribute('class', 'flow-edges');
      f.svg.setAttribute('aria-hidden', 'true');
      f.rowsEl = el('div', 'flow-rows');
      f.stage.append(f.svg, f.rowsEl);
      f.detail = el('div', 'flow-detail');
      f.el.append(f.head, f.stage, f.detail);
      turn.prepend(f.el);
      turn._flow = f;
      if (requestText) {
        const short = requestText.replace(/\s+/g, ' ').trim();
        addRow(f, [
          makeNode(f, 'request', {
            title: 'Seu pedido',
            sub: short.length > 70 ? short.slice(0, 70) + '…' : short,
            eng: 'user',
            status: 'done',
            root: true,
            request: true,
          }),
        ]);
      }
      addRow(f, [
        makeNode(f, 'root', {
          title: deps.getOrchLabel() || 'Orquestrador',
          sub: 'analisando o pedido',
          eng: deps.getEngineKind(),
          status: 'running',
          root: true,
          start: deps.getTurnStartedAt() || Date.now(),
        }),
      ]);
      f.ro = new ResizeObserver(() => scheduleDraw(f));
      f.ro.observe(f.stage);
      collapseFinished(f);
      flows.add(f);
      flowSummary(f);
      syncTimer();
      return f;
    }

    function agentNode(t, id) {
      const d = t.data;
      if (!t.fnode) {
        const curTurn = deps.getTurn();
        const f = (curTurn && curTurn._flow) || createFlow();
        const last = f.rows[f.rows.length - 1];
        const parallel = last && last.agents && last.nodes.some((n) => n.status === 'running');
        const parentId = d.nativeParentId && f.nodes.has(d.nativeParentId) ? d.nativeParentId : null;
        const node = makeNode(f, id, { status: 'running', eng: d.kind === 'agent' ? 'claude' : d.kind, tool: t, parentId });
        const parentRow = parentId ? f.rows.findIndex(r => r.nodes.some(n => n.id === parentId)) : -1;
        if (parentRow >= 0 && f.rows[parentRow + 1] && f.rows[parentRow + 1].agents) {
          const row = f.rows[parentRow + 1];
          row.el.appendChild(node.el); row.nodes.push(node); scheduleDraw(f);
        } else if (parallel && !parentId) {
          last.el.appendChild(node.el);
          last.nodes.push(node);
          scheduleDraw(f);
        } else {
          addRow(f, [node], true);
        }
        t.node.hidden = true;
        f.detail.appendChild(t.node);
        t.fnode = node;
      }
      const n = t.fnode;
      if (n.subId) {
        paintNode(n);
        syncTimer();
        return;
      }
      const ri = d.rawInput || d.args || {};
      const s = d.agentStats || {};
      if (typeof ri.motivo === 'string' && ri.motivo.trim()) n.why = ri.motivo.trim().slice(0, 80);
      if (d.kind === 'agent') {
        n.title = s.agentType || ri.subagent_type || 'agente';
        n.sub = ri.description || deps.cleanTitle(d.title || '');
      } else if (d.kind === 'gemini') {
        n.title = 'Gemini';
        n.model = ri.model ? String(ri.model).replace(/^gemini-/, '') : '';
        n.sub = deps.cleanTitle(d.title || '');
      } else if (d.kind === 'gpt') {
        n.title = d.nativeAgent ? `GPT · ${d.nativeName || 'subagente'}` : 'GPT';
        n.model = ri.model || '';
        n.sub = deps.cleanTitle(d.title || '');
      } else {
        n.title = ri.agent ? 'Claude · ' + ri.agent : 'Claude';
        n.model = ri.model || '';
        n.sub = deps.cleanTitle(d.title || '');
      }
      n.actions = s.toolUses != null ? s.toolUses : (t.sub && t.sub.count) || 0;
      if (s.startedAt) n.start = s.startedAt;
      n.tokens = s.tokens || 0;
      if (s.activity) n.activity = s.activity;
      if (s.model) n.model = prettyModel(s.model);
      else if (!n.model && ri.model && d.kind === 'agent') n.model = prettyModel(ri.model);
      if (s.durationMs) {
        if (d.status === 'completed' || d.status === 'failed') n.end = n.start + s.durationMs;
        else if (!n.end) n.start = Math.min(n.start, Date.now() - s.durationMs);
      }
      let st = d.nativeStopped ? 'stopped' : d.status === 'completed' ? 'done' : d.status === 'failed' ? 'failed' : 'running';
      // Gemini (invoke_subagent): a chamada "conclui" na hora e o subagente segue; o fim vem pelo leitor
      // do agy. Agente em segundo plano do Claude: o fim vem pelo próprio aviso de conclusão (vale)
      if (d.asyncAgent && !d.background && st === 'done' && !t.returned) st = 'running';
      if (st !== 'running' && !n.end) n.end = s.durationMs ? n.start + s.durationMs : Date.now();
      n.status = st;
      paintNode(n);
      rootPhase(n.f);
      flowSummary(n.f);
      scheduleDraw(n.f);
      syncTimer();
    }

    function applySubagents(list) {
      const arr = Array.isArray(list) ? list : [];
      const bgCount = arr.filter((x) => x.status === 'running').length;
      deps.onBgRunningChange(bgCount);
      const candidates = [];
      flows.forEach((f) => f.nodes.forEach((n) => n.tool && n.tool.data.asyncAgent && !n.subId && candidates.push(n)));
      arr.forEach((sub) => {
        let n = subNodes.get(sub.id);
        if (!n) {
          const fresh = (c) => deps.isReplaying() || !sub.startedAt || sub.startedAt >= c.start - 120000;
          n =
            candidates.find((c) => !c.subId && fresh(c) && normRole(c.title) === normRole(sub.role)) ||
            candidates.find((c) => !c.subId && fresh(c) && !sub.role);
          if (!n) return;
          n.subId = sub.id;
          subNodes.set(sub.id, n);
        }
        if (sub.role) n.title = sub.role;
        if (sub.startedAt) n.start = sub.startedAt;
        n.actions = sub.steps || 0;
        n.tokens = sub.context || 0;
        n.activity = sub.activity || '';
        n.killed = sub.status === 'killed';
        n.status =
          sub.status === 'running'
            ? 'running'
            : sub.status === 'done'
            ? 'done'
            : sub.status === 'killed'
            ? 'stopped'
            : 'failed';
        n.end = n.status === 'running' ? null : sub.lastAt || Date.now();
        if (n.tool) n.tool.returned = n.status !== 'running';
        paintNode(n);
        rootPhase(n.f);
        flowSummary(n.f);
        scheduleDraw(n.f);
      });
      syncTimer();
    }

    function hasAsyncRunning(f) {
      if (!f) return false;
      return [...f.nodes.values()].some((n) => n.tool && n.tool.data.asyncAgent && n.status === 'running' && (n.subId || !n.tool.returned));
    }

    function subagentsReturned(f) {
      if (!f) return;
      f.nodes.forEach((n) => {
        // agente em segundo plano do Claude não "volta" junto com o turno: termina quando avisar
        if (n.tool && n.tool.data.asyncAgent && !n.tool.data.background && !n.tool.returned && !n.subId) {
          n.tool.returned = true;
          agentNode(n.tool, n.id);
        }
      });
      f.waiting = false;
      rootPhase(f);
      syncTimer();
    }

    function finishFlow(f, reason, durationMs) {
      if (!f) return;
      // interrupted: a conversa foi fechada no meio (não foi o usuário que parou)
      const interrupted = reason === 'interrupted';
      const stopReason = interrupted ? 'cancelled' : reason;
      const root = f.nodes.get('root');
      if (!root) return;
      // a porta respondeu: o desenho já está completo
      if (f.gateState === 'answered') {
        flowSummary(f);
        syncTimer();
        return;
      }
      // parado enquanto a porta ainda lia o pedido: o orquestrador nunca começou
      const door = f.nodes.get('gate');
      if (door && door.status === 'running') {
        door.status = 'stopped';
        door.end = Date.now();
        paintNode(door);
      }
      const never = root.status === 'idle';
      f.nodes.forEach((n) => {
        if (n.status === 'running' && !n.root && !n.subId && !(n.tool && n.tool.data.background)) {
          n.status = stopReason === 'error' ? 'failed' : stopReason === 'cancelled' ? 'stopped' : 'done';
          n.end = n.end || Date.now();
          paintNode(n);
        }
      });
      root.status = never ? 'skipped' : stopReason === 'error' ? 'failed' : stopReason === 'cancelled' ? 'stopped' : 'done';
      if (never) root.sub = 'não chegou a ser chamado';
      else if (f.gated && !agentCount(f) && root.status === 'done') root.sub = 'respondeu o pedido';
      root.end = durationMs ? root.start + durationMs : Date.now();
      paintNode(root);
      const existingFinal = f.nodes.get('final');
      const finalSt = stopReason === 'error' ? 'failed' : stopReason === 'cancelled' ? 'stopped' : 'done';
      if (existingFinal) {
        existingFinal.title = stopReason === 'cancelled' ? 'Interrompido' : 'Resposta';
        if (interrupted) existingFinal.sub = 'a conversa foi fechada antes de terminar';
        existingFinal.status = finalSt;
        paintNode(existingFinal);
      } else {
        const finalNode = makeNode(f, 'final', {
          title: stopReason === 'cancelled' ? 'Interrompido' : 'Resposta',
          sub: interrupted ? 'a conversa foi fechada antes de terminar' : stopReason === 'cancelled' ? 'interrompido a pedido seu' : agentCount(f) ? 'síntese do orquestrador' : 'resposta do orquestrador',
          eng: deps.getEngineKind(),
          status: finalSt,
          final: true,
        });
        addRow(f, [finalNode]);
      }
      flowSummary(f);
      syncTimer();
    }

    // agentes em segundo plano que ainda aparecem rodando, mas cuja IA já não existe (conversa
    // reaberta, IA reiniciada): ficam como interrompidos em vez de "rodando" para sempre
    function stopBackground(keepIds) {
      const keep = new Set(keepIds || []);
      flows.forEach((f) => {
        let changed = false;
        f.nodes.forEach((n) => {
          if (n.status === 'running' && n.tool && n.tool.data.background && !keep.has(n.id)) {
            n.status = 'stopped';
            n.end = n.end || Date.now();
            paintNode(n);
            changed = true;
          }
        });
        if (changed) {
          rootPhase(f);
          flowSummary(f);
          scheduleDraw(f);
        }
      });
      syncTimer();
    }

    function removeFlow(f) {
      if (!f) return;
      if (f.ro) f.ro.disconnect();
      flows.delete(f);
      subNodes.forEach((n, id) => {
        if (n.f === f) subNodes.delete(id);
      });
      if (f.el && f.el.parentNode) f.el.remove();
      syncTimer();
    }

    function drawFlow(f) {
      if (!f || !f.stage || !f.stage.isConnected) return;

      const box = f.stage.getBoundingClientRect();
      if (!box.width) return;

      const rects = new Map();
      for (let r = 0; r < f.rows.length; r++) {
        const nodes = f.rows[r].nodes;
        for (let k = 0; k < nodes.length; k++) {
          rects.set(nodes[k].id, nodes[k].el.getBoundingClientRect());
        }
      }

      const edgeSpecs = [];
      const want = new Set();
      for (let r = 1; r < f.rows.length; r++) {
        const curr = f.rows[r].nodes;
        const prev = [...new Set([...f.rows[r - 1].nodes, ...curr.map(n => f.nodes.get(n.parentId)).filter(Boolean)])];
        for (let i = 0; i < prev.length; i++) {
          const a = prev[i];
          const ra = rects.get(a.id);
          if (!ra) continue;
          for (let j = 0; j < curr.length; j++) {
            const b = curr[j];
            if (!b.parentId && !f.rows[r - 1].nodes.includes(a)) continue;
            if (b.parentId && b.parentId !== a.id) continue;
            const rb = rects.get(b.id);
            if (!rb) continue;
            const key = a.id + '>' + b.id;
            want.add(key);
            const x1 = ra.left + ra.width / 2 - box.left;
            const y1 = ra.bottom - box.top;
            const x2 = rb.left + rb.width / 2 - box.left;
            const y2 = rb.top - box.top;
            const dy = Math.max(6, (y2 - y1) / 2);
            const d = `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
            const target = b.final ? a : b;
            edgeSpecs.push({ key, d, target, b });
          }
        }
      }

      if (f.svgW !== box.width || f.svgH !== box.height) {
        f.svgW = box.width;
        f.svgH = box.height;
        f.svg.setAttribute('width', String(box.width));
        f.svg.setAttribute('height', String(box.height));
        f.svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
      }

      const newEdges = [];
      for (let i = 0; i < edgeSpecs.length; i++) {
        const spec = edgeSpecs[i];
        let p = f.edges.get(spec.key);
        if (!p) {
          p = document.createElementNS(SVGNS, 'path');
          p.setAttribute('d', spec.d);
          f.svg.appendChild(p);
          f.edges.set(spec.key, p);
          newEdges.push(p);
        } else {
          p.setAttribute('d', spec.d);
        }
        const active = p.drawn && spec.b.status === 'running';
        p.setAttribute(
          'class',
          `edge eng-${spec.target.eng || 'x'}` +
            (p.drawn ? '' : ' drawing') +
            (active ? ' flowing' : '') +
            (spec.b.status === 'stopped' ? ' stopped' : '') +
            (spec.b.status === 'failed' ? ' failed' : '') +
            (spec.b.status === 'skipped' || spec.b.status === 'idle' ? ' off' : '')
        );
      }

      f.edges.forEach((p, k) => {
        if (!want.has(k)) {
          p.remove();
          f.edges.delete(k);
        }
      });

      if (newEdges.length) {
        const lengths = newEdges.map((p) => {
          try {
            return p.getTotalLength();
          } catch {
            return 0;
          }
        });
        for (let i = 0; i < newEdges.length; i++) {
          const p = newEdges[i];
          const len = lengths[i];
          p.style.strokeDasharray = String(len);
          p.style.strokeDashoffset = String(len);
        }
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            if (!f.stage || !f.stage.isConnected) return;
            for (let i = 0; i < newEdges.length; i++) {
              const p = newEdges[i];
              if (p.isConnected) p.style.strokeDashoffset = '0';
            }
          });
        });
        setTimeout(() => {
          if (!f.stage || !f.stage.isConnected) return;
          let changed = false;
          for (let i = 0; i < newEdges.length; i++) {
            const p = newEdges[i];
            if (!p.isConnected) continue;
            p.style.strokeDasharray = '';
            p.style.strokeDashoffset = '';
            p.drawn = true;
            changed = true;
          }
          if (changed) scheduleDraw(f);
        }, 650);
      }
    }

    function reset() {
      flows.forEach((f) => {
        if (f.ro) f.ro.disconnect();
      });
      flows.clear();
      subNodes.clear();
      if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
    }

    return {
      createFlow,
      gate,
      agentNode,
      applySubagents,
      agentCount,
      rootPhase,
      hasAsyncRunning,
      subagentsReturned,
      stopBackground,
      finishFlow,
      removeFlow,
      reset,
    };
  }

  window.ApoFlow = { createFlowManager };
})();
