'use strict';
// Chat (media/main.js) carregado com um DOM falso: reabrir uma conversa cujo último pedido não
// terminou não pode deixar nada "rodando" sem explicação.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function harness() {
  const made = [];
  function fakeEl(tag) {
    const store = { children: [], dataset: {}, style: { setProperty() {} }, attrs: {}, tag, listeners: {} };
    const cls = new Set();
    const target = function () {};
    const p = new Proxy(target, {
      get(t, k) {
        if (k === '__store') return store;
        if (k === 'className') return [...cls].join(' ');
        if (k in store) return store[k];
        if (k === 'then' || k === Symbol.toPrimitive || k === Symbol.iterator) return undefined;
        // campos que o chat pendura nos elementos (_flow, _text...): só existem se ele mesmo gravou
        if (typeof k === 'string' && k.startsWith('_')) return undefined;
        if (k === 'appendChild' || k === 'insertBefore' || k === 'prepend' || k === 'append' || k === 'replaceWith' || k === 'before' || k === 'after') return (c) => (store.children.push(c), c);
        if (k === 'querySelector' || k === 'closest') return () => fakeEl();
        if (k === 'querySelectorAll' || k === 'getElementsByClassName') return () => [];
        if (k === 'contains') return () => true;
        if (k === 'addEventListener') return (type, fn) => (store.listeners[type] = store.listeners[type] || []).push(fn);
        if (k === 'dispatch') return (type, ev) => (store.listeners[type] || []).forEach((fn) => fn({ target: p, ...(ev || {}) }));
        if (k === 'getBoundingClientRect') return () => ({ left: 0, top: 0, width: 100, height: 40, right: 100, bottom: 40 });
        if (k === 'classList')
          return { add: (...c) => c.forEach((x) => cls.add(x)), remove: (...c) => c.forEach((x) => cls.delete(x)), toggle: (c, on) => ((on === undefined ? !cls.has(c) : on) ? cls.add(c) : cls.delete(c)), contains: (c) => cls.has(c) };
        if (k === 'getAttribute') return (n) => store.attrs[n];
        if (k === 'setAttribute') return (n, v) => (store.attrs[n] = v);
        if (/^(offset|client|scroll)(Width|Height|Top|Left)$/.test(String(k))) return 0;
        if (k === 'textContent' || k === 'innerHTML' || k === 'value' || k === 'title') return '';
        if (k === 'children' || k === 'childNodes') return [];
        if (k === 'parentElement' || k === 'parentNode' || k === 'lastElementChild' || k === 'firstElementChild' || k === 'previousElementSibling' || k === 'nextElementSibling') return null;
        return () => fakeEl();
      },
      set(t, k, v) {
        if (k === 'className') {
          cls.clear();
          String(v).split(/\s+/).filter(Boolean).forEach((x) => cls.add(x));
        } else store[k] = v;
        return true;
      },
    });
    made.push(p);
    return p;
  }
  const listeners = {};
  const byId = {};
  const posted = [];
  const ctx = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
    IntersectionObserver: class { observe() {} disconnect() {} unobserve() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    navigator: { clipboard: { writeText: async () => {} }, platform: 'Win32', userAgent: 'node' },
    localStorage: { getItem: () => null, setItem() {} },
    acquireVsCodeApi: () => ({ postMessage: (m) => posted.push(m), getState: () => null, setState() {} }),
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (type, fn) => ((listeners[type] = listeners[type] || []).push(fn)),
    removeEventListener() {},
  };
  ctx.document = {
    createElement: fakeEl,
    createElementNS: (ns, tag) => fakeEl(tag),
    createTextNode: () => fakeEl(),
    createDocumentFragment: () => fakeEl(),
    getElementById: (id) => byId[id] || (byId[id] = fakeEl()),
    querySelector: () => fakeEl(),
    querySelectorAll: () => [],
    addEventListener() {},
    body: fakeEl(),
    documentElement: fakeEl(),
    activeElement: null,
    hasFocus: () => true,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  for (const f of ['shared/utils.js', 'chat/markdown.js', 'chat/flow-graph.js', 'chat/model-picker.js', 'main.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'media', f), 'utf8'), ctx, { filename: f });
  const send = (data) => (listeners.message || []).forEach((fn) => fn({ data }));
  const texts = () => made.map((e) => String(e.__store.textContent || '') + String(e.__store.innerHTML || ''));
  return { send, texts, made, byId, ctx, posted };
}

test('pausa mostra interrupção pendente e permite continuar depois de reabrir a conversa', () => {
  const h = harness();
  h.send({ type: 'busy', busy: true });
  h.byId.pauseExecution.dispatch('click');
  assert.equal(h.posted.at(-1).type, 'pause');
  h.send({ type: 'pauseState', paused: true });
  assert.equal(h.byId.pauseExecution.disabled, true);
  assert.equal(h.byId.pauseExecution.textContent, 'Pausando…');
  h.send({ type: 'busy', busy: false });
  assert.equal(h.byId.pauseExecution.textContent, 'Continuar execução');
  assert.equal(h.byId.pauseExecution.disabled, false);
  h.byId.pauseExecution.dispatch('click');
  assert.equal(h.posted.at(-1).type, 'resumePaused');
  const reopened = harness();
  reopened.send({ type: 'session', paused: true });
  assert.equal(reopened.byId.pauseExecution.hidden, false);
  assert.equal(reopened.byId.pauseExecution.textContent, 'Continuar execução');
});

const user = { type: 'user', text: 'refatora o loader de fases' };

test('reabrir a sessão preserva o pedido que a porta encaminhou sem reescrever', () => {
  const h = harness();
  h.send({ type: 'replay', events: [
    user,
    { type: 'update', update: { sessionUpdate: 'gate_status', state: 'checking', model: 'haiku' } },
    { type: 'update', update: { sessionUpdate: 'gate_status', state: 'orquestrar', model: 'haiku' } },
    { type: 'turnEnd', stopReason: 'end_turn' },
  ] });
  const node = h.made.find(e => /\bfnode.*\bgate\b/.test(e.className));
  assert.ok(node);
  node.dispatch('click');
  const input = h.made.find(e => e.__store.tag === 'pre' && e.className === 'flow-prompt-text');
  assert.equal(input?.textContent, user.text);
  assert.match(h.texts().join('\n'), /Pedido encaminhado sem alterações/);
});

test('histórico antigo recupera a pergunta exibida pela porta de entrada', () => {
  const h = harness();
  h.send({ type: 'replay', events: [
    user,
    { type: 'update', update: { sessionUpdate: 'gate_status', state: 'perguntar', model: 'haiku' } },
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Qual módulo?\n' } } },
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'O loader atual ou o antigo?' } } },
    { type: 'turnEnd', stopReason: 'end_turn' },
  ] });
  const node = h.made.find(e => /\bfnode.*\bgate\b/.test(e.className));
  node.dispatch('click');
  const blocks = h.made.filter(e => e.__store.tag === 'pre' && e.className === 'flow-prompt-text');
  assert.deepEqual(blocks.map(b => b.textContent), [user.text, 'Qual módulo?\nO loader atual ou o antigo?']);
});

