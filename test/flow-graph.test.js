'use strict';
// Desenho do fluxo de agentes no chat (media/chat/flow-graph.js), com um DOM falso que aceita tudo.
// Caso que motivou: agente em segundo plano do Claude aparecia "concluído" 6 s depois do fim da
// resposta, ainda rodando.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function fakeEl() {
  const store = { children: [], dataset: {}, style: {}, attrs: {}, handlers: {} };
  const target = function () {};
  return new Proxy(target, {
    get(t, k) {
      if (k in store) return store[k];
      if (k === 'then' || k === Symbol.toPrimitive || k === Symbol.iterator) return undefined;
      if (k === 'appendChild' || k === 'insertBefore' || k === 'prepend') return (c) => (store.children.push(c), c);
      if (k === 'append') return (...children) => store.children.push(...children);
      if (k === 'querySelector') return () => fakeEl();
      if (k === 'querySelectorAll') return () => [];
      if (k === 'getBoundingClientRect') return () => ({ left: 0, top: 0, width: 100, height: 40, right: 100, bottom: 40 });
      if (k === 'classList') return { add() {}, remove() {}, toggle() {}, contains: () => false };
      if (k === 'getAttribute') return (n) => store.attrs[n];
      if (k === 'setAttribute') return (n, v) => (store.attrs[n] = v);
      if (k === 'addEventListener') return (name, handler) => (store.handlers[name] = handler);
      if (k === 'click') return () => store.handlers.click?.();
      if (k === 'showModal') return () => { store.open = true; };
      if (k === 'close') return () => {
        store.open = false;
        store.handlers.close?.();
      };
      if (k === 'focus') return () => { store.focused = true; };
      if (/^(offset|client|scroll)(Width|Height|Top|Left)$/.test(String(k))) return 0;
      if (k === 'textContent' || k === 'innerHTML' || k === 'className' || k === 'title') return store[k] || '';
      return () => fakeEl();
    },
    set(t, k, v) {
      store[k] = v;
      return true;
    },
  });
}

function loadFlow() {
  const win = {};
  const frames = [];
  const ctx = { window: win, ResizeObserver: class { observe() {} disconnect() {} unobserve() {} }, document: { createElement: fakeEl, createElementNS: fakeEl, body: fakeEl() }, requestAnimationFrame: (fn) => frames.push(fn), cancelAnimationFrame() {}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, console };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'media', 'chat', 'flow-graph.js'), 'utf8'), ctx);
  const turn = fakeEl();
  const mgr = win.ApoFlow.createFlowManager({
    cleanTitle: (s) => s,
    clearCur() {},
    closeThought() {},
    ensureTurn: () => turn,
    fmt: (n) => String(n),
    getEngineKind: () => 'claude',
    getOrchLabel: () => 'Claude',
    getSubLimits: () => ({}),
    getTurn: () => turn,
    getTurnStartedAt: () => Date.now(),
    isReplaying: () => false,
    onBgRunningChange() {},
    post() {},
  });
  turn._flow = mgr.createFlow('pedido');
  return { mgr, f: turn._flow, draw: () => { while (frames.length) frames.shift()(); } };
}

// como o chat junta as atualizações de uma ferramenta (main.js toolCall)
function update(t, u) {
  Object.keys(u).forEach((k) => {
    if (k === 'agentStats') t.data.agentStats = { ...(t.data.agentStats || {}), ...u.agentStats };
    else if (u[k] != null) t.data[k] = u[k];
  });
}

