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
    let comparisonId = 0;
    let expandedFlow = null;

    function hasAnyRunning() {
      let running = false;
      flows.forEach((f) => {
        if (!f.el || !f.el.isConnected) {
          closeExpanded(f, false);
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
              closeExpanded(f, false);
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
        (n.tool || n.id === 'gate' ? ' clickable' : '') +
        (warn ? ' warn' : '') +
        (n.killed ? ' killed' : '');
      if (n.tool || n.id === 'gate') {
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
          subLabel = n.activity || n.sub || 'em andamento';
        } else if (n.status === 'done') {
          subLabel = n.sub && !n.subId ? `concluído · ${n.sub}` : 'concluído';
        } else if (n.status === 'stopped') {
          subLabel = 'encerrado (sem erro)';
        } else if (n.status === 'failed') {
          const failed = n.workerStarted === false ? 'falhou antes de iniciar' : 'falhou';
          subLabel = n.failure ? `${failed} · ${n.failure}` : failed;
        } else if (n.status === 'idle' || n.status === 'skipped') {
          subLabel = n.status === 'idle' ? 'preparando chamada' : 'não iniciou';
        }
      }
      if (n.why && !n.whyEl) {
        n.whyEl = el('div', 'fn-why');
        n.subEl.after(n.whyEl);
      }
      if (n.whyEl) n.whyEl.textContent = n.why ? `Motivo da delegação · ${n.why}` : '';
      n.subEl.textContent = warn
        ? `⚠ ${warn}${n.activity ? ' · ' + n.activity : ''}`
        : subLabel;
      n.stEl.textContent = n.status === 'done' ? '✓' : n.status === 'stopped' ? '■' : n.status === 'failed' ? '✕' : '';
      const parts = [];
      if (n.actions) parts.push(`${n.actions} ${n.subId ? (n.actions === 1 ? 'passo' : 'passos') : n.actions === 1 ? 'ação' : 'ações'}`);
      if (n.tokens) parts.push(`${deps.fmt(n.tokens)} ${n.subId ? 'de contexto' : 'tokens'}`);
      if (!n.final && !n.request && n.status !== 'idle' && n.status !== 'skipped') {
        const duration = Math.max(0, (n.end || Date.now()) - n.start);
        const failed = n.tool && n.status === 'failed';
        if (failed && !n.hasTiming) parts.push('tempo não registrado');
        else parts.push(failed && duration < 1000 ? '<1s' : fmtDuration(duration));
      }
      if (n.tool && n.status === 'running' && Date.now() - (n.lastProgress || n.start) >= 120000) {
        parts.push(n.deadlineAt
          ? `prazo restante ${fmtDuration(Math.max(0, n.deadlineAt - Date.now()))}`
          : `sem atualização há ${fmtDuration(Date.now() - (n.lastProgress || n.start))}`);
      }
      n.statsEl.textContent = parts.join(' · ');
      n.el.title =
        n.status === 'running' && n.activity
          ? [n.sub, `Agora: ${n.activity}`].filter(Boolean).join('\n')
          : n.status === 'done' && n.tool
          ? `Concluído${n.sub ? ': ' + n.sub : ''}`
          : n.status === 'stopped' && n.tool
          ? 'Encerrado antes do fim (não houve erro)'
          : n.status === 'failed' && n.tool
          ? [subLabel, n.sub].filter(Boolean).join('\n')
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
      const toggle = id === 'gate' ? () => toggleGateDetail(f, n) : n.tool ? () => toggleDetail(f, n) : null;
      if (toggle) {
        n.el.addEventListener('click', toggle);
        n.el.addEventListener('keydown', (e) => {
          if (e.target !== n.el) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggle();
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
      const hasResults = agents.some((x) => x.status === 'done');
      root.sub = !agents.length
        ? f.localPhase || 'analisando o pedido'
        : f.synthesizing && hasResults
        ? 'sintetizando os resultados'
        : f.waiting
        ? `aguardando ${f.waiting} ${f.waiting === 1 ? 'agente' : 'agentes'}`
        : agents.some((x) => x.status === 'running')
        ? 'distribuindo e acompanhando'
        : hasResults ? 'juntando as respostas' : f.localPhase || 'preparando a resposta';
      paintNode(root);
    }

    function setLocalPhase(f, phase) {
      if (!f || f.localPhase === phase) return;
      f.localPhase = phase;
      rootPhase(f);
    }

    function toggleGateDetail(f, n) {
      if (!n.gateDetail) {
        const panel = el('section', 'flow-prompt-comparison');
        panel.id = `flow-prompt-comparison-${++comparisonId}`;
        panel.setAttribute('aria-label', 'Detalhes da porta de entrada');
        n.gateDetail = panel;
        n.gateOutcome = el('div', 'flow-prompt-status');
        const columns = el('div', 'flow-prompt-columns');
        n.gateColumns = ['input', 'output'].map(() => {
          const column = el('div', 'flow-prompt-column');
          const label = el('div', 'flow-prompt-label');
          const text = el('pre', 'flow-prompt-text');
          text.tabIndex = 0;
          column.append(label, text);
          columns.appendChild(column);
          return { column, label, text };
        });
        panel.append(n.gateOutcome, columns);
        f.detail.prepend(panel);
        n.el.setAttribute('aria-controls', panel.id);
      }
      n.open = !n.open;
      n.gateDetail.hidden = !n.open;
      renderGateDetail(f, n);
      paintNode(n);
      if (n.open) n.gateDetail.scrollIntoView({ block: 'nearest' });
    }

    function renderGateDetail(f, n) {
      n.gateAction.textContent = n.open ? 'Ocultar detalhes' : n.rewrittenPrompt ? 'Ver o que mudou' : 'Ver detalhes';
      if (!n.gateDetail) return;
      const state = f.gateState;
      const status = {
        orquestrar: 'Pedido encaminhado sem alterações.',
        subir: 'Pedido encaminhado sem alterações para execução direta.',
        skip: 'A revisão foi pulada. O pedido original seguiu.',
        failed: 'A revisão ficou indisponível. O pedido original seguiu.',
        melhorar: n.rewrittenPrompt ? 'A porta encaminhou o pedido revisado.' : 'O histórico registrou uma revisão.',
        perguntar: 'A porta devolveu uma pergunta de esclarecimento.',
        answered: 'A porta respondeu ao pedido.',
        checking: n.status === 'stopped' ? 'A revisão foi interrompida antes de produzir uma saída.' : 'Aguardando a decisão da porta de entrada.',
      }[state] || n.sub;
      const input = ['Pedido recebido', f.requestText || 'O histórico não contém o texto do pedido.'];
      let output;
      if (state === 'melhorar') {
        const label = n.reviewFailure ? 'Pedido preparado com o histórico local' : n.model ? `Pedido revisado pelo ${n.model}` : 'Pedido revisado';
        output = [label, n.rewrittenPrompt || 'O texto revisado não foi salvo nesta conversa.'];
      } else if (state === 'perguntar' || state === 'answered') {
        output = [state === 'perguntar' ? 'Pergunta da porta' : 'Resposta da porta', n.gateAnswer || 'Nenhum texto de saída disponível.'];
      } else if (['orquestrar', 'subir', 'skip', 'failed'].includes(state)) {
        input[0] = 'Pedido recebido e encaminhado';
      }
      const lookupSummary = n.contextLookups
        ? (n.contextLookups === 1 ? 'Fez uma consulta adicional ao contexto.' : `Fez ${n.contextLookups} consultas adicionais ao contexto.`) : '';
      n.gateOutcome.textContent = [status, n.reviewFailure, n.decisionReason, lookupSummary].filter(Boolean).join(' ');
      n.gateColumns.forEach(({ column, label, text }, i) => {
        const value = i ? output : input;
        column.hidden = !value;
        if (!value) return;
        label.textContent = value[0];
        text.setAttribute('aria-label', value[0]);
        text.textContent = value[1];
      });
    }

    function gateReply(f, text) {
      if (!f || !['perguntar', 'answered'].includes(f.gateState) || typeof text !== 'string' || !text) return;
      const n = f.nodes.get('gate');
      if (!n || n.recordedGateAnswer) return;
      n.gateAnswer = (n.gateAnswer || '') + text;
      renderGateDetail(f, n);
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
        n.gateAction = el('span', 'fn-gate-action');
        n.gateAction.setAttribute('aria-hidden', 'true');
        n.el.appendChild(n.gateAction);
        const row = el('div', 'flow-row');
        row.appendChild(n.el);
        const at = f.rows.findIndex((r) => r.nodes.includes(root));
        f.rowsEl.insertBefore(row, f.rows[at].el);
        f.rows.splice(at, 0, { el: row, nodes: [n], agents: false });
        f.gated = true;
      }
      const state = info.state;
      const stoppedAtGate = state === 'answered' || state === 'perguntar';
      const hasRevision = state === 'melhorar' && typeof info.rewrittenPrompt === 'string' && !!info.rewrittenPrompt;
      f.gateState = state;
      n.rewrittenPrompt = hasRevision ? info.rewrittenPrompt : '';
      n.decisionReason = typeof info.reason === 'string' ? info.reason : '';
      n.reviewFailure = typeof info.reviewFailure === 'string' ? info.reviewFailure : '';
      n.contextLookups = Number(info.lookups) || 0;
      if (typeof info.answer === 'string' && info.answer) {
        n.gateAnswer = info.answer;
        n.recordedGateAnswer = true;
      }
      n.model = prettyModel(info.model);
      if (info.provider) n.eng = info.provider;
      n.sub =
        state === 'checking' ? n.contextLookups ? 'consultando mais contexto' : 'revisando o pedido'
        : state === 'answered' ? 'respondeu sozinha'
        : state === 'perguntar' ? 'pediu esclarecimento'
        : state === 'melhorar' ? n.reviewFailure ? 'usou o histórico local' : hasRevision ? 'melhorou o pedido' : 'texto revisado não salvo'
        : state === 'subir' || state === 'orquestrar' ? 'encaminhou o pedido original'
        : state === 'failed' ? n.decisionReason || 'revisão indisponível'
        : 'encaminhado sem revisão';
      n.status = state === 'checking' ? 'running' : state === 'failed' ? 'failed' : 'done';
      if (n.status !== 'running') {
        n.end = Date.now();
        // sem consulta ao modelo (passou direto) não há tempo gasto
        n.start = n.end - (state === 'skip' ? 0 : info.ms || 0);
      }
      if (state === 'checking') {
        root.status = 'idle';
        root.sub = 'esperando a porta';
      } else if (stoppedAtGate) {
        root.status = 'skipped';
        root.sub = 'não foi chamado';
        if (!f.nodes.get('final')) {
          const done = makeNode(f, 'final', { title: state === 'perguntar' ? 'Aguardando sua resposta' : 'Resposta', sub: 'direto da porta de entrada', eng: n.eng, status: 'done', final: true });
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
      renderGateDetail(f, n);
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
            : f.gateState === 'perguntar' ? 'aguardando seu esclarecimento'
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
      if (f.synthesizing) parts.push('sintetizando');
      else if (f.waiting) parts.push(`aguardando ${f.waiting}`);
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
      f.collapseButton.setAttribute('aria-expanded', String(!f.collapsed));
      if (f.chevEl) f.chevEl.textContent = f.collapsed ? '▸' : '▾';
      if (!f.collapsed) scheduleDraw(f);
    }

    function collapseFinished(except) {
      flows.forEach((f) => {
        if (f === except || f.expanded || f.collapsed || !f.el || !f.el.isConnected) return;
        const root = f.nodes.get('root');
        if (root && root.status === 'running') return;
        let running = false;
        f.nodes.forEach((n) => {
          if (n.status === 'running') running = true;
        });
        if (!running) toggleCollapse(f);
      });
    }

    function openExpanded(f) {
      if (f.expanded) return;
      closeExpanded(expandedFlow, false);
      const dialog = el('dialog', 'flow-expanded');
      dialog.setAttribute('aria-label', 'Fluxo de agentes expandido');
      const header = el('div', 'flow-expanded-head');
      const heading = el('div', 'flow-expanded-title', '<strong>Fluxo de agentes</strong>');
      heading.appendChild(f.sumEl);
      const controls = el('div', 'flow-expanded-controls');
      const fitButton = el('button', 'flow-control', 'Ajustar à tela');
      const actualButton = el('button', 'flow-control', 'Tamanho original');
      const closeButton = el('button', 'flow-control', 'Fechar');
      for (const button of [fitButton, actualButton, closeButton]) button.type = 'button';
      const viewport = el('div', 'flow-expanded-scroll');
      viewport.tabIndex = 0;
      viewport.setAttribute('aria-label', 'Diagrama de agentes');
      const canvas = el('div', 'flow-expanded-canvas');
      const resize = new ResizeObserver(() => scheduleDraw(f));
      f.expanded = { dialog, viewport, canvas, fit: true, resize };
      expandedFlow = f;

      const size = (fit) => {
        f.expanded.fit = fit;
        fitButton.setAttribute('aria-pressed', String(fit));
        actualButton.setAttribute('aria-pressed', String(!fit));
        viewport.scrollTop = viewport.scrollLeft = 0;
        scheduleDraw(f);
      };
      fitButton.addEventListener('click', () => size(true));
      actualButton.addEventListener('click', () => size(false));
      closeButton.addEventListener('click', () => closeExpanded(f));
      dialog.addEventListener('keydown', (event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        closeExpanded(f);
      });
      dialog.addEventListener('cancel', (event) => {
        event.preventDefault();
        closeExpanded(f);
      });
      dialog.addEventListener('close', () => {
        if (f.expanded?.dialog === dialog) closeExpanded(f);
      });
      controls.append(fitButton, actualButton, closeButton);
      header.append(heading, controls);
      canvas.appendChild(f.stage);
      viewport.appendChild(canvas);
      dialog.append(header, viewport, f.detail);
      document.body.appendChild(dialog);
      dialog.showModal();
      closeButton.focus();
      resize.observe(viewport);
      size(true);
    }

    function closeExpanded(f, restoreFocus = true) {
      const view = f?.expanded;
      if (!view) return;
      f.expanded = null;
      expandedFlow = null;
      view.resize.disconnect();
      if (view.dialog.open) view.dialog.close();
      f.stage.style.transform = '';
      f.el.append(f.stage, f.detail);
      f.collapseButton.appendChild(f.sumEl);
      view.dialog.remove();
      if (restoreFocus && f.el.isConnected) f.expandButton.focus({ preventScroll: true });
      scheduleDraw(f);
    }

    function expandedScale(f) {
      const view = f.expanded;
      if (!view) return 1;
      const w = f.stage.offsetWidth;
      const h = f.stage.offsetHeight;
      const scale = view.fit && w && h && view.viewport.clientWidth && view.viewport.clientHeight
        ? Math.min(1, view.viewport.clientWidth / w, view.viewport.clientHeight / h) : 1;
      view.canvas.style.width = `${w * scale}px`;
      view.canvas.style.height = `${h * scale}px`;
      f.stage.style.transform = scale === 1 ? '' : `scale(${scale})`;
      return scale;
    }

    function createFlow(requestText) {
      const turn = deps.ensureTurn();
      requestText ??= turn._requestText;
      deps.closeThought();
      deps.clearCur();
      const f = { requestText: requestText || '', rows: [], nodes: new Map(), edges: new Map(), drawQueued: false, collapsed: false, svgW: 0, svgH: 0 };
      f.el = el('div', 'flow');
      const head = el('div', 'flow-head');
      f.collapseButton = el('button', 'flow-collapse', '<span class="flow-title"><span class="flow-chev" aria-hidden="true">▾</span>Fluxo de agentes</span>');
      f.collapseButton.type = 'button';
      f.collapseButton.setAttribute('aria-expanded', 'true');
      f.chevEl = f.collapseButton.querySelector('.flow-chev');
      f.sumEl = el('span', 'flow-sum');
      f.collapseButton.appendChild(f.sumEl);
      f.collapseButton.addEventListener('click', () => toggleCollapse(f));
      f.expandButton = el('button', 'flow-control', 'Expandir');
      f.expandButton.type = 'button';
      f.expandButton.setAttribute('aria-label', 'Expandir diagrama de agentes');
      f.expandButton.setAttribute('aria-haspopup', 'dialog');
      f.expandButton.addEventListener('click', () => openExpanded(f));
      head.append(f.collapseButton, f.expandButton);
      f.stage = el('div', 'flow-stage');
      f.svg = document.createElementNS(SVGNS, 'svg');
      f.svg.setAttribute('class', 'flow-edges');
      f.svg.setAttribute('aria-hidden', 'true');
      f.rowsEl = el('div', 'flow-rows');
      f.stage.append(f.svg, f.rowsEl);
      f.detail = el('div', 'flow-detail');
      f.el.append(head, f.stage, f.detail);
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
        const node = makeNode(f, id, { status: 'running', eng: d.kind === 'agent' ? 'claude' : d.kind, tool: t });
        placeAgent(f, node, d.nativeParentId);
        for (const child of f.nodes.values()) {
          if (child !== node && child.tool?.data.nativeParentId === id) placeAgent(f, child, id);
        }
        t.node.hidden = true;
        f.detail.appendChild(t.node);
        t.fnode = node;
      }
      const n = t.fnode;
      if (d.nativeParentId && n.parentId !== d.nativeParentId && n.f.nodes.has(d.nativeParentId)) placeAgent(n.f, n, d.nativeParentId);
      if (n.subId) {
        paintNode(n);
        syncTimer();
        return;
      }
      const ri = d.rawInput || d.args || {};
      const s = d.agentStats || {};
      if (typeof ri.motivo === 'string' && ri.motivo.trim()) n.why = ri.motivo.trim().slice(0, 80);
      if (d.kind === 'agent') {
        const role = s.agentType || ri.subagent_type || 'Agente';
        n.title = d.asyncAgent ? role : ri.description || role;
        n.sub = deps.cleanTitle((d.asyncAgent ? ri.description : ri.prompt) || d.title || '');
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
      if (d.delegationTree) n.title = 'Árvore de agentes';
      if (d.delegationScope) {
        n.title = deps.cleanTitle(d.title || 'Frente');
        n.sub = d.delegationScope;
      }
      n.actions = s.toolUses != null ? s.toolUses : (t.sub && t.sub.count) || 0;
      if (s.startedAt) n.start = s.startedAt;
      if (s.deadlineAt) n.deadlineAt = s.deadlineAt;
      n.tokens = s.tokens || 0;
      n.activity = s.activity || t.sub?.title || n.activity;
      n.failure = s.failureReason || n.failure;
      if (typeof s.workerStarted === 'boolean') n.workerStarted = s.workerStarted;
      n.lastProgress = s.lastProgressAt || t.sub?.lastAt || n.lastProgress;
      if (s.model) n.model = prettyModel(s.model);
      else if (!n.model && ri.model && d.kind === 'agent') n.model = prettyModel(ri.model);
      if (Number.isFinite(s.durationMs)) {
        if (d.status === 'completed' || d.status === 'failed') n.end = n.start + s.durationMs;
        else if (!n.end) n.start = Math.min(n.start, Date.now() - s.durationMs);
      }
      let st = d.nativeStopped || ['stopped', 'cancelled'].includes(d.status) ? 'stopped' : d.status === 'completed' ? 'done' : d.status === 'failed' ? 'failed' : d.status === 'pending' ? 'idle' : 'running';
      // Gemini (invoke_subagent): a chamada "conclui" na hora e o subagente segue; o fim vem pelo leitor
      // do agy. Agente em segundo plano do Claude: o fim vem pelo próprio aviso de conclusão (vale)
      if (d.asyncAgent && !d.background && st === 'done' && !t.returned) st = 'running';
      n.hasTiming ||= Number.isFinite(s.durationMs) || (!!s.startedAt && (!deps.isReplaying() || !!d.at)) || (st === 'running' && !deps.isReplaying());
      if (st !== 'running' && st !== 'idle' && !n.end) n.end = s.durationMs ? n.start + s.durationMs : Date.now();
      n.status = st;
      paintNode(n);
      rootPhase(n.f);
      flowSummary(n.f);
      scheduleDraw(n.f);
      syncTimer();
    }

    function placeAgent(f, node, parentId) {
      const parent = f.nodes.get(parentId);
      let ancestor = parent;
      while (ancestor && ancestor !== node) ancestor = f.nodes.get(ancestor.parentId);
      if (ancestor === node) return;
      node.parentId = parent ? parent.id : null;
      const level = (parent?.level || 0) + 1;
      if (node.level === level) return;
      const before = f.rows.find((row) => row.nodes.includes(node));
      if (before) {
        before.nodes = before.nodes.filter((n) => n !== node);
        if (!before.nodes.length) {
          before.el.remove();
          f.rows.splice(f.rows.indexOf(before), 1);
        }
      }
      node.level = level;
      let row = f.rows.find((item) => item.level === level);
      if (!row) {
        row = { el: el('div', 'flow-row agents'), nodes: [], agents: true, level };
        const after = f.rows.findIndex((item) => item.level > level || item.nodes.some((n) => n.final));
        if (after === -1) {
          f.rowsEl.appendChild(row.el);
          f.rows.push(row);
        } else {
          f.rowsEl.insertBefore(row.el, f.rows[after].el);
          f.rows.splice(after, 0, row);
        }
      }
      row.el.appendChild(node.el);
      row.nodes.push(node);
      for (const child of f.nodes.values()) {
        if (child.parentId === node.id) placeAgent(f, child, node.id);
      }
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
        n.hasTiming ||= !!(sub.startedAt && sub.lastAt) || (sub.status === 'running' && !deps.isReplaying());
        n.actions = sub.steps || 0;
        n.tokens = sub.context || 0;
        n.activity = sub.activity || '';
        n.lastProgress = sub.lastAt || n.lastProgress;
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

    function runningCount(f) {
      return f ? [...f.nodes.values()].filter((n) => n.tool && n.status === 'running').length : 0;
    }

    function setWaiting(f, count, synthesizing = false) {
      if (!f) return;
      f.waiting = count;
      f.synthesizing = synthesizing;
      rootPhase(f);
      flowSummary(f);
      syncTimer();
    }

    function finishFlow(f, reason, durationMs, agentsSettled = false) {
      if (!f) return;
      // interrupted: a conversa foi fechada no meio (não foi o usuário que parou)
      const interrupted = reason === 'interrupted';
      const stopReason = interrupted ? 'cancelled' : reason;
      const root = f.nodes.get('root');
      if (!root) return;
      // a porta respondeu: o desenho já está completo
      if (f.gateState === 'answered' || f.gateState === 'perguntar') {
        flowSummary(f);
        syncTimer();
        return;
      }
      const running = runningCount(f);
      if (!agentsSettled && (!stopReason || stopReason === 'end_turn') && running) {
        setWaiting(f, running);
        return;
      }
      f.waiting = 0;
      f.synthesizing = false;
      // parado enquanto a porta ainda lia o pedido: o orquestrador nunca começou
      const door = f.nodes.get('gate');
      if (door && door.status === 'running') {
        door.status = 'stopped';
        door.end = Date.now();
        door.sub = 'revisão interrompida';
        renderGateDetail(f, door);
        paintNode(door);
      }
      const never = root.status === 'idle';
      f.nodes.forEach((n) => {
        if (n.tool && (n.status === 'running' || n.status === 'idle')) {
          n.status = n.status === 'idle' ? 'skipped' : stopReason === 'error' ? 'failed' : 'stopped';
          if (n.status === 'failed') n.failure = 'O turno terminou antes de confirmar a conclusão do agente.';
          n.end = n.end || Date.now();
          paintNode(n);
        }
      });
      const failedAgents = [...f.nodes.values()].some((n) => n.tool && (n.status === 'failed' || n.status === 'stopped'));
      const partial = failedAgents || (!!stopReason && stopReason !== 'end_turn');
      root.status = never ? 'skipped' : stopReason === 'error' ? 'failed' : stopReason === 'cancelled' ? 'stopped' : 'done';
      root.sub = { skipped: 'não chegou a ser chamado', failed: 'turno encerrado com erro', stopped: 'turno interrompido', done: 'respondeu o pedido' }[root.status];
      root.end = durationMs ? root.start + durationMs : Date.now();
      paintNode(root);
      const existingFinal = f.nodes.get('final');
      const finalSt = stopReason === 'error' ? 'failed' : stopReason === 'cancelled' ? 'stopped' : partial ? 'partial' : 'done';
      const title = stopReason === 'cancelled' ? 'Interrompido' : stopReason === 'error' ? 'Turno com erro' : partial ? 'Resposta parcial' : 'Resposta';
      const sub = interrupted ? 'a conversa foi fechada antes de terminar' : stopReason === 'cancelled' ? 'interrompido a pedido seu' : stopReason === 'error' ? 'veja o diagnóstico no chat' : agentCount(f) ? 'síntese do orquestrador' : 'resposta do orquestrador';
      if (existingFinal) {
        existingFinal.title = title;
        existingFinal.sub = sub;
        existingFinal.status = finalSt;
        paintNode(existingFinal);
      } else {
        const finalNode = makeNode(f, 'final', {
          title,
          sub,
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
      closeExpanded(f, false);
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

      const scale = expandedScale(f);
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
      const agents = [...f.nodes.values()].filter((n) => n.tool);
      const parents = new Set(agents.map((n) => n.parentId || 'root'));
      function connect(from, to) {
        const a = f.nodes.get(from);
        const b = f.nodes.get(to);
        const ra = rects.get(from);
        const rb = rects.get(to);
        if (!ra || !rb) return;
        const key = from + '>' + to;
        want.add(key);
        const x1 = (ra.left + ra.width / 2 - box.left) / scale;
        const y1 = (ra.bottom - box.top) / scale;
        const x2 = (rb.left + rb.width / 2 - box.left) / scale;
        const y2 = (rb.top - box.top) / scale;
        const dy = Math.max(6, (y2 - y1) / 2);
        const d = `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`;
        edgeSpecs.push({ key, d, target: b.final ? a : b, b });
      }
      const gate = f.nodes.has('gate');
      connect('request', gate ? 'gate' : 'root');
      if (gate && f.gateState !== 'answered') connect('gate', 'root');
      for (const n of agents) {
        connect(n.parentId || 'root', n.id);
        if (!parents.has(n.id)) connect(n.id, 'final');
      }
      if (!agents.length) connect(f.gateState === 'answered' ? 'gate' : 'root', 'final');

      const width = box.width / scale;
      const height = box.height / scale;
      if (f.svgW !== width || f.svgH !== height) {
        f.svgW = width;
        f.svgH = height;
        f.svg.setAttribute('width', String(width));
        f.svg.setAttribute('height', String(height));
        f.svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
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
            (spec.b.status === 'stopped' || spec.target.status === 'stopped' ? ' stopped' : '') +
            (spec.b.status === 'failed' || spec.target.status === 'failed' ? ' failed' : '') +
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
      closeExpanded(expandedFlow, false);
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
      gateReply,
      agentNode,
      applySubagents,
      agentCount,
      rootPhase,
      setLocalPhase,
      runningCount,
      setWaiting,
      stopBackground,
      finishFlow,
      removeFlow,
      reset,
    };
  }

  window.ApoFlow = { createFlowManager };
})();