test('Acesso total informa que as permissões do provedor continuam valendo', () => {
  const h = harness();
  h.send({ type: 'settings', access: { level: 'full', web: true } });
  h.byId.accessChip.dispatch('click');
  assert.match(h.byId.settings.innerHTML, /A IDE dispensa confirmações de ferramentas/);
  assert.match(h.byId.settings.innerHTML, /As regras de acesso dos provedores e do sistema continuam valendo/);
});

test('configurações mostram modelos e só esforços do catálogo, com controles acessíveis e ações por provedor', () => {
  const h = harness();
  h.send({type:'session',modelCatalog:[{id:'gpt',name:'GPT',models:[{value:'gpt:luna',name:'Luna',efforts:['low','xhigh']}]}],modelPolicy:{gpt:{enabled:true,models:{'gpt:luna':{enabled:true,efforts:['xhigh']}}}}});
  h.send({type:'showSettings',tab:'modelos'});
  const settings=h.byId.settings;
  assert.match(settings.innerHTML,/Modelos e esforços permitidos/);
  assert.match(settings.innerHTML,/data-model-effort="xhigh"/);
  assert.doesNotMatch(settings.innerHTML,/data-model-effort="ultra"/);
  assert.match(settings.innerHTML,/aria-pressed="false"[^>]+data-model-effort="low"/);
  const button={disabled:false,dataset:{modelProvider:'gpt',modelValue:'gpt:luna',modelEffort:'low',modelAllowed:'true'}};
  settings.dispatch('click',{target:{closest:()=>button}});
  assert.notEqual(h.posted.at(-1) && h.posted.at(-1).type,'setModelPolicy');
  assert.match(settings.innerHTML,/Há alterações não salvas/);
  settings.dispatch('click',{target:{closest:()=>({disabled:false,dataset:{modelSave:'true'}})}});
  assert.equal(h.posted.at(-1).type,'setModelPolicy');
  assert.equal(h.posted.at(-1).actions[0].provider,'gpt');
  assert.equal(h.posted.at(-1).actions[0].effort,'low');
  assert.equal(h.posted.at(-1).actions[0].allowed,true);
  h.send({type:'modelPolicySaved',policy:{}});
  assert.doesNotMatch(settings.innerHTML,/Há alterações não salvas/);
});