test('diagrama expandido cabe na tela e permite ver o tamanho original sem recriar os agentes', () => {
  const { mgr, f, draw } = loadFlow();
  const stage = f.stage;
  stage.offsetWidth = 1000;
  stage.offsetHeight = 500;
  stage.getBoundingClientRect = () => {
    const scale = Number(/scale\(([^)]+)\)/.exec(stage.style.transform || '')?.[1]) || 1;
    return { left: 0, top: 0, width: 1000 * scale, height: 500 * scale };
  };
  mgr.gate(f, { state: 'orquestrar', model: 'haiku' });
  f.collapseButton.click();
  f.expandButton.click();
  const view = f.expanded;
  view.viewport.clientWidth = 400;
  view.viewport.clientHeight = 300;
  draw();
  assert.equal(f.collapsed, true);
  assert.equal(view.dialog.open, true);
  assert.equal(view.canvas.children[0], stage);
  assert.equal(stage.style.transform, 'scale(0.4)');
  assert.equal(view.canvas.style.width, '400px');
  assert.equal(view.canvas.style.height, '200px');
  assert.equal(f.svg.getAttribute('viewBox'), '0 0 1000 500');
  const gate = f.nodes.get('gate');
  gate.el.click();
  assert.equal(gate.gateDetail.hidden, false);

  const controls = view.dialog.children[0].children[1].children;
  controls[1].click();
  draw();
  assert.equal(controls[1].getAttribute('aria-pressed'), 'true');
  assert.equal(stage.style.transform, '');
  assert.equal(view.canvas.style.width, '1000px');
  assert.equal(f.nodes.get('gate'), gate);

  let stopped = false;
  view.dialog.handlers.keydown({ key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.equal(f.expanded, null);
  assert.equal(view.dialog.open, false);
  assert.equal(f.expandButton.focused, true);
  assert.equal(f.collapsed, true);
});

test('árvore Codex coloca irmãos no mesmo nível e conserva pai, modelo e estado dos netos', () => {
  const { mgr, f } = loadFlow();
  const add = (id, parent, name, status = 'in_progress') => {
    const t = { data: { kind: 'gpt', nativeAgent: true, nativeName: name, nativeParentId: parent, status, rawInput: { model: 'gpt-6-luna' } }, node: fakeEl() };
    mgr.agentNode(t, id); return t;
  };
  const parent = { data: { kind: 'gpt', title: 'Implementação', status: 'in_progress', nativePromptKey: 'pedido-1' }, node: fakeEl() };
  mgr.agentNode(parent, 'bridge-parent');
  add('codex:alpha', 'bridge-parent', 'API');
  add('codex:beta', 'bridge-parent', 'Portal', 'completed');
  add('codex:gamma', 'codex:alpha', 'Revisão', 'failed');
  const row = f.rows.find(r => r.nodes.some(n => n.id === 'codex:alpha'));
  assert.ok(row.nodes.some(n => n.id === 'codex:beta'));
  assert.equal(f.nodes.get('codex:gamma').parentId, 'codex:alpha');
  assert.equal(f.nodes.get('codex:gamma').status, 'failed');
  assert.equal(f.nodes.get('codex:beta').title, 'GPT · Portal');
  assert.equal(f.nodes.get('codex:alpha').model, 'gpt-6-luna');
});

test('árvore reconhece root como orquestrador e agrupa agentes com pai desconhecido', () => {
  const {mgr,f}=loadFlow();assert.ok(f.nodes.has('root'));
  for(const [id,parent] of [['a','root'],['b','root'],['c','missing'],['d','missing']]) {
    mgr.agentNode({data:{kind:'gpt',nativeAgent:true,nativeParentId:parent,status:'in_progress'},node:fakeEl()},id);
  }
  assert.equal(f.nodes.get('a').parentId,'root');assert.equal(f.nodes.get('b').parentId,'root');
  assert.equal(f.nodes.get('c').parentId,null);assert.equal(f.nodes.get('d').parentId,null);
  assert.ok(f.rows.some(row=>['a','b','c','d'].every(id=>row.nodes.some(n=>n.id===id))));
});

test('arestas seguem os pais reais, inclusive quando o descendente chega primeiro', () => {
  const { mgr, f, draw } = loadFlow();
  const add = (id, parent, status = 'completed') => mgr.agentNode({
    data: { kind: 'gpt', nativeAgent: true, nativeParentId: parent, status },
    node: fakeEl(),
  }, id);
  add('neto', 'pai');
  add('irmão', 'root', 'failed');
  add('pai', 'root');
  mgr.finishFlow(f, 'end_turn');
  draw();
  assert.deepEqual(Array.from(f.edges.keys()).sort(), [
    'request>root', 'root>irmão', 'root>pai', 'pai>neto', 'neto>final', 'irmão>final',
  ].sort());
  assert.ok(f.nodes.get('neto').level > f.nodes.get('pai').level);
  assert.equal(f.nodes.get('final').title, 'Resposta parcial');
});

test('árvore gerenciada mostra o nome, escopo e estado de cada frente', () => {
  const { mgr, f } = loadFlow();
  const root = { data: { kind: 'claude', delegationTree: true, status: 'in_progress' }, node: fakeEl() };
  const child = { data: { kind: 'claude', title: 'Sons', delegationScope: 'assets/sounds', nativeParentId: 'tree', status: 'in_progress' }, node: fakeEl() };
  mgr.agentNode(root, 'tree');
  mgr.agentNode(child, 'sons');
  assert.equal(f.nodes.get('tree').title, 'Árvore de agentes');
  const node = f.nodes.get('sons');
  assert.equal(node.title, 'Sons');
  assert.equal(node.sub, 'assets/sounds');
  assert.equal(node.parentId, 'tree');
  update(child, { status: 'failed' });
  mgr.agentNode(child, 'sons');
  assert.equal(node.status, 'failed');
});

test('desenho: agente em segundo plano do Claude segue rodando depois do fim da resposta até avisar que terminou', () => {
  const { mgr, f } = loadFlow();
  const t = { data: {}, node: fakeEl() };
  update(t, { toolCallId: 'bg1', kind: 'agent', status: 'in_progress', rawInput: { subagent_type: 'general-purpose', description: 'migrar fases' } });
  mgr.agentNode(t, 'bg1');
  // "Async agent launched": a chamada volta na hora, o agente segue
  update(t, { status: 'in_progress', asyncAgent: true, background: true });
  mgr.agentNode(t, 'bg1');
  const node = f.nodes.get('bg1');
  assert.equal(node.status, 'running');
  // fim da resposta do orquestrador: o chat espera e depois fecha o fluxo (finalizePending)
  assert.equal(mgr.runningCount(f), 1);
  mgr.finishFlow(f, 'end_turn');
  assert.equal(node.status, 'running', 'não pode virar "concluído" com o agente rodando');
  assert.equal(f.nodes.get('root').status, 'running');
  assert.equal(f.nodes.has('final'), false);
  // o aviso de conclusão do Claude Code (task_notification) fecha o nó
  update(t, { status: 'completed', agentStats: { toolUses: 12, durationMs: 90000 } });
  mgr.agentNode(t, 'bg1');
  assert.equal(node.status, 'done');
  mgr.finishFlow(f, 'end_turn');
  assert.equal(f.nodes.get('final').status, 'done');
});

test('desenho: preparação pendente e registro sem baixa não bloqueiam um turno encerrado pelo host', () => {
  const { mgr, f } = loadFlow();
  const pending = { data: { kind: 'gpt', status: 'pending' }, node: fakeEl() };
  mgr.agentNode(pending, 'pendente');
  assert.equal(mgr.runningCount(f), 0);
  assert.equal(f.nodes.get('pendente').status, 'idle');
  const lost = { data: { kind: 'gpt', status: 'in_progress' }, node: fakeEl() };
  mgr.agentNode(lost, 'perdido');
  mgr.setWaiting(f, 1);
  assert.equal(f.nodes.get('root').sub, 'aguardando 1 agente');
  mgr.finishFlow(f, 'end_turn', undefined, true);
  assert.equal(mgr.runningCount(f), 0);
  assert.equal(f.nodes.get('pendente').status, 'skipped');
  assert.equal(f.nodes.get('perdido').status, 'stopped');
  assert.equal(f.nodes.get('root').sub, 'respondeu o pedido');
  assert.equal(f.nodes.get('final').status, 'partial');
});

test('desenho: parar a síntese apaga a indicação de trabalho do orquestrador', () => {
  const { mgr, f } = loadFlow();
  mgr.agentNode({ data: { kind: 'claude', status: 'completed' }, node: fakeEl() }, 'delegacao');
  mgr.setWaiting(f, 0, true);
  assert.equal(f.nodes.get('root').sub, 'sintetizando os resultados');
  mgr.finishFlow(f, 'cancelled', undefined, true);
  assert.equal(f.nodes.get('root').sub, 'turno interrompido');
  assert.equal(f.nodes.get('final').status, 'stopped');
});

test('desenho: uma investigação direta preserva a fase local sem resultados de agentes', () => {
  const { mgr, f } = loadFlow();
  mgr.setLocalPhase(f, 'procurando no projeto');
  mgr.setWaiting(f, 0, true);
  assert.equal(mgr.agentCount(f), 0);
  assert.equal(f.nodes.get('root').sub, 'procurando no projeto');
  mgr.setLocalPhase(f, 'preparando a resposta');
  assert.equal(f.nodes.get('root').sub, 'preparando a resposta');
});

test('desenho: subagente do Gemini (invoke_subagent) continua rodando até o leitor do agy dizer que voltou', () => {
  const { mgr, f } = loadFlow();
  const t = { data: {}, node: fakeEl() };
  update(t, { toolCallId: 'g1', kind: 'gemini', status: 'in_progress', title: 'invoke_subagent' });
  mgr.agentNode(t, 'g1');
  update(t, { status: 'completed', asyncAgent: true });
  mgr.agentNode(t, 'g1');
  assert.equal(f.nodes.get('g1').status, 'running');
  mgr.finishFlow(f, 'end_turn');
  assert.equal(f.nodes.has('final'), false);
  mgr.applySubagents([{ id: 'native-1', role: '', status: 'done' }]);
  assert.equal(f.nodes.get('g1').status, 'done');
});

test('desenho: conversa reaberta marca como interrompido o agente em segundo plano que a IA de agora não roda', () => {
  const { mgr, f } = loadFlow();
  for (const id of ['vivo', 'morto']) {
    const t = { data: {}, node: fakeEl() };
    update(t, { toolCallId: id, kind: 'agent', status: 'in_progress', asyncAgent: true, background: true, rawInput: { description: id } });
    mgr.agentNode(t, id);
  }
  mgr.stopBackground(['vivo']);
  assert.equal(f.nodes.get('vivo').status, 'running');
  assert.equal(f.nodes.get('morto').status, 'stopped');
});

test('desenho: pedido que não terminou (conversa fechada no meio) diz o motivo, e não "a pedido seu"', () => {
  const { mgr, f } = loadFlow();
  const t = { data: {}, node: fakeEl() };
  update(t, { toolCallId: 'a1', kind: 'agent', status: 'in_progress', rawInput: { description: 'revisar' } });
  mgr.agentNode(t, 'a1');
  mgr.finishFlow(f, 'interrupted');
  assert.equal(f.nodes.get('a1').status, 'stopped');
  const fim = f.nodes.get('final');
  assert.equal(fim.title, 'Interrompido');
  assert.equal(fim.sub, 'a conversa foi fechada antes de terminar');
  // parar de propósito continua dizendo que foi a pedido do usuário
  const b = loadFlow();
  b.mgr.finishFlow(b.f, 'cancelled');
  assert.equal(b.f.nodes.get('final').sub, 'interrompido a pedido seu');
});

test('desenho: a porta de entrada entra entre o pedido e o orquestrador; respondendo sozinha, ele fica apagado', () => {
  const { mgr, f } = loadFlow();
  const ids = () => Array.from(f.rows, (r) => Array.from(r.nodes, (n) => n.id).join('+'));
  mgr.gate(f, { state: 'checking', model: 'haiku' });
  assert.deepEqual(ids(), ['request', 'gate', 'root']);
  assert.equal(f.nodes.get('gate').status, 'running');
  assert.equal(f.nodes.get('root').status, 'idle');
  mgr.gate(f, { state: 'answered', model: 'haiku', ms: 4000 });
  mgr.finishFlow(f, 'end_turn');
  assert.deepEqual(ids(), ['request', 'gate', 'root+final']);
  assert.equal(f.nodes.get('root').status, 'skipped');
  assert.equal(f.nodes.get('final').sub, 'direto da porta de entrada');
  assert.match(f.sumEl.textContent, /sem chamar o orquestrador/);
});

test('desenho: porta que passa adiante liga o orquestrador; parar durante a leitura não o dá como concluído', () => {
  const a = loadFlow();
  a.mgr.gate(a.f, { state: 'checking', model: 'haiku' });
  a.mgr.gate(a.f, { state: 'orquestrar', model: 'haiku', ms: 3000 });
  assert.equal(a.f.nodes.get('root').status, 'running');
  a.mgr.finishFlow(a.f, 'end_turn');
  assert.equal(a.f.nodes.get('final').sub, 'resposta do orquestrador');
  const b = loadFlow();
  b.mgr.gate(b.f, { state: 'skip', model: 'haiku', reason: 'pedido longo' });
  assert.equal(b.f.nodes.get('gate').sub, 'encaminhado sem revisão');
  assert.equal(b.f.nodes.get('root').status, 'running');
  const c = loadFlow();
  c.mgr.gate(c.f, { state: 'checking', model: 'haiku' });
  c.mgr.finishFlow(c.f, 'cancelled');
  assert.equal(c.f.nodes.get('gate').status, 'stopped');
  assert.equal(c.f.nodes.get('root').status, 'skipped');
});

test('desenho: esclarecimento libera o chat sem chamar o orquestrador', () => {
  const { mgr, f } = loadFlow();
  mgr.gate(f, { state: 'checking', model: 'haiku' });
  mgr.gate(f, { state: 'perguntar', model: 'haiku', ms: 2000 });
  mgr.finishFlow(f, 'end_turn');
  assert.equal(f.nodes.get('root').status, 'skipped');
  assert.equal(f.nodes.get('final').title, 'Aguardando sua resposta');
  assert.equal(f.sumEl.textContent, 'aguardando seu esclarecimento');
});

test('desenho: clicar no cartão da revisão abre os dois textos e informa quando o histórico é antigo', () => {
  const { mgr, f } = loadFlow();
  const text = 'Explique a estrutura do Jogo 2.\nPreserve <arquivo> literalmente.';
  mgr.gate(f, { state: 'checking', model: 'Haiku 5.5' });
  mgr.gate(f, { state: 'melhorar', model: 'Haiku 5.5', rewrittenPrompt: text });
  mgr.finishFlow(f, 'end_turn');
  const node = f.nodes.get('gate');
  assert.equal(node.gateAction.textContent, 'Ver o que mudou');
  assert.equal(node.el.getAttribute('aria-expanded'), 'false');
  node.el.click();
  const panel = f.detail.children[0];
  assert.equal(panel.hidden, false);
  assert.equal(node.el.getAttribute('aria-expanded'), 'true');
  assert.equal(node.gateColumns[0].text.textContent, 'pedido');
  assert.equal(node.gateColumns[1].text.textContent, text);
  assert.equal(node.gateColumns[1].text.innerHTML, '');
  node.el.click();
  assert.equal(panel.hidden, true);

  const old = loadFlow();
  old.mgr.gate(old.f, { state: 'melhorar', model: 'Haiku 5.5' });
  const oldGate = old.f.nodes.get('gate');
  assert.equal(oldGate.sub, 'texto revisado não salvo');
  oldGate.el.click();
  assert.match(oldGate.gateColumns[1].text.textContent, /não foi salvo/);
});

test('desenho: porta sem alterações mantém o pedido e funciona no teclado', () => {
  const { mgr, f } = loadFlow();
  mgr.gate(f, { state: 'orquestrar', model: 'haiku', ms: 3000 });
  const node = f.nodes.get('gate');
  assert.equal(node.el.getAttribute('role'), 'button');
  node.el.handlers.keydown({ target: node.el, key: 'Enter', preventDefault() {} });
  assert.match(node.gateOutcome.textContent, /sem alterações/);
  assert.equal(node.gateColumns[0].text.textContent, 'pedido');
  assert.equal(node.gateColumns[1].column.hidden, true);
  assert.equal(node.el.getAttribute('aria-expanded'), 'true');
});

test('desenho: falha da porta mostra o motivo e mantém visível o encaminhamento', () => {
  const { mgr, f } = loadFlow();
  const reason = 'O provedor da porta atingiu o limite de cota.';
  mgr.gate(f, { state: 'failed', model: 'Gemini 4 Hydrogen', reason });
  const node = f.nodes.get('gate');
  assert.equal(node.sub, reason);
  assert.equal(f.nodes.get('root').status, 'running');
  node.el.click();
  assert.match(node.gateOutcome.textContent, /O pedido original seguiu/);
  assert.ok(node.gateOutcome.textContent.includes(reason));

  const recovered = loadFlow();
  recovered.mgr.gate(recovered.f, { state: 'melhorar', model: 'Gemini 4 Hydrogen', rewrittenPrompt: 'Retome o trabalho pendente.', reviewFailure: reason });
  const local = recovered.f.nodes.get('gate');
  assert.equal(local.sub, 'usou o histórico local');
  local.el.click();
  assert.match(local.gateColumns[1].label.textContent, /histórico local/);
  assert.ok(local.gateOutcome.textContent.includes(reason));
});

test('desenho: detalhes acompanham uma revisão interrompida e uma pergunta registrada', () => {
  const a = loadFlow();
  a.mgr.gate(a.f, { state: 'checking', model: 'haiku' });
  const interrupted = a.f.nodes.get('gate');
  interrupted.el.click();
  a.mgr.finishFlow(a.f, 'cancelled');
  assert.match(interrupted.gateOutcome.textContent, /interrompida/);
  assert.equal(interrupted.gateColumns[1].column.hidden, true);

  const { mgr, f } = loadFlow();
  mgr.gate(f, { state: 'perguntar', model: 'haiku', answer: 'Qual é o escopo?' });
  mgr.gateReply(f, 'Qual é o escopo?');
  const node = f.nodes.get('gate');
  node.el.click();
  assert.equal(node.gateColumns[1].text.textContent, 'Qual é o escopo?');
  assert.equal(node.gateColumns[1].label.textContent, 'Pergunta da porta');
});

test('desenho: agente das pontes mostra o motivo da escolha', () => {
  const { mgr, f } = loadFlow();
  const t = { data: {}, node: fakeEl() };
  update(t, { toolCallId: 'g9', kind: 'gemini', status: 'in_progress', title: 'ler log', rawInput: { motivo: 'log grande: Gemini leve lê barato', peso: 'leve' } });
  mgr.agentNode(t, 'g9');
  assert.equal(f.nodes.get('g9').why, 'log grande: Gemini leve lê barato');
});

test('desenho: falha rápida mostra a causa e distingue o agente que não iniciou', () => {
  const { mgr, f } = loadFlow();
  const message = 'A pasta worktree-ausente não existe.';
  const agent = { node: fakeEl(), data: { kind: 'gemini', status: 'failed', title: 'Implementar Fase 4',
    rawInput: { motivo: 'Implementar API e testes' }, agentStats: { durationMs: 0, workerStarted: false, failureReason: message } } };
  mgr.agentNode(agent, 'failed-gemini');
  const node = f.nodes.get('failed-gemini');
  assert.equal(node.subEl.textContent, `falhou antes de iniciar · ${message}`);
  assert.equal(node.statsEl.textContent, '<1s');
  assert.equal(node.whyEl.textContent, 'Motivo da delegação · Implementar API e testes');
  assert.match(node.el.title, /Implementar Fase 4/);
  node.el.click();
  assert.equal(agent.node.hidden, false);

  const old = { node: fakeEl(), data: { kind: 'gemini', status: 'failed', title: 'Uma chamada antiga' } };
  mgr.agentNode(old, 'failed-without-metrics');
  assert.equal(f.nodes.get('failed-without-metrics').statsEl.textContent, 'tempo não registrado');
});
