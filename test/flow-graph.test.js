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
  const store = { children: [], dataset: {}, style: {}, attrs: {} };
  const target = function () {};
  return new Proxy(target, {
    get(t, k) {
      if (k in store) return store[k];
      if (k === 'then' || k === Symbol.toPrimitive || k === Symbol.iterator) return undefined;
      if (k === 'appendChild' || k === 'insertBefore' || k === 'prepend' || k === 'append') return (c) => (store.children.push(c), c);
      if (k === 'querySelector') return () => fakeEl();
      if (k === 'querySelectorAll') return () => [];
      if (k === 'getBoundingClientRect') return () => ({ left: 0, top: 0, width: 100, height: 40, right: 100, bottom: 40 });
      if (k === 'classList') return { add() {}, remove() {}, toggle() {}, contains: () => false };
      if (k === 'getAttribute') return (n) => store.attrs[n];
      if (k === 'setAttribute') return (n, v) => (store.attrs[n] = v);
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
  const ctx = { window: win, ResizeObserver: class { observe() {} disconnect() {} unobserve() {} }, document: { createElement: fakeEl, createElementNS: fakeEl }, requestAnimationFrame: () => 0, cancelAnimationFrame() {}, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, console };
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
  return { mgr, f: turn._flow };
}

// como o chat junta as atualizações de uma ferramenta (main.js toolCall)
function update(t, u) {
  Object.keys(u).forEach((k) => {
    if (k === 'agentStats') t.data.agentStats = { ...(t.data.agentStats || {}), ...u.agentStats };
    else if (u[k] != null) t.data[k] = u[k];
  });
}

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
  assert.equal(mgr.hasAsyncRunning(f), true);
  mgr.subagentsReturned(f);
  mgr.finishFlow(f, 'end_turn');
  assert.equal(node.status, 'running', 'não pode virar "concluído" com o agente rodando');
  assert.equal(f.nodes.get('root').status, 'done');
  // o aviso de conclusão do Claude Code (task_notification) fecha o nó
  update(t, { status: 'completed', agentStats: { toolUses: 12, durationMs: 90000 } });
  mgr.agentNode(t, 'bg1');
  assert.equal(node.status, 'done');
});

test('desenho: subagente do Gemini (invoke_subagent) continua rodando até o leitor do agy dizer que voltou', () => {
  const { mgr, f } = loadFlow();
  const t = { data: {}, node: fakeEl() };
  update(t, { toolCallId: 'g1', kind: 'gemini', status: 'in_progress', title: 'invoke_subagent' });
  mgr.agentNode(t, 'g1');
  update(t, { status: 'completed', asyncAgent: true });
  mgr.agentNode(t, 'g1');
  assert.equal(f.nodes.get('g1').status, 'running');
  mgr.subagentsReturned(f);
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