test('a trava fica visível no compositor e abre diretamente a aba Modelos', () => {
  const h = harness();
  h.send({ type: 'session', modelCatalog: [{ id: 'gpt', name: 'GPT', models: [] }], modelPolicy: { gpt: { enabled: true } } });
  const shortcut = h.byId.modelLockBtn;
  assert.equal(shortcut.textContent, 'Trava de IAs ativa');
  assert.equal(shortcut.title, 'Configurar a trava ativa em GPT');
  shortcut.dispatch('click');
  assert.equal(shortcut.getAttribute('aria-expanded'), 'true');
  assert.match(h.byId.settings.innerHTML, /aria-selected="true"[^>]+data-tab="modelos"/);
  h.send({ type: 'modelPolicySaved', policy: {} });
  assert.equal(shortcut.textContent, 'Trava de IAs');
});

test('a troca de IA mostra o motivo na dica do selo da reserva', () => {
  const h = harness();
  h.send(user);
  h.send({ type: 'update', update: { sessionUpdate: 'engine_selected', engine: 'agyc', failoverFrom: 'claude', failoverReason: 'falha' } });
  h.send({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', engine: 'agyc', content: { type: 'text', text: 'Continuando o trabalho' } } });
  const badge = h.made.find(e => e.classList.contains('engine-badge'));
  assert.equal(badge.innerHTML, 'Claude (via Antigravity)');
  assert.match(badge.title, /Claude ficou indisponível/);
});

test('chat e replay exibem subagentes Codex nativos com nomes e estados', () => {
  const events = [user, { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'gpt-parent', kind: 'gpt', nativePromptKey: 'key-1', status: 'in_progress', title: 'Implementar' } },
    { type: 'update', update: { sessionUpdate: 'codex_agents', rootId: 'root-thread', promptKey: 'key-1', list: [
      { id: 'child-alpha', parentId: 'root-thread', name: 'API', model: 'gpt-6-luna', status: 'completed', result: 'API pronta' },
      { id: 'child-beta', parentId: 'root-thread', name: 'Portal', model: 'gpt-6.2-sol', status: 'failed', result: 'Teste falhou' },
    ] } }, { type: 'turnEnd', stopReason: 'end_turn' }];
  const live = harness(); events.forEach(e => live.send(e));
  assert.ok(live.texts().some(x => x.includes('GPT · API')));
  assert.ok(live.texts().some(x => x.includes('GPT · Portal')));
  const replay = harness(); replay.send({ type: 'replay', events });
  assert.ok(replay.texts().some(x => x.includes('GPT · API')));
});
test('painel soma agentes GPT por modelo em execução e replay sem duplicar recibos', () => {
  const end = { type: 'turnEnd', usage: { input: 100, output: 10, costUsd: 1, byModel: { 'claude-opus': { tokens: 110, costUsd: 1 } } }, agents: {
    gpt: { tokens: 350, input: 100, output: 50, cacheRead: 200, costUsd: 0, costIncomplete: true, byModel: { 'gpt-6.2-astra': { tokens: 350 } } },
  } };
  const h = harness();
  h.byId.usagePop.hidden = false;
  h.send(end);
  const html = h.byId.usagePop.__store.innerHTML;
  assert.match(html, /gpt-6.2-astra/);
  assert.match(html, /claude-opus/);
  assert.match(html, /Custo parcial/);
  const replay = harness();
  replay.byId.usagePop.hidden = false;
  replay.send({ type: 'replay', events: [user, end] });
  assert.equal(replay.byId.usagePop.__store.innerHTML, html);
  assert.equal(end.usage.input, 100);
  const combined = h.ctx.ApoUtils.usageWithAgents(end.usage, end.agents);
  assert.equal(combined.input, 200);
  assert.equal(combined.output, 60);
  assert.equal(combined.cacheRead, 200);
  assert.equal(combined.costUsd, 1);
  assert.equal(combined.byModel['gpt-6.2-astra'].tokens, 350);
});

test('rodapé deixa explícito que agentes estão incluídos no total e cache usa entrada consolidada', () => {
  const h=harness();h.send(user);
  h.send({type:'update',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'Feito'}}});
  h.send({type:'turnEnd',usage:{input:10000,output:100},agents:{gpt:{tokens:50000,input:10000,cacheRead:39000,output:1000}}});
  const text=h.texts().join('\n');
  assert.match(text,/59k entrada/);assert.match(text,/66% do cache/);
  assert.match(text,/inclui agentes: 50k tokens/);
});

test('painel apresenta agentes mesmo quando o turno falha e identifica modelo legado desconhecido', () => {
  const h = harness();
  h.byId.usagePop.hidden = false;
  h.send({ type: 'turnEnd', stopReason: 'error', agents: { gpt: { tokens: 25, input: 20, output: 5 } } });
  const html = h.byId.usagePop.__store.innerHTML;
  assert.match(html, /GPT \(agentes; modelo não registrado\)/);
  assert.doesNotMatch(html, /gpt-6\.2-astra/);
});

const tool = (status) => ({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'execute', title: 'flutter test', status } });

test('chat: conversa reaberta com o último pedido pela metade mostra o motivo e não deixa nada "rodando"', () => {
  const h = harness();
  h.send({ type: 'replay', events: [user, tool('in_progress')] });
  const all = h.texts();
  assert.ok(all.some((t) => /Este pedido não terminou: a conversa foi fechada antes da resposta/.test(t)), 'falta a justificativa');
  assert.ok(all.includes('interrompido'), 'a ferramenta deveria aparecer como interrompida');
  const rodando = h.made.filter((e) => e.__store.textContent === 'rodando');
  assert.equal(rodando.length, 1); // só o primeiro desenho, antes de fechar; nada fica assim no fim
});

test('chat: conversa reaberta que terminou normalmente não ganha aviso de interrompido', () => {
  const h = harness();
  h.send({ type: 'replay', events: [user, tool('in_progress'), { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } }, { type: 'turnEnd', stopReason: 'end_turn' }] });
  const all = h.texts();
  assert.ok(!all.some((t) => /Este pedido não terminou/.test(t)));
  assert.ok(!all.includes('interrompido'));
});

test('chat: parar no meio fecha as ferramentas que estavam rodando', () => {
  const h = harness();
  h.send({ type: 'replay', events: [user, tool('in_progress'), { type: 'turnEnd', stopReason: 'cancelled' }] });
  const all = h.texts();
  assert.ok(all.includes('interrompido'));
  assert.ok(!all.some((t) => /Este pedido não terminou/.test(t)));
});

test('rolagem: o desenho encolher e crescer de volta não faz o chat parar de acompanhar; o usuário rolar para cima faz', () => {
  const h = harness();
  const msgs = h.byId.messages;
  const at = (top, height) => {
    msgs.scrollTop = top;
    msgs.scrollHeight = height;
    msgs.clientHeight = 500;
  };
  // no fim da conversa, acompanhando
  at(1500, 2000);
  msgs.dispatch('scroll');
  // o fluxo de agentes se redesenha: a página encolhe (o navegador puxa a rolagem para 1200) e cresce
  // de volta para 2400 antes do evento de rolagem chegar
  at(1200, 2400);
  msgs.dispatch('scroll');
  // chega mais texto da resposta: o chat tem que descer sozinho
  h.send({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', title: 'ler', status: 'in_progress' } });
  assert.equal(msgs.scrollTop, 2400, 'o chat parou de acompanhar sem o usuário ter rolado');
  // agora o usuário rola para cima com a roda do mouse: o chat para de puxar para o fim
  msgs.dispatch('wheel', { deltaY: -120 });
  at(1700, 2400);
  msgs.dispatch('scroll');
  h.send({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'r2', kind: 'read', title: 'ler mais', status: 'in_progress' } });
  assert.equal(msgs.scrollTop, 1700, 'puxou para o fim enquanto o usuário lia lá em cima');
});

test('rolagem: arrastar a barra devagar (mais de 1 s parado) não briga com o usuário', () => {
  const h = harness();
  const msgs = h.byId.messages;
  msgs.clientHeight = 500;
  msgs.scrollTop = 1500;
  msgs.scrollHeight = 2000;
  msgs.dispatch('scroll');
  msgs.dispatch('pointerdown'); // target === msgs: clique na barra
  const D = vm.runInContext('Date', h.ctx);
  const realNow = D.now;
  try {
    D.now = () => realNow() + 3000; // segurou 3 s antes de arrastar
    msgs.scrollTop = 900;
    msgs.dispatch('scroll');
    h.send({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: 'd1', kind: 'read', title: 'ler', status: 'in_progress' } });
    assert.equal(msgs.scrollTop, 900);
  } finally {
    D.now = realNow;
  }
});

test('abrir o seletor de modelos fecha a lista de comandos do chat', () => {
  const h = harness();
  const { modelBtn, picker, slash } = h.byId;
  picker.hidden = true;
  slash.hidden = false;
  modelBtn.dispatch('click', { stopPropagation() {} });
  assert.equal(picker.hidden, false);
  assert.equal(slash.hidden, true);
});

test('fila: mensagem que a IDE mandou para a fila sai do meio da conversa', () => {
  const h = harness();
  const user = h.made.length;
  h.send({ type: 'userBubble', text: 'segundo pedido' });
  const bubble = h.made.slice(user).find((e) => e.__store._text === 'segundo pedido');
  assert.ok(bubble, 'o balão não foi desenhado');
  let removed = false;
  bubble.remove = () => (removed = true);
  h.send({ type: 'retractUser', text: 'segundo pedido' });
  assert.equal(removed, true);
});

test('sinal de trabalho: faixa e caixa de texto mostram trabalhando, esperando e pronto até a próxima mensagem', () => {
  const h = harness();
  const w = h.byId.working;
  let perm = null;
  h.byId.messages.querySelector = (q) => (/perm/.test(q) ? perm : null);
  h.send({ type: 'busy', busy: true });
  assert.equal(w.__store.dataset.state, 'working');
  assert.equal(w.hidden, false);
  assert.ok(h.byId.composer.classList.contains('is-working'));
  assert.match(h.byId.input.placeholder, /trabalhando/);
  perm = {};
  h.send({ type: 'busy', busy: true });
  assert.equal(w.__store.dataset.state, 'waiting');
  assert.ok(h.byId.composer.classList.contains('is-waiting'));
  perm = null;
  h.send({ type: 'turnEnd', stopReason: 'end_turn' });
  h.send({ type: 'busy', busy: false });
  assert.equal(w.__store.dataset.state, 'done');
  assert.equal(w.hidden, false, 'pronto continua na tela');
  assert.ok(!h.byId.composer.classList.contains('is-working'));
  // parar de propósito não aparece como pronto
  h.send({ type: 'busy', busy: true });
  h.send({ type: 'turnEnd', stopReason: 'cancelled' });
  h.send({ type: 'busy', busy: false });
  assert.equal(w.__store.dataset.state, 'stopped');
  h.send({ type: 'busy', busy: true });
  h.send({ type: 'turnEnd', stopReason: 'error' });
  h.send({ type: 'busy', busy: false });
  assert.equal(w.__store.dataset.state, 'error');
});

test('vigia: trabalhando sem sinal da IA por 5 min avisa e oferece diagnóstico; sinal novo volta ao normal', () => {
  const h = harness();
  h.byId.messages.querySelector = () => null;
  const ticks = [];
  h.ctx.setInterval = (fn) => (ticks.push(fn), 1);
  vm.runInContext('const __realNow = Date.now; Date.now = () => globalThis.__fakeNow || __realNow();', h.ctx);
  h.ctx.__fakeNow = Date.now();
  const tick = () => ticks.forEach((fn) => fn());
  h.send({ type: 'busy', busy: true });
  assert.equal(h.byId.working.__store.dataset.state, 'working');
  h.ctx.__fakeNow += 6 * 60 * 1000;
  // leitura de uso não conta como sinal de trabalho
  h.send({ type: 'update', update: { sessionUpdate: 'usage_update', used: 1, size: 2 } });
  tick();
  assert.equal(h.byId.working.__store.dataset.state, 'stalled');
  h.send({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'oi' } } });
  tick();
  assert.equal(h.byId.working.__store.dataset.state, 'working');
});

test('fim do turno: lista arquivos alterados com diff e desfazer por arquivo, e mostra o que entrou no pedido', () => {
  const h = harness();
  h.send({ type: 'busy', busy: true });
  h.send({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'feito' } } });
  h.send({
    type: 'turnEnd',
    stopReason: 'end_turn',
    checkpoint: { id: 'cp1', files: ['a.js', 'b.js'], changes: [{ path: 'a.js', action: 'modified', lines: 3 }, { path: 'b.js', action: 'created', lines: null }] },
    audit: { rules: ['Sem comentários'], memories: [], skills: ['gemini-design'] },
  });
  const html = h.texts().join('\n');
  assert.match(html, /Arquivos alterados \(2\)/);
  assert.match(html, /a\.js/);
  assert.match(html, /3 linhas/);
  assert.match(html, /1 regra · 1 skill/);
  assert.match(html, /Sem comentários/);
  const review = h.made.find((e) => e.__store.textContent === 'Ver alterações');
  review.dispatch('click');
  assert.deepEqual({ ...h.posted.at(-1) }, { type: 'reviewChanges', id: 'cp1' });
  // desfazer pede confirmação antes de mandar
  const undo = h.made.find((e) => e.__store.innerHTML === 'desfazer');
  undo.dispatch('click');
  assert.notEqual((h.posted.at(-1) || {}).type, 'undoFile');
  undo.dispatch('click');
  assert.deepEqual({ ...h.posted.at(-1) }, { type: 'undoFile', id: 'cp1', path: 'a.js' });
  h.send({ type: 'undoFileResult', id: 'cp1', path: 'a.js', ok: true });
  assert.equal(undo.__store.textContent, 'desfeito');
  const diff = h.made.find((e) => e.__store.innerHTML === 'diff');
  diff.dispatch('click');
  assert.deepEqual({ ...h.posted.at(-1) }, { type: 'fileDiff', id: 'cp1', path: 'a.js' });
});

test('arquivo visível sem cópia para desfazer ainda abre a revisão do turno', () => {
  const h = harness();
  h.send({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sprites atualizados.' } } });
  h.send({ type: 'turnEnd', stopReason: 'end_turn', checkpoint: {
    id: 'cp-media', files: [], changes: [{ path: 'assets/atlas.png', action: 'modified', canUndo: false }],
  } });
  assert.match(h.texts().join('\n'), /Ver alterações/);
  assert.match(h.texts().join('\n'), /assets\/atlas.png/);
  assert.ok(!h.texts().some(text => text === 'Desfazer turno' || text === 'desfazer'));
});

test('economia no rodapé: porta que respondeu mostra que o orquestrador não foi chamado, com a média de custo', () => {
  const h = harness();
  h.send({ type: 'busy', busy: true });
  h.send({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } } });
  h.send({ type: 'turnEnd', stopReason: 'end_turn', usage: { input: 1000, output: 100, costUsd: 0.02 } });
  h.send({ type: 'busy', busy: false });
  h.send({ type: 'busy', busy: true });
  h.send({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'oi!' } } });
  h.send({ type: 'turnEnd', stopReason: 'end_turn', engine: 'gate', model: 'Porta de entrada · haiku' });
  assert.match(h.texts().join('\n'), /O orquestrador não foi chamado \(economia ≈ US\$ 0,02\)/);
});
