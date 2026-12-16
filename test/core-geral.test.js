'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const proc = require('../lib/proc');

// ---------- mock mínimo do vscode para carregar extension.js ----------
function anyProxy() {
  const fn = function () {};
  return new Proxy(fn, {
    get: (t, k) => {
      if (k === 'then') return undefined;
      if (k === Symbol.toPrimitive) return () => '';
      if (k === Symbol.iterator) return function* () {};
      return anyProxy();
    },
    apply: () => anyProxy(),
    construct: () => anyProxy(),
  });
}
function wrap(obj) {
  return new Proxy(obj, {
    get: (t, k) => {
      if (k in t) {
        const v = t[k];
        return v && typeof v === 'object' && !Array.isArray(v) ? wrap(v) : v;
      }
      if (k === 'then') return undefined;
      return anyProxy();
    },
  });
}
const vscodeMock = wrap({
  workspace: {
    workspaceFolders: undefined,
    isTrusted: true,
    textDocuments: [],
    getConfiguration: () => ({ get: (k, d) => d, update: async () => {}, inspect: () => ({}) }),
    asRelativePath: (u) => String(u),
  },
  window: {
    activeTextEditor: undefined,
    showInformationMessage: async () => undefined,
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
  },
  env: { appName: 'Visual Studio Code' },
  Uri: { file: (p) => ({ fsPath: p, toString: () => `file:///${p}` }) },
});
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return vscodeMock;
  return originalLoad.call(this, request, ...rest);
};
const { _test } = require('../extension');
Module._load = originalLoad;
const { ApotheosysProvider, detectReposCached, compactLimits } = _test;

const { SessionStore } = require('../sessions');
const { MemoryStore, readJson, writeJson } = require('../knowledge');
const { CheckpointStore } = require('../checkpoints');
const { WorktreeManager } = require('../worktrees');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(ready) {
  const deadline = Date.now() + 5000;
  while (!ready() && Date.now() < deadline) await sleep(5);
  assert.ok(ready(), 'o estado esperado não foi atingido');
}
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('limites de modelos aguardam o turno ativo sem interromper outros trabalhos', async () => {
  const messages=[];
  const p=Object.assign(Object.create(ApotheosysProvider.prototype),{engine:{},modelPolicy:()=>({gpt:{enabled:true,models:{}}}),postSession(){},postMentions(){},engineBusy:()=>true,post:m=>messages.push(m),restartKeepingChat(){throw Error('não deve reiniciar no meio do turno');}});
  await p.onModelPolicyChanged();
  assert.equal(p.pendingAccessRestart,true);
  assert.match(messages[0].text,/após o turno ativo/);
});

test('novo turno reabre a sessão com a trava atual antes que o monitor de arquivos seja chamado', async () => {
  const policy = { gpt: { enabled: true, models: {} } };
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
    engine: { sessionId: 'thread-preserved', totals: { input: 1 }, opts: { modelPolicy: {} } },
    modelPolicy: () => policy,
    start: async (resume, keepUi) => {
      assert.deepEqual(resume, { sessionId: 'thread-preserved', totals: { input: 1 } });
      assert.equal(keepUi, true);
      p.engine.opts.modelPolicy = policy;
    },
  });
  await p.ensureEngineModelPolicy();
  assert.equal(p.engineUsesModelPolicy(p.engine), true);
});

test('novo turno reabre a sessão quando uma ponte perde disponibilidade', async () => {
  const helpers = { claude: false, gpt: true, gemini: true };
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
    modelPolicy: () => ({}),
    helperAvailability: () => helpers,
    engine: { sessionId: 'thread-1', opts: { helpers: { ...helpers, claude: true } } },
    start: async (resume, keepUi) => {
      assert.equal(resume.sessionId, 'thread-1');
      assert.equal(keepUi, true);
      p.engine.opts.helpers = helpers;
    },
  });
  await p.ensureEngineModelPolicy();
  assert.equal(p.engineUsesCurrentHelpers(p.engine), true);
});

test('sessão retomada recebe atualização e remoção dos limites de modelos uma única vez', () => {
  let policy={gpt:{enabled:true,models:{'gpt:luna':{enabled:true,efforts:['low']}}}};
  const p=Object.assign(Object.create(ApotheosysProvider.prototype),{session:{},modelPolicy:()=>policy,modelCatalog:()=>[{value:'gpt:luna',efforts:['low']}]});
  assert.match(p.modelPolicyNote(),/Limites de modelos/);
  assert.equal(p.modelPolicyNote(),null);
  policy={};
  assert.match(p.modelPolicyNote(),/limites adicionais.*removidos/);
  assert.equal(p.modelPolicyNote(),null);
});

test('sessão retomada recebe revogação quando a opção de credenciais é desligada', () => {
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), { session: { chatCredentialsEnabled: true } });
  assert.match(p.credentialPolicyNote(), /permissão anterior.*revogada/);
  assert.equal(p.session.chatCredentialsEnabled, false);
  assert.equal(p.credentialPolicyNote(), null);
});

test('fila do projeto executa cada canal na própria sessão, inclusive depois de reabrir', async () => {
  const calls = [];
  const make = (id, history) => Object.assign(Object.create(ApotheosysProvider.prototype), {
    channelId: id, tabs: new Set(), transcript: history,
    prompt: async function (text) { calls.push({ id: this.channelId, history: this.transcript, text }); this.turnText = this.transcript[0]; },
    applyEnginePending: async () => {},
  });
  const principal = make('chat-1', ['teste 1 + 1']);
  const task = make('chat-2', ['implementar pipeline Dagu']);
  principal.tabs.add(task);
  assert.equal((await principal.executeProjectTurn({ channelId: 'chat-2', text: 'Continua...' }, {}, '')).text, 'implementar pipeline Dagu');
  await principal.executeProjectTurn({ channelId: 'chat-1', text: 'quanto foi?' }, {}, '');
  assert.deepEqual(calls.map(c => c.history), [['implementar pipeline Dagu'], ['teste 1 + 1']]);
  assert.equal(principal._projectExecutor, null);
  await assert.rejects(principal.executeProjectTurn({ channelId: 'desconhecido', text: 'continue' }, {}, ''), /contexto deste chat/);
  await assert.rejects(principal.executeProjectTurn({ channelId: 'chat-1', isRemote: true }, {}, ''), /histórico isolado/);
  assert.equal(calls.length, 2);
});

test('restauração antiga abandona thread compartilhada e recupera Livro sem apagar o original', async () => {
  const { Ledger } = require('../lib/ledger');
  const dir = tmp('apo-restore-isolated-');
  try {
    const old = { id: 'sess-dagu', engines: { unified: 'sessao-do-teste' }, transcript: [{ role: 'user', text: '1 + 1' }],
      events: [{ type: 'user', text: 'Implemente o pipeline Dagu.' }, { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Inspeção feita.' } } }, { type: 'turnEnd' }] };
    new Ledger(path.join(dir, 'livro'), old.id).append({ user: '1 + 1', answer: '2' });
    const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
      storageDir: dir, store: { load: () => old }, busy: false, parent: null,
      subWarned: new Set(), pendingKills: new Map(),
      clearSaveTimer() {}, saveSession() {}, stop() {}, writeLedgerPointer() {}, setTitle() {}, post() {}, postSession() {}, postRecent() {}, postContextStats() {},
      postWorktrees: async () => {}, orchestratorChoices: () => [],
    });
    assert.equal(p.restoreSession(old.id), true);
    assert.deepEqual(p.pendingResume.engines, {});
    assert.equal(p.transcript[0].text, 'Implemente o pipeline Dagu.');
    assert.equal(new Ledger(path.join(dir, 'livro'), old.id).entries()[0].user, '1 + 1');
    assert.equal(new Ledger(path.join(dir, 'livro'), old.ledgerId).entries()[0].user, 'Implemente o pipeline Dagu.');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------- provider montado à mão, só com o que o fluxo de prompt usa ----------
function makeEngine(kind, behavior) {
  const e = {
    kind,
    calls: [],
    cancelled: false,
    async prompt(blocks) {
      e.calls.push(blocks);
      return behavior(e, blocks);
    },
    cancel() {
      e.cancelled = true;
    },
    dispose() {},
  };
  return e;
}

function makeProvider(engines) {
  const p = Object.create(ApotheosysProvider.prototype);
  // contas numa pasta vazia: o teste nunca lê nem grava o ~/.apotheosys de quem roda
  p.accountStoreOverride = new (require('../accounts').AccountStore)(fs.mkdtempSync(path.join(os.tmpdir(), 'apo-acct-mp-')));
  const dir = tmp('apo-core-sess-');
  Object.assign(p, {
    output: { appendLine() {} },
    posts: [],
    queue: [],
    busy: false,
    engine: engines['claude:sonnet'],
    starting: null,
    startSeq: 0,
    swapDepth: 0,
    turnRunning: false,
    cancelPending: false,
    verifyAbort: null,
    pendingVerifyFix: null,
    verifyCycle: 0,
    pendingKills: new Set(),
    pendingProviderChange: null,
    pendingAccessRestart: false,
    pendingSteer: null,
    steerNote: null,
    agySubs: [],
    subWarned: new Set(),
    runningAgents: new Map(),
    permissions: new Map(),
    transcript: [],
    turnText: '',
    turnFiles: new Set(),
    handoff: null,
    resumedFrom: null,
    subUsage: {},
    liveLimits: {},
    forcedLimits: {},
    orchestrator: 'claude:sonnet',
    preferred: 'claude:sonnet',
    fallback: null,
    session: null,
    store: new SessionStore(dir),
    idleCompactTimer: null,
    postTurnCompactTimer: null,
    compacting: null,
    turnsSinceCompact: 0,
    lastUsageCtx: null,
    lastSystemPromptLen: 0,
    projectOrchestrator: null,
    parent: null,
    _activeChannelNote: '',
    autonomy: 'auto',
    helperNoteKey: '',
    startCalls: 0,
  });
  p.post = (m) => p.posts.push(m);
  p.postLocal = p.post;
  for (const k of ['failPermissions', 'postContextStats', 'postToolsmith', 'notifyPendingToolsmith', 'bump', 'refreshUsage', 'saveSession', 'postSession']) p[k] = () => {};
  p.postWorktrees = async () => {};
  p.rulesNote = () => '';
  p.backgroundNote = () => '';
  p.mentionsNote = () => '';
  p.memoryNote = () => '';
  p.helperNote = () => null;
  p.memoryMatches = () => [];
  p.detectLearningCandidate = () => null;
  p.kbConfig = () => ({ rulesOn: false, skillsOn: false });
  p.orchestratorName = () => (p.orchestrator.startsWith('claude') ? 'Claude' : 'Gemini');
  p.orchestratorChoices = () => [{ value: 'claude:sonnet' }, { value: 'gemini:gemini-3' }];
  // start de verdade derruba a engine (stop) e leva um tempo para subir a outra
  p.start = async function () {
    this.startCalls++;
    this.stop();
    await sleep(40);
    this.engine = engines[this.orchestrator];
  };
  p.cleanup = () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  return p;
}

test('chats independentes executam demandas simultâneas sem passar pela fila global', async () => {
  let active = 0, maximum = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const run = async () => { active++; maximum = Math.max(maximum, active); await gate; active--; return { stopReason: 'end_turn' }; };
  const a = makeProvider({ 'claude:sonnet': makeEngine('claude', run) });
  const b = makeProvider({ 'claude:sonnet': makeEngine('claude', run) });
  try {
    const first = a.prompt('Implemente a demanda em one-api e one-portal.');
    const second = b.prompt('Implemente a outra demanda no c-care.');
    await waitUntil(() => maximum === 2);
    assert.equal(maximum, 2);
    assert.match(a.engine.calls[0][0].text, /Ambiente detectado na máquina/);
    assert.equal(a.busy, true);
    assert.equal(b.busy, true);
    release();
    await Promise.all([first, second]);
    assert.match(a.transcript[0].text, /one-api/);
    assert.match(b.transcript[0].text, /c-care/);
    assert.notEqual(a.session.id, b.session.id);
    assert.equal(require('../package.json').contributes.configuration.properties['apotheosys.orchestrator.singlePerProject'].default, false);
  } finally { release(); a.cleanup(); b.cleanup(); }
});

test('pausar preserva pedido, progresso e fila; continuar após reabrir retoma só esse chat', async () => {
  let finish;
  const engine = makeEngine('claude', () => new Promise(resolve => { finish = resolve; }));
  const p = makeProvider({ 'claude:sonnet': engine });
  const other = makeProvider({ 'claude:sonnet': makeEngine('claude', async () => ({ stopReason: 'end_turn' })) });
  p.saveSession = () => { if (p.session) p.store.save({ ...p.session, transcript: p.transcript }); };
  try {
    const run = p.prompt('Corrija a integração dos laboratórios.');
    await waitUntil(() => typeof finish === 'function');
    p.turnText = 'Arquivo de configuração já conferido.';
    p.queue = [{ text: 'depois revise o diff', attachments: [] }];
    p.pauseExecution();
    assert.equal(engine.cancelled, true);
    assert.equal(other.engine.cancelled, false);
    assert.equal(p.session.paused.text, 'Corrija a integração dos laboratórios.');
    assert.equal(p.session.paused.queue.length, 1);
    finish({ stopReason: 'cancelled' });
    await run;
    const saved = p.store.load(p.session.id);
    assert.equal(saved.paused.text, 'Corrija a integração dos laboratórios.');
    assert.ok(saved.transcript.some(e => e.text.includes('configuração já conferido')));
    assert.equal(p.queue.length, 0);
    other.session = saved;
    other.transcript = saved.transcript;
    other.drainNext = () => {};
    await other.resumePausedExecution();
    assert.equal(other.session.paused, null);
    assert.equal(other.engine.calls.length, 1);
    assert.ok(other.engine.calls[0].some(block => /Pedido original:\nCorrija a integração dos laboratórios/.test(block.text)));
    assert.equal(other.queue[0].text, 'depois revise o diff');
  } finally { if (finish) finish({ stopReason: 'cancelled' }); p.cleanup(); other.cleanup(); }
});

test('continuar pausa repassa a escolha de anexar editor ao prompt', async () => {
  const p=makeProvider({});
  try {
    p.saveSession=()=>{};const calls=[];p.prompt=async(...args)=>calls.push(args);
    for(const attach of [true,false]) {
      p.session={paused:{text:'Continue',attach,label:'arquivo',queue:[]}};
      await p.resumePausedExecution();assert.equal(calls.at(-1)[1],attach);
      assert.equal(calls.at(-1)[2],'arquivo');
    }
  } finally {p.cleanup();}
});

test('failover: prompt novo durante a troca de engine vai para a fila, sem rodar em paralelo', async () => {
  let active = 0;
  let maxActive = 0;
  const claude = makeEngine('claude', async () => {
    throw new Error('Claude AI usage limit reached');
  });
  const gemini = makeEngine('gemini', async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await sleep(20);
    active--;
    return { stopReason: 'end_turn' };
  });
  const p = makeProvider({ 'claude:sonnet': claude, 'gemini:gemini-3': gemini });
  let resumeStartup;
  const startup = new Promise(resolve => { resumeStartup = resolve; });
  p.start = async () => { p.stop(); await startup; p.engine = gemini; };
  try {
    const first = p.prompt('primeiro pedido');
    await waitUntil(() => p.engine === null);
    // estamos dentro do start() da reserva: antes, stop() zerava busy aqui
    assert.equal(p.busy, true);
    await p.prompt('segundo pedido');
    assert.equal(p.queue.length, 1, 'o segundo pedido devia ter ido para a fila');
    resumeStartup();
    await first;
    await waitUntil(() => gemini.calls.length === 2 && !p.busy);
    assert.equal(maxActive, 1);
    assert.equal(gemini.calls.length, 2);
    assert.equal(p.orchestrator, 'gemini:gemini-3');
    assert.equal(p.busy, false);
  } finally {
    resumeStartup();
    p.cleanup();
  }
});

test('failover: Parar durante a troca é aplicado quando a reserva sobe', async () => {
  const claude = makeEngine('claude', async () => {
    throw new Error('You have hit your usage limit');
  });
  const gemini = makeEngine('gemini', async () => ({ stopReason: 'end_turn' }));
  const p = makeProvider({ 'claude:sonnet': claude, 'gemini:gemini-3': gemini });
  let resumeStartup;
  const startup = new Promise(resolve => { resumeStartup = resolve; });
  p.start = async () => { p.stop(); await startup; p.engine = gemini; };
  try {
    const run = p.prompt('faz algo');
    await waitUntil(() => p.engine === null);
    assert.equal(p.engine, null, 'devia estar no meio da troca');
    p.cancel();
    resumeStartup();
    await run;
    assert.equal(gemini.calls.length, 0, 'o pedido não devia ter sido reenviado');
    const end = p.posts.filter((m) => m.type === 'turnEnd').pop();
    assert.equal(end.stopReason, 'cancelled');
    assert.equal(p.busy, false);
    assert.equal(p.cancelPending, false);
  } finally {
    resumeStartup();
    p.cleanup();
  }
});

test('turno de outro chat (orquestrador único) não deixa busy preso depois de failover', async () => {
  const claude = makeEngine('claude', async () => {
    throw new Error('rate limit exceeded');
  });
  const gemini = makeEngine('gemini', async () => ({ stopReason: 'end_turn' }));
  const p = makeProvider({ 'claude:sonnet': claude, 'gemini:gemini-3': gemini });
  try {
    await p.prompt('pedido de outra aba', false, null, [], { _fromOrchestrator: true });
    assert.equal(p.busy, false);
    assert.equal(p.turnRunning, false);
    assert.equal(gemini.calls.length, 1);
  } finally {
    p.cleanup();
  }
});

test('compactação pós-turno: agressiva depois de failover e quando o contexto passa do limite', () => {
  const p = makeProvider({ 'claude:sonnet': makeEngine('claude', async () => ({})) });
  try {
    p.transcript = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: 'x' }));
    assert.equal(p.postTurnCompactReason(), null);
    p.orchestrator = 'gemini:gemini-3';
    p.fallback = { from: 'Claude', reason: 'limite' };
    p.turnsSinceCompact = 3;
    assert.equal(p.postTurnCompactReason(), null);
    p.turnsSinceCompact = 10;
    assert.equal(p.postTurnCompactReason().reason, 'failover');
    p.orchestrator = 'claude:sonnet';
    p.fallback = null;
    p.lastUsageCtx = { used: 80, size: 100 };
    assert.equal(p.postTurnCompactReason().reason, 'limit');
  } finally {
    p.cleanup();
  }
});

test('compactação de fundo desiste se o usuário manda algo durante o resumo', async () => {
  const engine = makeEngine('claude', async () => ({ stopReason: 'end_turn' }));
  const p = makeProvider({ 'claude:sonnet': engine });
  try {
    p.transcript = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `msg ${i}` }));
    p.quickAiExes = async () => {
      await sleep(60);
      return {};
    };
    const compact = p.compactConversation({ auto: true, background: true, reason: 'limit', percent: 80 });
    await sleep(10);
    await p.prompt('pergunta nova');
    await compact;
    assert.equal(p.startCalls, 0, 'não devia reiniciar a engine');
    assert.equal(p.handoff, null);
    assert.equal(engine.calls.length, 1);
    assert.ok(p.transcript.length >= 12, 'o histórico não devia ter sido trocado pelo resumo');
  } finally {
    p.cleanup();
  }
});

test('compactação de fundo aplica o resumo quando ninguém interrompe', async () => {
  const engine = makeEngine('claude', async () => ({ stopReason: 'end_turn' }));
  const p = makeProvider({ 'claude:sonnet': engine });
  try {
    p.transcript = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `msg ${i} em src/a.js` }));
    p.turnsSinceCompact = 9;
    p.quickAiExes = async () => ({});
    await p.compactConversation({ auto: true, background: true, reason: 'failover', percent: 10 });
    assert.equal(p.startCalls, 1);
    assert.equal(p.transcript.length, 1);
    assert.equal(p.turnsSinceCompact, 0);
    assert.match(p.handoff.intro, /troca de IA/);
  } finally {
    p.cleanup();
  }
});

test('detectRepos fica em cache por cwd', () => {
  const dir = tmp('apo-core-repos-');
  try {
    const a = detectReposCached(dir);
    fs.mkdirSync(path.join(dir, 'sub', '.git'), { recursive: true });
    assert.equal(detectReposCached(dir), a);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------- knowledge ----------
test('readJson devolve cópias independentes e o cache não é alterado por fora', () => {
  const dir = tmp('apo-core-json-');
  try {
    const f = path.join(dir, 'a.json');
    writeJson(f, { list: [1, 2] });
    const a = readJson(f, null);
    a.list.push(3);
    a.extra = true;
    const b = readJson(f, null);
    assert.deepEqual(b, { list: [1, 2] });
    for (let i = 0; i < 50; i++) writeJson(path.join(dir, `x${i}.json`), { i });
    assert.deepEqual(readJson(f, null), { list: [1, 2] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('MemoryStore.search usa índice em cache, invalida em write e em mudança externa, não em touch', () => {
  const dir = tmp('apo-core-mem-');
  const cwd = tmp('apo-core-proj-');
  try {
    const m = new MemoryStore(dir);
    m.save(cwd, { text: 'usamos pnpm para instalar dependências', tags: ['pnpm'], scope: 'global' });
    const r1 = m.search(cwd, { query: 'pnpm', touch: true });
    assert.equal(r1.length, 1);
    const idx1 = m.searchIndex(cwd);
    m.touch([r1[0].id]);
    m.flushHits();
    assert.equal(m.searchIndex(cwd), idx1, 'touch/flushHits não devem invalidar');
    m.save(cwd, { text: 'testes rodam com node test', tags: ['testes'], scope: 'global' });
    assert.notEqual(m.searchIndex(cwd), idx1, 'write deve invalidar');
    assert.equal(m.search(cwd, { query: 'testes' }).length, 1);
    // outra janela gravou o arquivo
    const data = JSON.parse(fs.readFileSync(m.globalFile, 'utf8'));
    data.memories.push({ id: 'm_ext', text: 'deploy vai pela pipeline do gitlab', tags: ['deploy'], created: Date.now() });
    fs.writeFileSync(m.globalFile, JSON.stringify(data, null, 2));
    assert.equal(m.search(cwd, { query: 'deploy gitlab' }).length, 1);
    // filtro de tipos é outra entrada do cache
    assert.equal(m.search(cwd, { query: 'pnpm', types: ['armadilha'] }).length, 0);
    // resultado é cópia: mexer nele não muda a próxima busca
    const r2 = m.search(cwd, { query: 'pnpm' });
    r2[0].tags.push('sujeira');
    assert.ok(!m.search(cwd, { query: 'pnpm' })[0].tags.includes('sujeira'));
    assert.ok(m.search(cwd, { query: 'pnpm' })[0].hits >= 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------- sessions ----------
test('loadIndex só abre as sessões que divergem do índice', () => {
  const dir = tmp('apo-core-idx-');
  try {
    const s1 = new SessionStore(dir);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const s = s1.create({ cwd: '.' });
      s.title = `t${i}`;
      s.events.push({ type: 'user', text: 'oi' });
      s1.save(s);
      ids.push(s.id);
    }
    const idxFile = path.join(dir, 'index.json');
    const idx = JSON.parse(fs.readFileSync(idxFile, 'utf8'));
    delete idx[ids[0]];
    idx.fantasma = { id: 'fantasma', title: 'x', updated: 1 };
    fs.writeFileSync(idxFile, JSON.stringify(idx));
    // se loadIndex reparsear tudo, esta sessão sairia do índice (JSON inválido)
    fs.writeFileSync(path.join(dir, `${ids[1]}.json`), '{ corrompido');
    const s2 = new SessionStore(dir);
    const out = s2.loadIndex();
    assert.ok(out[ids[0]], 'a entrada que faltava volta');
    assert.equal(out[ids[1]].title, 't1', 'a entrada que já existia não foi reprocessada');
    assert.ok(!out.fantasma, 'entrada sem arquivo sai');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('SessionStore.save não regrava sessão sem mudança', () => {
  const dir = tmp('apo-core-save-');
  try {
    const st = new SessionStore(dir);
    const s = st.create({ cwd: '.' });
    st.record(s, { type: 'user', text: 'oi' });
    st.save(s);
    const f = st.file(s.id);
    const past = new Date(Date.now() - 60000);
    fs.utimesSync(f, past, past);
    st.save(s);
    assert.equal(Math.round(fs.statSync(f).mtimeMs / 1000), Math.round(past.getTime() / 1000));
    s.title = 'novo';
    st.save(s);
    assert.ok(fs.statSync(f).mtimeMs > past.getTime() + 1000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------- checkpoints ----------
test('checkpoint de turno sem alteração não ocupa vaga e a poda ordena pelo id', async () => {
  const storage = tmp('apo-core-cp-');
  const work = tmp('apo-core-cpw-');
  try {
    fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
    const store = new CheckpointStore(storage);
    const cp = await store.capture(work, { text: 'nada' });
    const fin = await store.finalize(cp.id, work);
    assert.equal(fin.ok, true);
    assert.equal(fin.changedCount, 0);
    assert.equal(store.list(work).length, 0);
    // 17 checkpoints antigos sem meta.json legível: a poda usa a hora do id
    const ws = store.wsDir(work);
    const base = Date.now() - 100000;
    for (let i = 0; i < 17; i++) fs.mkdirSync(path.join(ws, `cp_${(base + i).toString(36)}_abcdef`), { recursive: true });
    store.pruneDir(ws);
    const left = fs.readdirSync(ws).sort();
    assert.equal(left.length, 15);
    assert.ok(!left.includes(`cp_${base.toString(36)}_abcdef`), 'o mais antigo sai');
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---------- worktrees ----------
async function git(cwd, args) {
  const res = await proc.run('git', args, { cwd, timeoutMs: 15000 });
  assert.equal(res.code, 0, `git ${args.join(' ')} falhou: ${res.err || res.out}`);
  return res;
}

test('sweepOrphans remove só sobras limpas e antigas e nunca branch com commits não mesclados', async () => {
  const repo = tmp('apo-core-wtr-');
  const base = tmp('apo-core-wtb-');
  try {
    await git(repo, ['init']);
    await git(repo, ['config', 'core.autocrlf', 'false']);
    await git(repo, ['config', 'user.name', 'Teste']);
    await git(repo, ['config', 'user.email', 'teste@local']);
    fs.writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-m', 'inicial']);

    const creator = new WorktreeManager(repo, { baseDir: base });
    const limpo = await creator.create('limpo');
    const sujo = await creator.create('sujo');
    const commit = await creator.create('commit');
    const novo = await creator.create('novo');
    fs.writeFileSync(path.join(sujo.dir, 'app.txt'), 'mexido\n');
    fs.writeFileSync(path.join(commit.dir, 'novo.txt'), 'x\n');
    await git(commit.dir, ['add', '-A']);
    await git(commit.dir, ['commit', '-m', 'trabalho do agente']);
    await git(repo, ['branch', 'apo-wt-solta-aaaaaa']);
    await git(repo, ['branch', 'apo-wt-solta2-bbbbbb', commit.branch]);
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    for (const w of [limpo, sujo, commit]) fs.utimesSync(path.join(w.dir, '.git'), old, old);

    // instância nova: simula a ativação depois de um crash
    const r = await new WorktreeManager(repo, { baseDir: base }).sweepOrphans();
    assert.deepEqual(r.removed, [limpo.branch]);
    assert.ok(r.branchesDeleted.includes(limpo.branch));
    assert.ok(r.branchesDeleted.includes('apo-wt-solta-aaaaaa'), 'branch sem worktree e mesclada sai');
    assert.ok(!r.branchesDeleted.includes('apo-wt-solta2-bbbbbb'), 'branch com commit não mesclado fica');
    assert.ok(fs.existsSync(sujo.dir) && fs.existsSync(commit.dir) && fs.existsSync(novo.dir));
    assert.ok(!fs.existsSync(limpo.dir));
    const branches = (await git(repo, ['branch', '--list', 'apo-wt-*'])).out;
    assert.match(branches, new RegExp(commit.branch));
    assert.match(branches, /apo-wt-solta2-bbbbbb/);
    const reasons = Object.fromEntries(r.kept.map((k) => [k.id, k.reason]));
    assert.match(reasons[sujo.branch], /alterações/);
    assert.match(reasons[commit.branch], /não mesclados/);
    assert.match(reasons[novo.branch], /criado há pouco/);
  } finally {
    await proc.run('git', ['worktree', 'prune'], { cwd: repo, timeoutMs: 5000 }).catch(() => {});
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('sweepOrphans apaga pasta órfã antiga cujo registro sumiu de um repo acessível', async () => {
  const repo = tmp('apo-core-wto-');
  const base = tmp('apo-core-wtob-');
  try {
    await git(repo, ['init']);
    await git(repo, ['config', 'user.name', 'Teste']);
    await git(repo, ['config', 'user.email', 'teste@local']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-m', 'inicial']);
    const orphan = path.join(base, 'apo-wt-orfao-cccccc');
    fs.mkdirSync(orphan);
    fs.writeFileSync(path.join(orphan, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'apo-wt-orfao-cccccc')}\n`);
    const semPonteiro = path.join(base, 'apo-wt-sem-dddddd');
    fs.mkdirSync(semPonteiro);
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    fs.utimesSync(orphan, old, old);
    fs.utimesSync(semPonteiro, old, old);
    const r = await new WorktreeManager(repo, { baseDir: base }).sweepOrphans();
    assert.deepEqual(r.orphanDirsRemoved, ['apo-wt-orfao-cccccc']);
    assert.ok(fs.existsSync(semPonteiro), 'sem .git não dá para provar que é nosso');
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('limites da compactação vêm da configuração, com padrões e faixas seguras', () => {
  const cfg = (vals) => ({ get: (k, d) => (k in vals ? vals[k] : d) });
  const def = compactLimits(cfg({}));
  assert.deepEqual(def, { failoverTurns: 10, failoverPercent: 25, failoverChars: 250000, hardPercent: 75, maxChars: 600000 });
  const custom = compactLimits(cfg({ 'compact.failoverTurns': 0, 'compact.hardPercent': 200, 'compact.maxChars': 'lixo' }));
  assert.equal(custom.failoverTurns, 0);
  assert.equal(custom.hardPercent, 95);
  assert.equal(custom.maxChars, 600000);
});

test('sessão soma o gasto de cada turno por IA e o índice carrega o total', () => {
  const { addSpend, metaOf } = require('../sessions');
  const s = { id: 'x', events: [] };
  addSpend(s, { type: 'turnEnd', engine: 'claude', usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 50 } });
  addSpend(s, { type: 'turnEnd', engine: 'agy', usage: { input: 10, output: 5 } });
  addSpend(s, { type: 'turnEnd', engine: 'agy' });
  assert.equal(s.spend.tokens, 1065);
  assert.equal(s.spend.turns, 2);
  assert.equal(s.spend.byEngine.claude.tokens, 1050);
  assert.equal(s.spend.byEngine.agy.turns, 1);
  assert.equal(metaOf(s).spend.tokens, 1065);
});

test('gasto de conversas antigas é recalculado uma vez a partir dos turnos salvos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-spend-'));
  try {
    const store = new SessionStore(dir);
    const s = store.create({ cwd: dir });
    s.events.push({ type: 'user', text: 'oi' }, { type: 'turnEnd', engine: 'claude', usage: { input: 10, output: 5, cacheRead: 100 } });
    store.save(s);
    // simula índice antigo, sem o campo spend
    const idx = store.loadIndex();
    delete idx[s.id].spend;
    assert.equal(store.backfillSpend(0), true);
    assert.equal(store.list()[0].spend.tokens, 115);
    assert.equal(store.backfillSpend(0), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('alerta de conversa cara aparece uma vez a cada 20 milhões de tokens', () => {
  const notes = [];
  const fake = { session: { spend: { tokens: 5e6, turns: 5 } }, post: (m) => notes.push(m) };
  const check = () => ApotheosysProvider.prototype.checkSpendAlert.call(fake);
  check();
  assert.equal(notes.length, 0);
  fake.session.spend = { tokens: 21e6, turns: 10 };
  check();
  check();
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /21,0 milhões/);
  assert.match(notes[0].text, /2,1 milhões por pedido/);
  fake.session.spend = { tokens: 41e6, turns: 20 };
  check();
  assert.equal(notes.length, 2);
});

test('edição de subagente do Claude guarda o antes no checkpoint sem git', () => {
  const { ClaudeEngine } = require('../engines/claude');
  const dir = tmp('apo-core-subcp-');
  try {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'antes');
    const eng = Object.create(ClaudeEngine.prototype);
    const ups = [];
    Object.assign(eng, { subModels: new Map(), hidden: new Set(), emit: (u) => ups.push(u) });
    eng.onAssistant({ parent_tool_use_id: 'task1', message: { content: [
      { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: file, old_string: 'antes', new_string: 'depois' } },
      { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: file } },
    ] } });
    assert.deepEqual(ups[0].subFiles, [file]);
    assert.equal(ups[1].subFiles, undefined);

    const noted = [];
    const fake = { activeCheckpoint: { id: 'cp1', cwd: dir }, checkpoints: { noteFile: (...a) => noted.push(a) }, output: { appendLine() {} } };
    ups.forEach((u) => ApotheosysProvider.prototype.noteCheckpointFiles.call(fake, u));
    assert.deepEqual(noted, [['cp1', dir, file]]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('configurações da aba Limites: faixas e padrões, e as do package.json existem', () => {
  const { clampSetting, NUM_SETTINGS, BOOL_SETTINGS } = _test;
  assert.equal(clampSetting('lixo', NUM_SETTINGS['spend.alertTokens']), 20000000);
  assert.equal(clampSetting(0, NUM_SETTINGS['spend.alertTokens']), 0);
  assert.equal(clampSetting(999, NUM_SETTINGS['compact.hardPercent']), 95);
  assert.equal(clampSetting(0, NUM_SETTINGS['verify.maxCycles']), 1);
  const props = require('../package.json').contributes.configuration.properties;
  for (const k of [...Object.keys(NUM_SETTINGS), ...BOOL_SETTINGS]) assert.ok(props[`apotheosys.${k}`], `falta apotheosys.${k} no package.json`);
  for (const [k, [, , def]] of Object.entries(NUM_SETTINGS)) assert.equal(props[`apotheosys.${k}`].default, def, k);
});

test('mandar mensagem com a vista do chat já descartada (fechando a IDE) não lança', () => {
  const disposed = { get webview() { throw new Error('Webview is disposed'); } };
  const ok = [];
  const p = Object.create(ApotheosysProvider.prototype);
  p.parent = null;
  p.view = disposed;
  p.activeDock = p;
  p.editorPanel = { webview: { postMessage: (m) => { ok.push(m); return Promise.reject(new Error('disposed')); } } };
  assert.deepEqual(p.chatWebviews().length, 1);
  assert.doesNotThrow(() => p.postLocal({ type: 'status', state: 'ready' }));
  assert.equal(ok.length, 1);
  p.tabsPayload = () => ({ type: 'tabs' });
  p.saveDockState = () => {};
  assert.doesNotThrow(() => p.postTabs());
});

test('nenhum onDidDispose lê .webview do objeto que acabou de ser descartado', () => {
  const files = fs.readdirSync(path.join(__dirname, '..')).filter((f) => f.endsWith('.js'));
  const bad = [];
  for (const f of files) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const re = /(\w+)\.onDidDispose\(\(\) => \{([\s\S]*?)\n\s{4}\}\);/g;
    let m;
    while ((m = re.exec(src))) if (new RegExp(`\\b${m[1]}\\.webview\\b`).test(m[2])) bad.push(`${f}: ${m[1]}.onDidDispose`);
  }
  assert.deepEqual(bad, []);
});

test('IA sem cota: uma notificação por bloqueio informa quando volta e quais reservas têm cota', () => {
  const shown = [];
  const orig = vscodeMock.window.showInformationMessage;
  vscodeMock.window.showInformationMessage = async (msg) => {
    shown.push(msg);
    return undefined;
  };
  try {
    const p = Object.create(ApotheosysProvider.prototype);
    p.parent = null;
    p.forcedLimits = {};
    p.output = { appendLine() {} };
    p.orchestratorChoices = () => [{ value: 'unified:auto' }, { value: 'claude:opus' }, { value: 'gemini:gemini-3-pro' }];
    p.quota = (k) => ({ exhausted: !!(p.forcedLimits[k] && p.forcedLimits[k].until * 1000 > Date.now()) });
    const until = Date.now() / 1000 + 2 * 3600;
    p.forceExhausted('claude', 'deu erro de limite', until);
    p.forceExhausted('claude', 'deu erro de limite', until);
    assert.equal(shown.length, 1);
    assert.match(shown[0], /^Claude sem cota, volta .+\. Cota disponível em Gemini\.$/);
  } finally {
    vscodeMock.window.showInformationMessage = orig;
  }
});

test('uso das pontes conserva modelos e lê cada recibo somente uma vez', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'apo-bridge-models-'));
  try {
    const p = Object.create(ApotheosysProvider.prototype);
    p._bridgeUsageFile = path.join(dir, 'usage.jsonl');
    const records = [
      { engine: 'gpt', model: 'gpt-6.2-astra', input: 100, cacheRead: 200, output: 10, costUsd: null },
      { engine: 'gpt', model: 'gpt-6-luna', input: 20, output: 5, costUsd: null },
    ];
    fs.writeFileSync(p._bridgeUsageFile, JSON.stringify(records[0]) + '\n' + JSON.stringify(records[1]).slice(0, 10));
    const first = p.takeBridgeUsage();
    assert.equal(first.gpt.byModel['gpt-6.2-astra'].tokens, 310);
    assert.equal(first.gpt.costIncomplete, true);
    assert.equal(p.takeBridgeUsage(), null);
    fs.appendFileSync(p._bridgeUsageFile, JSON.stringify(records[1]).slice(10) + '\n');
    const next = p.takeBridgeUsage();
    assert.equal(next.gpt.byModel['gpt-6-luna'].tokens, 25);
    assert.equal(next.gpt.byModel['gpt-6.2-astra'], undefined);
    assert.equal(p.takeBridgeUsage(), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('contexto das consultas: grava a conversa de quem pediu, com o pedido atual, e apaga ao fechar', () => {
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'apo-bctx-'));
  try {
    const p = Object.create(ApotheosysProvider.prototype);
    p.storageDir = dir;
    p.output = { appendLine() {} };
    p.transcript = [{ role: 'user', text: 'do próprio chat' }];
    const other = { transcript: [{ role: 'user', text: 'oi' }, { role: 'assistant', text: 'olá' }], session: { id: 'sess-outro' } };
    p._activeRequester = other;
    p.writeBridgeContext('pedido novo');
    const data = JSON.parse(fs.readFileSync(p.bridgeContextFile(), 'utf8'));
    assert.equal(data.id, 'sess-outro');
    assert.deepEqual(data.entries.map((e) => e.text), ['oi', 'olá', 'pedido novo']);
    assert.equal(data.entries[2].current, true);
    assert.equal(data.budget.limit, 4000000);
    const file = p.bridgeContextFile();
    fs.writeFileSync(file + '.budget', '{}\n');
    p.writeBridgeContext('uma verificação automática', true);
    const continuation = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(continuation.budget.id, data.budget.id);
    p.writeBridgeContext('outro pedido do usuário');
    const next = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.notEqual(next.budget.id, data.budget.id);
    assert.equal(next.budget.offset, 3);
    p.removeBridgeContext();
    assert.equal(fs.existsSync(p.bridgeContextFile()), false);
    assert.equal(fs.existsSync(file + '.budget'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('aba filha recebe o estado da instalação e reconcilia a conclusão do subagente Gemini', () => {
  const parent = { providers: {}, loginPolls: {}, installing: { claude: true }, agentLog: new Map(), channelSeq: 1 };
  const context = { globalState: { get: (_, fallback) => fallback } };
  const child = new ApotheosysProvider(context, parent);
  const other = new ApotheosysProvider(context, parent);
  try {
    const posts = [];
    child.post = msg => posts.push(msg);
    child.accountQueue = () => [];
    child.usageAccountId = () => '';
    child.accountLabel = () => '';
    child.accountsSummary = () => [];
    child.postProviders();
    assert.equal(posts[0].list.find(item => item.id === 'claude').installing, true);
    const call = { toolCallId: 'call', kind: 'gemini', rawInput: { subagent_type: 'Pesquisador', description: 'Leia os testes' } };
    child.recordAgent({ ...call, status: 'in_progress' });
    child.recordAgent({ ...call, status: 'completed', asyncAgent: true });
    assert.equal(other.subMeta.has('Pesquisador'), false);
    const completed = { id: 'researcher', role: 'Pesquisador', status: 'done', steps: 96 };
    child.agySubs = [completed];
    child.recordSubagents(child.agySubs);
    assert.equal(parent.agentLog.has('call'), false);
    assert.equal(parent.agentLog.get('sub:researcher').task, 'Leia os testes');
    assert.equal(child.agentsRunning(), 0);
  } finally {
    for (const chat of [child, other]) for (const item of chat.disposables) item.dispose();
  }
});

test('painel de agentes: invoke_subagent do Gemini não fica "rodando" para sempre e passa tarefa e modelo ao subagente', () => {
  const p = Object.create(ApotheosysProvider.prototype);
  p.agentLog = new Map();
  p.subMeta = new Map();
  p.session = { title: 'Ícones' };
  const call = { toolCallId: 'tc1', kind: 'agent', asyncAgent: true, rawInput: { subagent_type: 'Icon Designer', description: 'Gere a folha de ícones', model: 'flash' } };
  p.recordAgent({ ...call, status: 'in_progress' });
  assert.equal(p.agentLog.get('tc1').status, 'running');
  assert.equal(p.agentLog.get('tc1').model, 'flash');
  // A confirmação de criação mantém o registro até chegar a telemetria do subagente.
  p.recordAgent({ ...call, status: 'completed' });
  assert.equal(p.agentLog.get('tc1').status, 'running');
  // antes do transcript dizer o modelo, mostra o que o orquestrador pediu
  p.recordSubagents([{ id: 'conv-1', role: 'Icon Designer', type: 'image-generator', status: 'running', steps: 1 }]);
  assert.equal(p.agentLog.has('tc1'), false);
  assert.equal(p.agentLog.get('sub:conv-1').model, 'pediu flash');
  p.recordSubagents([{ id: 'conv-1', role: 'Icon Designer', type: 'image-generator', status: 'done', steps: 6, model: 'Gemini 4 Hydrogen (High)' }]);
  const sub = p.agentLog.get('sub:conv-1');
  assert.equal(sub.task, 'Gere a folha de ícones');
  assert.equal(sub.model, 'Gemini 4 Hydrogen (High)');
  assert.deepEqual([...p.agentLog.values()].filter((x) => x.status === 'running'), []);
  // ask_gpt: o esforço pedido aparece como modelo
  p.recordAgent({ toolCallId: 'tc2', kind: 'gpt', status: 'in_progress', rawInput: { prompt: 'x', effort: 'high' } });
  assert.equal(p.agentLog.get('tc2').model, 'esforço high');
});
test('agente em segundo plano do Claude Code: "Async agent launched" fica rodando até o task_notification', () => {
  const { ClaudeEngine } = require('../engines/claude');
  const eng = Object.create(ClaudeEngine.prototype);
  const ups = [];
  Object.assign(eng, { subModels: new Map(), hidden: new Set(), emit: (u) => ups.push(u) });
  eng.onToolResults({ message: { content: [{ type: 'tool_result', tool_use_id: 'ag1', content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: abc\nThe agent is working in the background.' }] }] } });
  assert.equal(ups[0].status, 'in_progress');
  assert.equal(ups[0].background, true);
  eng.onTask({ subtype: 'task_notification', tool_use_id: 'ag1', status: 'completed', usage: { tool_uses: 9 } });
  assert.equal(ups[1].status, 'completed');

  // no painel: rodando enquanto trabalha, concluído só no fim, com o modelo exato
  const p = Object.create(ApotheosysProvider.prototype);
  p.agentLog = new Map();
  p.subMeta = new Map();
  p.session = { title: 'Jogo' };
  p.recordAgent({ toolCallId: 'ag1', kind: 'agent', status: 'in_progress', rawInput: { subagent_type: 'claude', description: 'Calibrar início', model: 'opus' } });
  p.recordAgent({ toolCallId: 'ag1', ...ups[0] });
  assert.equal(p.agentLog.get('ag1').status, 'running');
  p.recordAgent({ toolCallId: 'ag1', sessionUpdate: 'tool_call_update', agentStats: { model: 'claude-opus-5-5', activity: 'lendo GAME_DESIGN.md' } });
  assert.equal(p.agentLog.get('ag1').model, 'Claude Opus 5.5');
  assert.equal(p.agentLog.get('ag1').status, 'running');
  p.recordAgent({ toolCallId: 'ag1', ...ups[1] });
  assert.equal(p.agentLog.get('ag1').status, 'done');
  assert.equal(p.agentLog.get('ag1').steps, 9);
});

test('limite numa conta: passa para a próxima da fila desta janela, sem trocar de IA', async () => {
  const { AccountStore, MACHINE } = require('../accounts');
  const home = tmp('apo-acct-rot-');
  try {
    const store = new AccountStore(home);
    const y = store.add('claude', 'Y');
    const x = store.add('claude', 'X');
    const ws = {};
    const p = Object.create(ApotheosysProvider.prototype);
    Object.assign(p, {
      parent: null,
      accountStoreOverride: store,
      context: { workspaceState: { get: (k, d) => (k in ws ? ws[k] : d), update: async (k, v) => (ws[k] = v) } },
      forcedLimits: {},
      subUsage: {},
      liveLimits: {},
      output: { appendLine() {} },
      notes: [],
      post(m) {
        this.notes.push(m);
      },
      scheduleSideViews() {},
      postProviders() {},
    });
    await p.saveAccountQueue('claude', [y.id, x.id, MACHINE]);
    assert.equal(p.activeAccountId('claude'), y.id);
    assert.deepEqual(p.accountEnv('claude'), { CLAUDE_CONFIG_DIR: y.dir });
    // Y bateu o limite: segue com X, sem trocar de IA
    assert.equal(p.rotateAccount('claude', Date.now() / 1000 + 600), true);
    assert.equal(p.activeAccountId('claude'), x.id);
    assert.match(p.notes[0].text, /a conta "Y" ficou sem cota.*Segui com a conta "X"/);
    // X também: vai para a da máquina, a última desta fila
    assert.equal(p.rotateAccount('claude', Date.now() / 1000 + 600), true);
    assert.equal(p.activeAccountId('claude'), MACHINE);
    assert.deepEqual(p.accountEnv('claude'), {});
    // nenhuma conta com cota: aí sim o Apotheosys troca de IA
    assert.equal(p.rotateAccount('claude', Date.now() / 1000 + 600), false);
    // outra janela tem a própria fila (outro workspaceState) e começa pela primeira com cota
    const ws2 = {};
    const p2 = Object.create(ApotheosysProvider.prototype);
    Object.assign(p2, { parent: null, accountStoreOverride: store, context: { workspaceState: { get: (k, d) => (k in ws2 ? ws2[k] : d), update: async (k, v) => (ws2[k] = v) } } });
    store.clearExhausted('claude', x.id);
    await p2.saveAccountQueue('claude', [x.id, MACHINE, y.id]);
    assert.equal(p2.activeAccountId('claude'), x.id);
    // GPT tem fila própria; Gemini não entra nisso
    assert.equal(p.activeAccountId('gpt'), MACHINE);
    assert.equal(p.rotateAccount('gemini', null), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('compactação: o começo da conversa e todos os pedidos entram no resumo, mesmo numa conversa longa', () => {
  const { compactPrompt } = _test;
  const t = [{ role: 'assistant', text: 'Resumo anterior: decidimos usar o bucket fotos-prod e Postgres.' }];
  for (let i = 0; i < 40; i++) {
    t.push({ role: 'user', text: `pedido ${i}` });
    t.push({ role: 'assistant', text: 'resposta longa '.repeat(200) + i });
  }
  const p = compactPrompt(t, 'a migração do banco');
  assert.match(p, /decidimos usar o bucket fotos-prod/);
  assert.match(p, /- pedido 0\n/);
  assert.match(p, /- pedido 39/);
  assert.match(p, /preservar com prioridade: a migração do banco/);
  assert.ok(p.length < 30000);
});

test('/context mostra o que ocupa o contexto: janela, prompt, histórico, regras, memórias, ferramentas e guarda', () => {
  const p = Object.create(ApotheosysProvider.prototype);
  Object.assign(p, {
    orchestrator: 'gemini:gemini-4-neon',
    lastUsageCtx: { used: 120000, size: 1000000 },
    lastSystemPromptLen: 16000,
    transcript: [{ role: 'user', text: 'a'.repeat(4000) }, { role: 'assistant', text: 'b'.repeat(4000) }],
    handoff: null,
    sentMemoryIds: new Set(['m1', 'm2']),
    rulesNote: () => 'r'.repeat(800),
    orchestratorName: () => 'Gemini 4 Neon',
  });
  const r = p.contextReport();
  assert.match(r, /Contexto agora: 12% \(120,0 mil de 1000,0 mil tokens no último pedido\)/);
  assert.match(r, /Prompt do orquestrador: ~4,0 mil tokens/);
  assert.match(r, /Histórico: 2 mensagens, ~2,0 mil tokens/);
  assert.match(r, /Regras ativas: ~200 tokens/);
  assert.match(r, /Memórias já enviadas nesta conversa: 2/);
  assert.match(r, /modo enxuto/);
  assert.match(r, /Guarda de leitura do Claude: desligado/);
});

test('cota: trava só até a janela que estourou; sublimite de modelo não trava; leitura nova com cota derruba a trava', () => {
  const { quotaStatus } = require('../limits');
  const now = Date.now() / 1000;
  // semana do Opus cheia, o resto livre: o Claude segue com os outros modelos
  const live = { five_hour: { utilization: 0.3, resetsAt: now + 3600 }, seven_day_opus: { utilization: 1, resetsAt: now + 3 * 86400 } };
  assert.equal(quotaStatus('claude', { subUsage: {}, live, forced: {}, threshold: 0.95 }).exhausted, false);

  const p = Object.create(ApotheosysProvider.prototype);
  const logs = [];
  Object.assign(p, {
    parent: null,
    forcedLimits: {},
    liveLimits: {},
    subUsage: {},
    output: { appendLine: (s) => logs.push(s) },
    limitsConfig: () => ({ threshold: 0.95, autoSwitch: true }),
    notifyLimit() {},
    refreshUsage() {},
    post() {},
    turnModel: '',
    scheduleSideViews() {},
    engine: null,
    silentDepth: 0,
    agentLog: new Map(),
    runningAgents: new Map(),
  });
  // aviso do Claude Code: só a janela de 5h estourou; a trava vai até ela, não até a semana
  p.onUpdate(null, {
    sessionUpdate: 'rate_limits',
    status: 'rejected',
    windows: { five_hour: { status: 'rejected', utilization: 1, resetsAt: now + 1800 }, seven_day: { status: 'allowed', utilization: 0.4, resetsAt: now + 3 * 86400 } },
  });
  assert.ok(p.forcedLimits.claude, logs.join('\n'));
  assert.ok(Math.abs(p.forcedLimits.claude.until - (now + 1800)) < 5, 'trava pela janela de 5h, não pela semana');
  // só um modelo estourou: não trava o Claude
  p.forcedLimits = {};
  p.onUpdate(null, { sessionUpdate: 'rate_limits', status: 'rejected', windows: { seven_day_opus: { status: 'rejected', utilization: 1, resetsAt: now + 86400 } } });
  assert.equal(p.forcedLimits.claude, undefined);
  // trava antiga + leitura de uso mais nova mostrando cota sobrando: a trava cai
  p.liveLimits = {};
  p.forcedLimits = { claude: { reason: 'deu erro de limite', until: now + 3 * 86400, at: Date.now() - 600000 } };
  p.subUsage = { claude: { ok: true, at: Date.now(), windows: [{ key: 'five_hour', label: 'Sessão', utilization: 0.2, resets: '' }] } };
  assert.equal(p.quota('claude').exhausted, false);
  assert.equal(p.forcedLimits.claude, undefined);
  assert.match(logs.join('\n'), /liberado: a leitura de uso mostra cota sobrando/);
});

test('leitura de uso acelera com o uso e desacelera até parar', () => {
  const p = Object.create(ApotheosysProvider.prototype);
  let busy = false;
  Object.assign(p, { parent: null, tabs: [], engineBusy: () => busy });
  const now = Date.now();
  p._usageLastAct = now;
  p._usageActs = [now];
  busy = true;
  p._usageBusySince = now;
  assert.equal(p.usagePace(), 20000);
  // trabalhando há mais de 2 min (ou muitos pedidos seguidos): a cada 10 s
  p._usageBusySince = now - 3 * 60000;
  assert.equal(p.usagePace(), 10000);
  busy = false;
  p._usageLastAct = now - 60000;
  assert.equal(p.usagePace(), 60000);
  p._usageLastAct = now - 10 * 60000;
  assert.equal(p.usagePace(), 5 * 60000);
  p._usageLastAct = now - 20 * 60000;
  assert.equal(p.usagePace(), 15 * 60000);
  // parado há mais de 30 min: não lê mais
  p._usageLastAct = now - 40 * 60000;
  assert.equal(p.usagePace(), null);
});

test('cotas separadas: Claude via Antigravity a 97% na semana ainda tem cota (padrão 99%) e não contamina o Gemini', () => {
  const { quotaStatus } = require('../limits');
  const now = Date.now() / 1000;
  const sub = {
    gemini: {
      at: Date.now(),
      groups: [
        { name: 'Modelos Gemini', windows: [{ key: 'five_hour', utilization: 0.29, resetsAt: now + 3600 }, { key: 'seven_day', utilization: 0.09, resetsAt: now + 6 * 86400 }] },
        { name: 'Claude e GPT (via Antigravity)', windows: [{ key: 'five_hour', utilization: 0, resetsAt: null }, { key: 'seven_day', utilization: 0.97, resetsAt: now + 8 * 3600 }] },
      ],
    },
  };
  assert.equal(quotaStatus('agy3p', { subUsage: sub, live: {}, forced: {}, threshold: 0.99 }).exhausted, false);
  assert.equal(quotaStatus('gemini', { subUsage: sub, live: {}, forced: {}, threshold: 0.99 }).exhausted, false);
  // Claude da assinatura travado não mexe nas cotas do Antigravity
  const forced = { claude: { until: now + 3600, reason: 'limite', at: Date.now() } };
  assert.equal(quotaStatus('claude', { subUsage: sub, live: {}, forced, threshold: 0.99 }).exhausted, true);
  assert.equal(quotaStatus('agy3p', { subUsage: sub, live: {}, forced, threshold: 0.99 }).exhausted, false);
  assert.equal(quotaStatus('gemini', { subUsage: sub, live: {}, forced, threshold: 0.99 }).exhausted, false);
});

test('sessão rotativa: contexto acima do teto renova a sessão e o próximo pedido leva o pacote do Livro', async () => {
  const { Ledger } = require('../lib/ledger');
  const dir = tmp('apo-rot-');
  try {
    const p = Object.create(ApotheosysProvider.prototype);
    const gs = new Map();
    let starts = 0;
    Object.assign(p, {
      storageDir: dir,
      session: { id: 'sess-rot' },
      parent: null,
      transcript: [1, 2, 3, 4, 5, 6].map((i) => ({ role: i % 2 ? 'user' : 'assistant', text: `msg ${i}` })),
      lastUsageCtx: { used: 150000, size: 200000 },
      engine: { kind: 'claude' },
      busy: false,
      turnRunning: false,
      swapDepth: 0,
      queue: [],
      permissions: new Map(),
      agySubs: [],
      compacting: null,
      output: { appendLine() {} },
      context: { globalState: { get: (k, d) => (gs.has(k) ? gs.get(k) : d), update: (k, v) => gs.set(k, v) } },
      post() {},
      saveSession() {},
      postContextStats() {},
      start: async () => {
        starts++;
      },
    });
    // sem Livro ainda: não renova (cai na compactação normal)
    assert.equal(p.rotationReady(), false);
    const led = new Ledger(path.join(dir, 'livro'), 'sess-rot');
    led.append({ user: 'configura o anúncio premiado', answer: 'Premiado configurado em ads.dart.', files: ['lib/ads.dart'] });
    led.append({ user: 'agora ajusta a loja', answer: 'Loja com preços em 0.99.', files: ['lib/shop.dart'] });
    led.mergeState({ decisoes_novas: [{ texto: 'Anúncio só premiado e opcional', arquivos: ['ads.dart'] }] }, 1);
    assert.equal(p.rotationReady(), true);
    assert.equal(p.postTurnCompactReason().reason, 'rotate');
    await p.tryPostTurnCompact();
    assert.equal(starts, 1);
    assert.equal(p.handoff.rotate, true);
    assert.equal(p.transcript.length, 4);
    const pack = p.handoffText('e o anúncio premiado?');
    assert.match(pack, /sessão foi renovada/);
    assert.match(pack, /Anúncio só premiado e opcional/);
    assert.match(pack, /Última troca completa \(#2\)[\s\S]*Loja com preços/);
    assert.match(pack, /conversa_buscar/);
    // primeiro pedido depois: mede quanto deixou de reler
    p.lastUsageCtx = { used: 9000, size: 200000 };
    p.noteRotationResult();
    assert.deepEqual({ count: gs.get('apotheosys.rotation').count, saved: gs.get('apotheosys.rotation').saved }, { count: 1, saved: 141000 });
    // contexto pequeno: não renova depois do pedido
    assert.equal(p.postTurnCompactReason(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sessão rotativa: /voltar-sessao retoma a sessão anterior, conta o que veio depois e desliga a renovação', async () => {
  const { Ledger } = require('../lib/ledger');
  const dir = tmp('apo-rot2-');
  try {
    const p = Object.create(ApotheosysProvider.prototype);
    const notes = [];
    const starts = [];
    Object.assign(p, {
      storageDir: dir,
      session: { id: 'sess-volta' },
      parent: null,
      transcript: [1, 2, 3, 4, 5, 6].map((i) => ({ role: i % 2 ? 'user' : 'assistant', text: `msg ${i}` })),
      lastUsageCtx: { used: 150000, size: 200000 },
      engine: { kind: 'claude', sessionId: 'sessao-antiga' },
      busy: false,
      turnRunning: false,
      swapDepth: 0,
      silentDepth: 0,
      queue: [],
      permissions: new Map(),
      agySubs: [],
      agentLog: new Map(),
      compacting: null,
      output: { appendLine() {} },
      context: { globalState: { get: (k, d) => d, update() {} } },
      post: (m) => m.type === 'note' && notes.push(m.text),
      saveSession() {},
      postContextStats() {},
      async start(resume) {
        starts.push(resume);
        this.engine = { kind: 'claude', sessionId: resume ? resume.sessionId : `nova-${starts.length}` };
      },
    });
    const led = new Ledger(path.join(dir, 'livro'), 'sess-volta');
    led.append({ user: 'pedido antes', answer: 'feito antes' });
    // agente em segundo plano rodando: não renova (mataria o agente)
    p.agentLog.set('bg', { background: true, status: 'running' });
    await p.tryPostTurnCompact();
    assert.equal(starts.length, 0);
    p.agentLog.clear();
    await p.tryPostTurnCompact();
    assert.deepEqual(starts, [null]);
    assert.match(notes.pop(), /\/voltar-sessao/);
    // um pedido na sessão nova
    led.append({ user: 'pedido depois da renovação', answer: 'resposta depois' });
    await p.undoRotation();
    assert.deepEqual(starts[1], { sessionId: 'sessao-antiga', resumed: true });
    assert.equal(p.transcript.length, 6);
    assert.match(p.handoff.summary, /pedido depois da renovação[\s\S]*resposta depois/);
    assert.doesNotMatch(p.handoff.summary, /pedido antes/);
    assert.match(notes.pop(), /Voltei para a sessão anterior/);
    assert.equal(p.rotationReady(), false); // desligada nesta conversa
    await p.undoRotation();
    assert.match(notes.pop(), /Não há renovação/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sessão rotativa: pedido novo enquanto espera o Estado vivo faz a renovação ceder a vez', async () => {
  const { Ledger } = require('../lib/ledger');
  const dir = tmp('apo-rot3-');
  try {
    const p = Object.create(ApotheosysProvider.prototype);
    let starts = 0;
    let release;
    Object.assign(p, {
      storageDir: dir,
      session: { id: 'sess-cede' },
      parent: null,
      transcript: [],
      lastUsageCtx: { used: 150000, size: 200000 },
      engine: { kind: 'claude', sessionId: 's1' },
      busy: false,
      turnRunning: false,
      queue: [],
      permissions: new Map(),
      agySubs: [],
      agentLog: new Map(),
      compacting: null,
      _ledgerDraining: true,
      _ledgerQueue: new Promise((r) => (release = r)),
      output: { appendLine() {} },
      post() {},
      saveSession() {},
      postContextStats() {},
      start: async () => {
        starts++;
      },
    });
    new Ledger(path.join(dir, 'livro'), 'sess-cede').append({ user: 'a', answer: 'b' });
    const run = p.rotateSession({ reason: 'rotate' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(p.compactBackground, true);
    assert.equal(p.compactPhase, 'summary');
    p.compactAbandoned = true; // o que prompt() faz quando o usuário manda algo nessa fase
    release();
    await run;
    assert.equal(starts, 0);
    assert.equal(p.handoff, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('continuação automática: vira resposta no chat (trabalhando, fim, histórico, Livro) e libera a fila no fim', () => {
  const { Ledger } = require('../lib/ledger');
  const dir = tmp('apo-auto-');
  try {
    const p = Object.create(ApotheosysProvider.prototype);
    const posts = [];
    let drained = 0;
    Object.assign(p, {
      storageDir: dir,
      session: { id: 'sess-auto' },
      parent: null,
      transcript: [],
      turnText: '',
      turnRunning: false,
      busy: false,
      engine: { kind: 'claude' },
      output: { appendLine() {} },
      post: (m) => posts.push(m),
      saveSession() {},
      scheduleIdleCompact() {},
      clearIdleCompact() {},
      clearPostTurnCompact() {},
      takeBridgeUsage: () => null,
      orchestratorName: () => 'Claude',
      drainNext() {
        drained++;
      },
    });
    p.onAutonomousTurn({ sessionUpdate: 'autonomous_turn', phase: 'start' });
    assert.equal(p.busy, true);
    assert.deepEqual(posts.pop(), { type: 'busy', busy: true });
    p.turnText += 'Os agentes terminaram e o front passou na verificação.';
    p.onAutonomousTurn({ sessionUpdate: 'autonomous_turn', phase: 'end', usage: { output: 12, durationMs: 4000 } });
    const end = posts.find((m) => m.type === 'turnEnd');
    assert.equal(end.stopReason, 'end_turn');
    assert.equal(end.usage.output, 12);
    assert.equal(p.busy, false);
    assert.equal(drained, 1);
    assert.equal(p.transcript[1].text, 'Os agentes terminaram e o front passou na verificação.');
    assert.match(new Ledger(path.join(dir, 'livro'), 'sess-auto').entries()[0].answer, /passou na verificação/);
    // durante um pedido do usuário, o aviso de começo não abre outra resposta
    posts.length = 0;
    p.turnRunning = true;
    p.onAutonomousTurn({ sessionUpdate: 'autonomous_turn', phase: 'start' });
    assert.equal(posts.length, 0);
    assert.equal(p.autoTurn, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atropelo: resposta que uma IA começa sozinha durante um pedido do usuário não se mistura e aparece depois, separada', () => {
  const dir = tmp('apo-atropelo-');
  try {
    const p = Object.create(ApotheosysProvider.prototype);
    const posts = [];
    const engine = { kind: 'unified' };
    Object.assign(p, {
      storageDir: dir,
      session: { id: 'sess-atropelo', title: 'x' },
      parent: null,
      engine,
      silentDepth: 0,
      transcript: [],
      turnText: 'Resposta do Gemini ao pedido.',
      turnRunning: true,
      busy: true,
      queue: [],
      permissions: new Map(),
      agySubs: [],
      agentLog: new Map(),
      runningAgents: new Map(),
      subMeta: new Map(),
      output: { appendLine() {} },
      post: (m) => posts.push(m),
      saveSession() {},
      scheduleIdleCompact() {},
      clearIdleCompact() {},
      clearPostTurnCompact() {},
      clearSaveTimer() {},
      takeBridgeUsage: () => null,
      orchestratorName: () => 'Apotheosys',
      scheduleSideViews() {},
      noteUsageActivity() {},
      drainNext() {},
    });
    const idle = (u) => p.onUpdate(engine, { ...u, idle: true });
    idle({ sessionUpdate: 'autonomous_turn', phase: 'start' });
    idle({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Claude: agentes terminaram.' } });
    idle({ sessionUpdate: 'autonomous_turn', phase: 'end', usage: { output: 3 } });
    // nada disso entrou no pedido em andamento
    assert.equal(p.turnText, 'Resposta do Gemini ao pedido.');
    assert.equal(posts.length, 0);
    // o pedido do usuário termina: aí a resposta automática aparece, separada
    p.turnRunning = false;
    p.busy = false;
    p.flushDeferredAuto();
    const kinds = posts.map((m) => m.type + (m.update ? ':' + m.update.sessionUpdate : ''));
    assert.deepEqual(kinds.filter((k) => k !== 'contextStats'), ['busy', 'update:agent_message_chunk', 'turnEnd', 'busy']);
    assert.equal(p.transcript[1].text, 'Claude: agentes terminaram.');
    assert.equal(p.autoDeferred, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('atropelo: "enviar" com a IA ainda respondendo vai para a fila, não entra no meio da resposta', async () => {
  const p = Object.create(ApotheosysProvider.prototype);
  const posts = [];
  const toSender = [];
  let prompted = 0;
  Object.assign(p, {
    busy: true,
    queue: [],
    post: (m) => posts.push(m),
    postQueue() {},
    singlePerProjectEnabled: () => false,
    prompt: async () => prompted++,
  });
  await p.onMessage({ type: 'send', text: 'manda por cima' }, { postMessage: (m) => toSender.push(m) });
  assert.equal(prompted, 0);
  assert.equal(p.queue.length, 1);
  assert.equal(p.queue[0].text, 'manda por cima');
  assert.deepEqual(toSender, [{ type: 'retractUser', text: 'manda por cima' }]);
  assert.ok(posts.some((m) => m.type === 'busy' && m.busy === true));
});

function providerWithRunningAgents() {
  const p = Object.create(ApotheosysProvider.prototype);
  const posts = [];
  const prompts = [];
  const engine = { prompt: async (blocks) => {
    prompts.push(blocks[0].text);
    return { stopReason: 'end_turn', usage: { input: 5 } };
  } };
  Object.assign(p, {
    busy: true, turnRunning: true, engine,
    turnAgentIds: new Set(['bg1']),
    agySubs: [{ id: 's1', role: 'Canais', status: 'running' }],
    agentLog: new Map([['bg1', { id: 'bg1', role: 'Relatórios', background: true, status: 'running' }]]),
    runningAgents: new Map(),
    output: { appendLine() {} },
    post: (m) => posts.push(m),
    hub: { schedule() {} },
    subLimits: () => ({}),
    subWarned: new Set(),
    saveSession() {},
    stop() {
      this.interruptAgentOperation(this.engine, 'processo encerrado');
      this.engine = null;
      this.clearAgentHold();
    },
  });
  return { p, engine, posts, prompts };
}

test('síntese aguarda todos os agentes, agrega uso e conserva um único turno ativo', async () => {
  const { p, engine, posts, prompts } = providerWithRunningAgents();
  const finishing = p.finishDelegatedTurn(engine, { stopReason: 'end_turn', usage: { input: 10 } });
  await Promise.resolve();
  assert.equal(posts.at(-1).update.pending, 2);
  assert.equal(p.busy, true);
  assert.equal(p.turnRunning, true);

  p.onSubagents([{ id: 's1', role: 'Canais', status: 'done' }]);
  await Promise.resolve();
  assert.equal(posts.at(-1).update.pending, 1);
  assert.equal(prompts.length, 0);

  p.recordAgent({ toolCallId: 'bg1', kind: 'agent', status: 'failed' });
  const result = await finishing;
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /chegaram a um estado final/);
  assert.equal(result.usage.input, 15);
  assert.ok(posts.some((m) => m.update.synthesizing));
  assert.equal(p.agentHold, null);
});

test('Parar durante a espera encerra o transporte e não chama a síntese', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  const finishing = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  await Promise.resolve();
  p.cancelLocalEngine();
  assert.equal((await finishing).stopReason, 'cancelled');
  assert.equal(p.engine, null);
  assert.equal(p.agentHold, null);
  assert.equal(prompts.length, 0);
});

test('cancelamentos de agentes já enfileirados são enviados durante a espera do próprio turno', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  p.agentLog.clear();
  p.agySubs.push({ id: 's2', role: 'Catálogo', status: 'running' });
  p.pendingKills = new Set(['s1', 's2']);
  let sent;
  engine.killSubagent = async (subs) => {
    sent = subs.map((sub) => sub.id);
    p.onSubagents(subs.map((sub) => ({ ...sub, status: 'killed' })));
    assert.deepEqual(prompts, []);
    return { usage: { output: 2 } };
  };
  const finishing = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  assert.deepEqual(sent, ['s1', 's2']);
  const result = await finishing;
  assert.equal(prompts.length, 1);
  assert.equal(result.usage.output, 2);
});

test('perda do sinal de uma ponte termina o turno com erro, sem inventar conclusão', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.get('bg1').bridgeHeartbeat = Date.now() - 110000;
  const finishing = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  p.auditAgentProgress();
  assert.equal((await finishing).stopReason, 'error');
  assert.equal(p.agentLog.get('bg1').status, 'unconfirmed');
  assert.deepEqual(prompts, []);
});

test('chamada GPT ainda em preparação quando o líder termina não segura a resposta', async () => {
  const { p, engine, posts, prompts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  for (const id of ['auditar', 'implementar', 'revisar']) p.recordAgent({ toolCallId: id, kind: 'gpt', status: 'completed' });
  p.recordAgent({ toolCallId: 'rascunho', kind: 'gpt', name: 'mcp__gpt__ask_gpt', status: 'pending' });
  assert.equal(p.agentsRunning(), 0);
  assert.equal((await p.finishDelegatedTurn(engine, { stopReason: 'end_turn' })).stopReason, 'end_turn');
  assert.equal(p.agentLog.get('rascunho').status, 'stopped');
  assert.ok(!p.agentHold);
  assert.deepEqual(prompts, []);
  assert.ok(posts.some(m => m.update?.toolCallId === 'rascunho' && m.update.status === 'stopped'));
});

test('agentes iniciados expiram por silêncio ou prazo, enquanto um sinal recente conserva a espera', async () => {
  const { p, engine } = providerWithRunningAgents();
  p.agySubs = [];
  const now = Date.now();
  const silent = p.agentLog.get('bg1');
  silent.startedAt = now - 10 * 60 * 1000;
  const alive = { id: 'bg2', role: 'Verificação', status: 'running', background: true, startedAt: now - 11 * 60 * 1000,
    bridgeHeartbeat: now - 1000, bridgeDeadlineAt: now + 1000 };
  p.agentLog.set(alive.id, alive);
  const finishing = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  p.auditAgentProgress(now);
  assert.equal(silent.status, 'unconfirmed');
  assert.equal(alive.status, 'running');
  assert.ok(p.agentHold);
  alive.bridgeHeartbeat = now + 31000;
  p.auditAgentProgress(now + 32000);
  assert.equal((await finishing).stopReason, 'error');
  assert.equal(alive.status, 'unconfirmed');
  assert.equal(p.agentHold, null);
});

test('interrompe o turno quando a chamada fica na preparação e o prompt nunca resolve', async () => {
  const { p, engine, posts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  for (const id of ['auditoria', 'implementação', 'revisão']) p.recordAgent({ toolCallId: id, kind: 'gpt', status: 'completed' });
  p.recordAgent({ toolCallId: 'quarto', kind: 'gpt', status: 'pending' });
  const result = p.watchAgentOperation(engine, () => new Promise(() => {}));
  const caught = assert.rejects(result, /preparação/);
  const started = p.agentOperation.startedAt;
  p.auditAgentProgress(started + 89000);
  assert.equal(p.engine, engine);
  p.permissions = new Map([['confirmação', () => {}]]);
  p.auditAgentProgress(started + 92000);
  assert.equal(p.engine, engine);
  p.permissions.clear();
  p.auditAgentProgress(started + 92000);
  await caught;
  assert.equal(p.engine, null);
  assert.equal(p.agentLog.get('quarto').status, 'stopped');
  assert.equal([...p.agentLog.values()].filter(a => a.status === 'done').length, 3);
  assert.ok(posts.some(m => m.type === 'note' && /a espera foi encerrada/i.test(m.text)));
});

test('turno sem subagentes avisa após um minuto e encerra se a IA ficar sem sinal', async () => {
  const { p, engine, posts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  p.turnAgentIds.clear();
  const result = p.watchAgentOperation(engine, () => new Promise(() => {}));
  const stopped = assert.rejects(result, /10 minutos sem enviar sinal/);
  const started = p.agentOperation.startedAt;
  p.auditAgentProgress(started + 60000);
  p.auditAgentProgress(started + 70000);
  assert.equal(posts.filter(m => m.type === 'note' && /1 min sem uma resposta/.test(m.text)).length, 1);
  p.auditAgentProgress(started + 10 * 60000);
  await stopped;
  assert.equal(p.engine, null);
});

test('atividade interna com sinal recente não prolonga o turno indefinidamente sem resposta', async () => {
  const { p, engine, posts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  p.turnAgentIds.clear();
  const result = p.watchAgentOperation(engine, () => new Promise(() => {}));
  const stopped = assert.rejects(result, /30 minutos sem uma resposta/);
  const operation = p.agentOperation;
  const deadline = operation.startedAt + 30 * 60000;
  operation.lastActivityAt = deadline - 1000;
  p.auditAgentProgress(deadline - 1000);
  assert.equal(p.engine, engine);
  p.auditAgentProgress(deadline);
  await stopped;
  assert.equal(p.engine, null);
  assert.ok(posts.some(m => m.type === 'note' && /arquivos já salvos/.test(m.text)));
});

test('cota recente da IA em uso encerra o turno no limite configurado e preserva os arquivos', async () => {
  const { p, engine, posts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  p.turnAgentIds.clear();
  engine.kind = 'claude';
  p.limitsConfig = () => ({ threshold: 0.95 });
  const result = p.watchAgentOperation(engine, () => new Promise(() => {}));
  const stopped = assert.rejects(result, /95% da janela de 5h/);
  const operation = p.agentOperation;
  const now = operation.startedAt + 30000;
  p.subUsage = { claude: { ok: true, at: operation.startedAt - 1, windows: [{ key: 'five_hour', utilization: 0.99 }] } };
  p.auditAgentProgress(now);
  assert.equal(p.engine, engine);
  assert.equal(p.auditTurnQuota(operation, now, { seven_day_opus: { utilization: 1 } }), false);
  p.subUsage.claude = { ok: true, at: now, windows: [{ key: 'five_hour', utilization: 0.95 }] };
  p.auditAgentProgress(now);
  await stopped;
  assert.equal(p.engine, null);
  assert.ok(posts.some(m => m.type === 'note' && /95%.*arquivos já salvos/.test(m.text)));
});

test('a espera tem prazo mesmo com sinais novos ou quando a ordem de parar fica pendente', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  p.agySubs = [];
  const finishing = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  const hold = p.agentHold;
  hold.stopping = true;
  const agent = p.agentLog.get('bg1');
  const deadline = hold.since + 30 * 60000;
  agent.startedAt = hold.since;
  agent.bridgeDeadlineAt = deadline + 60000;
  agent.bridgeHeartbeat = deadline - 1000;
  p.auditAgentProgress(deadline - 1000);
  assert.equal(p.agentHold, hold);
  p.auditAgentProgress(deadline);
  assert.equal((await finishing).stopReason, 'error');
  assert.equal(p.agentHold, null);
  assert.equal(p.engine, null);
  assert.deepEqual(prompts, []);
});

test('síntese sem resposta expira e preserva o uso e os resultados que já chegaram', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { p, engine, posts } = providerWithRunningAgents();
  p.agySubs = [];
  engine.prompt = () => new Promise(() => {});
  const finished = p.finishDelegatedTurn(engine, { stopReason: 'end_turn', usage: { input: 10 } });
  p.recordAgent({ toolCallId: 'bg1', kind: 'gpt', status: 'completed' });
  for (let i = 0; i < 3; i++) await Promise.resolve();
  assert.equal(p.agentOperation.phase, 'synthesis');
  t.mock.timers.tick(5 * 60000);
  assert.deepEqual(await finished, { stopReason: 'error', usage: { input: 10 } });
  assert.equal(p.agentLog.get('bg1').status, 'done');
  assert.equal(p.engine, null);
  assert.ok(posts.some(m => m.type === 'note' && /síntese dos agentes passou de 5 minutos/.test(m.text)));
});

test('Parar fecha um transporte sem resposta mesmo quando ele aceita a chamada de cancelamento', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { p, engine } = providerWithRunningAgents();
  engine.cancel = () => {};
  p.failPermissions = () => {};
  const result = p.watchAgentOperation(engine, () => new Promise(() => {}));
  const cancelled = assert.rejects(result, /processo encerrado/);
  p.cancelLocalEngine();
  assert.equal(p.engine, engine);
  t.mock.timers.tick(15000);
  await cancelled;
  assert.equal(p.engine, null);
  assert.equal(p.cancelPending, true);
});

test('encerrar um agente fora do turno libera o chat se o transporte não responde', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { p, engine, posts } = providerWithRunningAgents();
  const drained = [];
  Object.assign(p, { busy: false, turnRunning: false, drainNext: result => drained.push(result) });
  engine.killSubagent = () => new Promise(() => {});
  const result = p.killSubagent('s1', true);
  assert.equal(p.busy, true);
  t.mock.timers.tick(15000);
  await result;
  assert.equal(p.busy, false);
  assert.equal(p.engine, null);
  assert.equal(drained[0].hadError, true);
  assert.ok(posts.some(m => m.type === 'turnEnd' && m.stopReason === 'error' && m.agentsSettled));
});

test('a continuação autônoma silenciosa encerra o turno e libera o compositor', async () => {
  const { p, posts } = providerWithRunningAgents();
  Object.assign(p, {
    turnRunning: false, engine: {}, agySubs: [], agentLog: new Map(), transcript: [],
    clearIdleCompact() {}, clearPostTurnCompact() {}, takeBridgeUsage() {}, scheduleIdleCompact() {}, drainNext() {}, recordLedger() {}, orchestratorName: () => 'Sonnet',
  });
  await p.onAutonomousTurn({ phase: 'start' });
  p.turnText = 'Resposta parcial que precisa ser preservada.';
  p.recordAgent({ toolCallId: 'quarto', kind: 'gpt', status: 'pending' });
  p.auditAutonomousTurn(p.autoTurn.start + 10 * 60000);
  assert.equal(p.autoTurn, null);
  assert.equal(p.agentLog.get('quarto').status, 'stopped');
  assert.equal(p.transcript.at(-1).text, p.turnText);
  assert.equal(p.busy, false);
  assert.ok(posts.some(m => m.type === 'turnEnd' && m.stopReason === 'error' && m.agentsSettled));
});

test('resultado em segundo plano que o líder não buscou chega à síntese', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  p.onUpdate = (source, update) => p.recordAgent(update);
  const now = Date.now();
  const event = { id: 'claude-job', kind: 'claude', title: 'Revisar caso de teste', at: now, startedAt: now - 1000 };
  p.onDelegatedAgent({ ...event, status: 'in_progress' });
  const finishing = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  assert.equal(p.agentsRunning(), 1);
  assert.deepEqual(prompts, []);
  p.onDelegatedAgent({ ...event, status: 'completed', result: `O caso de teste passou.\n${'x'.repeat(30000)}\nFim do relatório.` });
  assert.equal((await finishing).stopReason, 'end_turn');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /O caso de teste passou\./);
  assert.match(prompts[0], /Fim do relatório\./);
  assert.ok(prompts[0].length < 12500);
});

test('síntese interrompida preserva o relatório e contabiliza as chamadas já feitas uma vez', async () => {
  const { p, engine } = providerWithRunningAgents();
  const report = { id: 'ponte', role: 'Claude', task: 'Testar', status: 'done', bridgeJob: 'ponte', bridgeResult: 'Testes passaram.' };
  p.agySubs = [];
  p.agentLog = new Map([[report.id, report]]);
  p.turnAgentIds = new Set([report.id]);
  p.agentAutonomousUsage = { input: 4 };
  engine.prompt = async () => ({ stopReason: 'cancelled', usage: { input: 2 } });
  const interrupted = await p.finishDelegatedTurn(engine, { stopReason: 'end_turn', usage: { input: 10 } });
  assert.equal(interrupted.stopReason, 'cancelled');
  assert.equal(interrupted.usage.input, 16);
  assert.equal(report.bridgeSummarized, undefined);

  engine.prompt = async (blocks) => {
    assert.match(blocks[0].text, /Testes passaram/);
    return { stopReason: 'end_turn', usage: { input: 5 } };
  };
  const resumed = await p.finishDelegatedTurn(engine, { ...interrupted, stopReason: 'end_turn' });
  assert.equal(resumed.usage.input, 21);
  assert.equal(report.bridgeSummarized, true);
});

test('frente Gemini falha antes de iniciar e o orquestrador retoma o worktree uma só vez', async () => {
  const { p, engine, prompts, posts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  p.onUpdate = (source, update) => p.recordAgent(update);
  const now = Date.now();
  const edit = { id: 'fase4', kind: 'gemini', title: 'Central de permissões', taskKey: 'phase4-worktree', at: now, startedAt: now,
    managed: true, workerStarted: false, recovery: { goal: 'Implemente a API da central, /me/access e testes', cwd: '~/Documentos/worktree',
      mode: 'edit', files: ['api/src', 'api/test'], failureCode: 'APO_WORKTREE_MISSING' } };
  p.onDelegatedAgent({ ...edit, status: 'failed', result: 'A pasta não existe.' });
  p.onDelegatedAgent({ ...edit, status: 'delivered' });
  const outcome = await p.finishDelegatedTurn(engine, { stopReason: 'end_turn', usage: { input: 2 } });
  assert.equal(outcome.stopReason, 'end_turn');
  assert.equal(outcome.usage.input, 7);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Retome somente as frentes pendentes/);
  assert.match(prompts[0], /worktree registrado do mesmo repositório/);
  assert.match(prompts[0], /~\/Documentos\/worktree/);
  assert.match(prompts[0], /\/me\/access e testes/);
  assert.match(prompts[0], /api\/src/);
  assert.ok(posts.some(m => m.type === 'note' && /Retomando 1 frente pendente/.test(m.text)));
  await p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  assert.equal(prompts.length, 1);
});

test('recuperação não repete frente já substituída e respeita bloqueio, cota e cancelamento', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  p.onUpdate = (source, update) => p.recordAgent(update);
  p.onSubagentLimit = () => {};
  p.limitsConfig = () => ({ autoSwitch: false });
  const now = Date.now();
  const base = { kind: 'gemini', title: 'Editar Fase 4', at: now, startedAt: now, managed: true, workerStarted: false,
    recovery: { goal: 'Implementar /me/access', mode: 'edit', cwd: '~/Documentos/worktree' } };
  const delivered = ({ ...event }) => {
    p.onDelegatedAgent(event);
    p.onDelegatedAgent({ ...event, status: 'delivered' });
  };
  delivered({ ...base, id: 'locked', status: 'failed', recovery: { ...base.recovery, failureCode: 'APO_WORKTREE_DENIED' } });
  delivered({ ...base, id: 'budget', status: 'failed', recovery: { ...base.recovery, failureCode: 'APO_AGENT_BUDGET' } });
  delivered({ ...base, id: 'turn-budget', status: 'failed', recovery: { ...base.recovery, failureCode: 'APO_TURN_BUDGET' } });
  delivered({ ...base, id: 'limited', status: 'failed', quota: { key: 'gemini' } });
  delivered({ ...base, id: 'original', taskKey: 'same-task', status: 'failed' });
  delivered({ ...base, id: 'done', kind: 'claude', taskKey: 'same-task', status: 'completed' });
  delivered({ ...base, id: 'failed-before-stop', taskKey: 'stopped-task', status: 'failed' });
  delivered({ ...base, id: 'cancelled', taskKey: 'stopped-task', status: 'cancelled' });
  assert.equal((await p.finishDelegatedTurn(engine, { stopReason: 'end_turn' })).stopReason, 'end_turn');
  assert.deepEqual(prompts, []);
  delivered({ ...base, id: 'later', status: 'failed' });
  p.cancelPending = true;
  assert.equal((await p.finishDelegatedTurn(engine, { stopReason: 'end_turn' })).stopReason, 'cancelled');
  assert.deepEqual(prompts, []);
});

test('árvore liga as frentes ao pai e injeta apenas o relatório consolidado na síntese', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  const updates = [];
  p.onUpdate = (source, update) => {
    updates.push(update);
    p.recordAgent(update);
  };
  p.recordAgent({ toolCallId: 'mcp-real', kind: 'claude', status: 'in_progress', nativePromptKey: 'pedido' });
  const now = Date.now();
  const root = { id: 'raiz', kind: 'claude', promptKey: 'pedido', title: 'Validar assets', at: now, startedAt: now, tree: true };
  const child = { id: 'raiz/1', kind: 'claude', parentJob: 'raiz', title: 'Sons', scope: 'assets/sounds', at: now, startedAt: now };
  p.onDelegatedAgent({ ...root, status: 'in_progress', activity: 'dividindo' });
  p.onDelegatedAgent({ ...child, status: 'in_progress' });
  p.onDelegatedAgent({ ...child, status: 'completed', result: 'Relato interno da frente' });
  assert.equal(updates.find(u => u.toolCallId === 'mcp-real').delegationTree, true);
  const branch = updates.find(u => u.toolCallId === 'bridge:raiz/1');
  assert.equal(branch.nativeParentId, 'mcp-real');
  assert.equal(branch.delegationScope, 'assets/sounds');
  assert.equal(p.agentLog.get('bridge:raiz/1').bridgeDelivered, true);
  const finishing = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  p.onDelegatedAgent({ ...root, status: 'completed', result: 'Relatório único da árvore' });
  await finishing;
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Relatório único da árvore/);
  assert.doesNotMatch(prompts[0], /Relato interno da frente/);
});

test('cota: alerta tardio sem pedido ativo libera a espera sem criar outro turno', () => {
  const p = Object.create(ApotheosysProvider.prototype);
  const posts = [];
  const prompts = [];
  const forced = [];
  let drained = 0;
  let cancelled = 0;
  Object.assign(p, {
    busy: true,
    turnRunning: false,
    autoTurn: null,
    agySubs: [],
    agentLog: new Map(),
    runningAgents: new Map(),
    output: { appendLine() {} },
    post: (m) => posts.push(m),
    hub: { schedule() {} },
    subLimits: () => ({ maxMinutes: 10, maxSteps: 80 }),
    subWarned: new Set(),
    engine: { cancel: () => cancelled++ },
    forceExhausted: (k, r, u) => forced.push({ k, u }),
    saveSession() {},
    prompt: async (text) => prompts.push(text),
    drainNext: () => drained++,
  });
  const running = (id) => ({ id, role: id, status: 'running', steps: 90, startedAt: Date.now() - 11 * 60000 });
  p.agySubs = [running('Admin'), running('Tags'), running('Loja')];
  void p.holdForAgents();
  const resetAt = Math.floor(Date.now() / 1000) + 4 * 3600;
  p.onSubagents([
    { id: 'Admin', role: 'Admin', status: 'failed', limit: true, resetAt, model: 'Gemini 4 Carbon (High)' },
    running('Tags'),
    running('Loja'),
  ]);
  assert.deepEqual(forced, [{ k: 'gemini', u: resetAt }]);
  assert.equal(p.agentHold, null, 'a espera tem que cair');
  assert.equal(p.busy, false, 'o chat tem que ser liberado');
  assert.equal(drained, 1, 'a fila segue (para a outra IA)');
  assert.equal(prompts.length, 0, 'sem cota não adianta chamar o orquestrador para juntar');
  assert.equal(p.agentsRunning(), 0, 'os irmãos na mesma conta não seguram mais o chat');
  const note = posts.find((m) => m.type === 'note' && /cota de Gemini .* acabou/.test(m.text));
  assert.ok(note);
  assert.match(note.text, /O progresso nos arquivos foi preservado/);
  // os irmãos que passam do tempo não abrem aviso de "Encerrar / Deixar rodar"
  p.onSubagents([{ id: 'Admin', role: 'Admin', status: 'failed', limit: true, resetAt }, running('Tags'), running('Loja')]);
  assert.equal(p.subWarned.size, 0);
  assert.equal(forced.length, 1, 'o mesmo aviso não marca a cota de novo');
  assert.equal(cancelled, 0, 'sem turno rodando não há o que cancelar');
});

function providerWithQuotaRecovery() {
  const { p, engine, posts, prompts } = providerWithRunningAgents();
  const exhausted = new Set();
  const calls = [];
  const reserve = { kind: 'unified', prompt: async (blocks, options) => {
    calls.push({ blocks, options });
    return { stopReason: 'end_turn', engine: 'claude' };
  } };
  const blocks = [{ type: 'text', text: '@gemini Corrija a abertura da fase' }, { type: 'resource_link', uri: 'file:///p/board.dart' }];
  Object.assign(p, {
    orchestrator: 'unified:auto', activeRequest: { text: blocks[0].text }, cancelPending: false,
    turnFiles: new Set(['board.dart']), turnText: 'A fase já abre no modo clássico.', transcript: [],
    limitsConfig: () => ({ autoSwitch: true }),
    forceExhausted: key => exhausted.add(key),
    quota: key => ({ exhausted: exhausted.has(key) }),
    engineUsesModelPolicy: () => true,
    swapDepth: 0,
    start: async () => { p.stop(); p.agySubs = []; p.agentLog.clear(); p.engine = reserve; },
  });
  Object.assign(engine, { kind: 'unified', plan: () => ({ order: [{ engine: 'agy' }, { engine: 'claude' }] }) });
  const failed = { id: 's1', role: 'Canais', status: 'failed', limit: true, model: 'Gemini Flash' };
  return { p, engine, reserve, posts, prompts, blocks, failed, calls, exhausted };
}

test('cota: retoma a espera no mesmo pedido, com arquivos e anexo, usando uma só reserva', async () => {
  const { p, engine, reserve, posts, prompts, blocks, failed, calls, exhausted } = providerWithQuotaRecovery();
  const resume = reserve.prompt;
  reserve.prompt = async (...args) => ({ ...await resume(...args), usage: { input: 5 } });
  p.agentAutonomousUsage = { input: 3 };
  const running = p.finishTurnAfterSubagentQuota(engine, { stopReason: 'end_turn', engine: 'agy', usage: { input: 10 } }, blocks, blocks[0].text);
  assert.ok(p.agentHold);
  p.onSubagents([failed]);
  p.onSubagents([failed]);
  const result = await running;
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(result.usage.input, 18);
  assert.deepEqual(result.usage.byEngine, {
    agy: { tokens: 13, cacheRead: 0 },
    claude: { tokens: 5, cacheRead: 0 },
  });
  assert.deepEqual([...exhausted], ['gemini']);
  assert.deepEqual(prompts, []);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options, { onlyEngine: 'claude' });
  assert.deepEqual(calls[0].blocks.slice(1), blocks);
  assert.match(calls[0].blocks[0].text, /board\.dart/);
  assert.match(calls[0].blocks[0].text, /A fase já abre no modo clássico/);
  assert.equal(p.busy, true);
  assert.ok(posts.some(m => m.update?.sessionUpdate === 'agent_wait' && m.update.pending === 0));
  assert.ok(posts.some(m => m.type === 'note' && /Retomando automaticamente com Claude/.test(m.text)));
});

test('cota da ponte em segundo plano solta a espera e mantém o agente como falho', async () => {
  const { p, engine, posts, prompts, blocks, calls, exhausted } = providerWithQuotaRecovery();
  p.agySubs = [];
  p.agentLog.clear();
  p.onUpdate = (source, update) => p.recordAgent(update);
  const event = { id: 'gem-job', kind: 'gemini', status: 'in_progress', title: 'Verificação', at: Date.now(), startedAt: Date.now() - 1000 };
  p.onDelegatedAgent(event);
  const finish = p.finishTurnAfterSubagentQuota(engine, { stopReason: 'end_turn' }, blocks, blocks[0].text);
  assert.ok(p.agentHold);
  p.onDelegatedAgent({ ...event, status: 'failed', quota: { key: 'gemini', resetAt: Math.floor(Date.now() / 1000) + 600 }, result: 'Sem cota.' });
  p.onDelegatedAgent(event);
  assert.equal(p.agentLog.get('bridge:gem-job').status, 'failed');
  assert.equal(p.agentHold, null);
  assert.equal((await finish).stopReason, 'end_turn');
  assert.deepEqual([...exhausted], ['gemini']);
  assert.equal(prompts.length, 0);
  assert.equal(calls.length, 1);
  assert.ok(posts.some(m => m.update?.sessionUpdate === 'agent_wait' && m.update.pending === 0));
});

test('cota em uma edição rastreada preserva a edição paralela e chega à síntese', async () => {
  const { p, engine, prompts, blocks, calls, exhausted } = providerWithQuotaRecovery();
  p.agySubs = [];
  p.agentLog.clear();
  p.onUpdate = (source, update) => p.recordAgent(update);
  const now = Date.now();
  const common = { status: 'in_progress', startedAt: now, at: now, deadlineAt: now + 900000, managed: true, detached: true };
  const gem = { ...common, id: 'sprites', kind: 'gemini', title: 'Sprites' };
  const gpt = { ...common, id: 'refatoracao', kind: 'gpt', title: 'Refatoração' };
  p.onDelegatedAgent(gem);
  p.onDelegatedAgent(gpt);
  const finish = p.finishTurnAfterSubagentQuota(engine, { stopReason: 'end_turn' }, blocks, blocks[0].text);
  p.onDelegatedAgent({ ...gem, status: 'failed', quota: { key: 'gemini', resetAt: Math.floor(now / 1000) + 600 }, result: 'Sprites pendentes por falta de cota.' });
  assert.equal(p.agentLog.get('bridge:refatoracao').status, 'running');
  assert.equal(p.subagentQuotaInterrupt, undefined);
  p.onDelegatedAgent({ ...gpt, status: 'completed', result: 'Refatoração entregue em board.dart.' });
  assert.equal((await finish).stopReason, 'end_turn');
  assert.deepEqual([...exhausted], ['gemini']);
  assert.equal(calls.length, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Sprites pendentes[\s\S]*board\.dart/);
});

test('sinais sustentam edição depois de dez minutos e perder a ponte só deixa a frente pendente', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  p.onUpdate = (source, update) => p.recordAgent(update);
  const now = Date.now();
  const edit = { id: 'edicao', kind: 'gpt', title: 'Refatoração', status: 'in_progress', startedAt: now - 620000,
    at: now - 1000, deadlineAt: now + 200000, managed: true, detached: true };
  p.onDelegatedAgent(edit);
  p.auditAgentProgress(now);
  assert.equal(p.agentLog.get('bridge:edicao').status, 'running');
  const finish = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  p.auditAgentProgress(now + 101000);
  assert.equal((await finish).stopReason, 'end_turn');
  assert.equal(p.engine, engine);
  assert.equal(p.agentLog.get('bridge:edicao').status, 'failed');
  assert.match(prompts[0], /A ponte parou de enviar sinais/);
});

test('síntese recupera o resultado dos filhos se a ponte perder a árvore', async () => {
  const { p, engine, prompts } = providerWithRunningAgents();
  p.agySubs = [];
  p.agentLog.clear();
  p.onUpdate = (source, update) => p.recordAgent(update);
  const now = Date.now();
  const root = { id: 'recursos', kind: 'gemini', title: 'Recursos', status: 'in_progress', startedAt: now - 110000,
    at: now - 102000, deadlineAt: now + 60000, managed: true, detached: true, tree: true };
  p.onDelegatedAgent(root);
  p.onDelegatedAgent({ ...root, id: 'recursos/1', parentJob: 'recursos', title: 'Áudio', status: 'completed',
    at: now - 94000, result: 'Referências de áudio conferidas.' });
  const finish = p.finishDelegatedTurn(engine, { stopReason: 'end_turn' });
  p.auditAgentProgress(now);
  assert.equal((await finish).stopReason, 'end_turn');
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /A ponte parou de enviar sinais/);
  assert.match(prompts[0], /Referências de áudio conferidas/);
});

test('cota de agente encerra o processo líder mesmo quando ele não responde ao cancelamento', async () => {
  const { p, engine, failed } = providerWithQuotaRecovery();
  let disposed = false;
  p.stop = () => { disposed = true; p.engine = null; };
  engine.cancel = () => {};
  p.onSubagents([failed]);
  await Promise.resolve();
  assert.equal(disposed, true);
  assert.equal(p.engine, null);
  assert.equal(p.cancelPending, false);
  assert.deepEqual(p.subagentQuotaInterrupt.keys, ['gemini']);
});

test('cota: interrompe o provedor ativo e encerra após a reserva também ficar sem cota', async () => {
  const { p, engine, reserve, blocks, failed, calls } = providerWithQuotaRecovery();
  let cancelled = 0;
  engine.cancel = () => cancelled++;
  p.onSubagents([failed]);
  assert.equal(cancelled, 1);
  assert.equal(p.cancelPending, false);
  reserve.prompt = async () => {
    calls.push('reserva');
    p.onSubagents([{ ...failed, id: 's2', model: 'Claude' }]);
    throw new Error('processo encerrado');
  };
  const result = await p.finishTurnAfterSubagentQuota(engine, { stopReason: 'cancelled' }, blocks, blocks[0].text);
  assert.equal(result.stopReason, 'error');
  assert.deepEqual(calls, ['reserva']);
  assert.equal(p.engine, null);
});

test('cota: troca o Gemini fixado por um modelo permitido e envia o histórico da conversa', async () => {
  const { p, engine, reserve, blocks, failed, calls } = providerWithQuotaRecovery();
  engine.kind = 'agy';
  reserve.kind = 'gpt';
  p.orchestrator = 'gemini:gemini-4-neon';
  p.orchestratorChoices = () => [{ value: 'gpt:sol' }];
  p.orchestratorName = () => 'Codex';
  p.postSession = () => {};
  p.transcript = [{ role: 'user', text: 'O modo Relax precisa abrir na fase atual.' }];
  p.onSubagents([failed]);
  const result = await p.finishTurnAfterSubagentQuota(engine, { stopReason: 'cancelled' }, blocks, blocks[0].text);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(p.orchestrator, 'gpt:sol');
  assert.equal(p.fallback.from, 'Gemini');
  assert.match(calls[0].blocks[0].text, /O modo Relax precisa abrir na fase atual/);
});

test('cota: sem reserva permitida e com Parar solicitado não abre outro provedor', async () => {
  for (const stop of [false, true]) {
    const { p, engine, blocks, failed, calls } = providerWithQuotaRecovery();
    engine.plan = () => ({ order: stop ? [{ engine: 'claude' }] : [] });
    p.onSubagents([failed]);
    p.cancelPending = stop;
    const result = await p.finishTurnAfterSubagentQuota(engine, { stopReason: 'cancelled' }, blocks, blocks[0].text);
    assert.equal(result.stopReason, stop ? 'cancelled' : 'error');
    assert.equal(calls.length, 0);
    assert.equal(p.engine, null);
  }
});

test('porta de entrada: pergunta quando falta um requisito, e encaminha pedidos revisados', async () => {
  const posts = [];
  const ledger = [];
  const asks = [];
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
    transcript: [],
    cancelPending: false,
    output: { appendLine() {} },
    post: (m) => posts.push(m),
    gateConfig: () => ({ enabled: true, model: 'haiku', provider: 'claude', name: 'Haiku', effort: 'auto' }),
    gateOptions: () => [{ value: 'haiku', efforts: ['low', 'medium', 'high'] }],
    quickAiExes: async () => ({}),
    recordLedger: (...a) => ledger.push(a),
    gateAsk: async (prompt, exes) => (asks.push({ prompt, order: exes.order, model: exes.preferred.claude }), asks.length === 1 ? { rota: 'perguntar', resposta: 'Qual domínio deve usar o login?' } : asks.length === 2 ? { rota: 'subir' } : { rota: 'orquestrar' }),
  });
  assert.equal(await p.tryGate('implanta o login no domínio que combinamos', [], {}), true);
  assert.deepEqual(asks[0].order, ['claude']);
  assert.equal(asks[0].model, 'haiku');
  assert.ok(posts.some((m) => m.type === 'update' && m.update.content && m.update.content.text === 'Qual domínio deve usar o login?'));
  assert.equal(posts.find(m => m.update?.state === 'perguntar').update.answer, 'Qual domínio deve usar o login?');
  // o chat recebe cada passo, antes da resposta, para desenhar o caminho
  const steps = () => posts.filter((m) => m.update && m.update.sessionUpdate === 'gate_status').map((m) => m.update.state);
  assert.deepEqual(steps(), ['checking', 'perguntar']);
  const end = posts.find((m) => m.type === 'turnEnd');
  assert.equal(end.stopReason, 'end_turn');
  assert.match(end.model, /Porta de entrada/);
  assert.equal(p.transcript.length, 2);
  assert.equal(ledger.length, 1);
  assert.equal(p.transcript.at(-1).gateClarification, true);
  // "subir": o orquestrador responde, só recebe a dica de ser direto
  assert.equal(await p.tryGate('o que é uma promise?', [], {}), false);
  assert.match(p.gateHint, /sem plano e sem criar agentes/);
  // "orquestrar": nada muda
  p.gateHint = null;
  assert.equal(await p.tryGate('o que é um hook?', [], {}), false);
  assert.equal(p.gateHint, null);
  const before = asks.length;
  assert.equal(await p.tryGate('implementa o login com google nas telas de auth e atualiza os testes', [], {}), false);
  assert.equal(asks.length, before + 1);
  assert.match(asks.at(-1).prompt, /implementa o login com google/);
  // resposta direta sobre o projeto vira investigação do orquestrador
  p.transcript = [];
  p.gateAsk = async () => ({ rota: 'responder', resposta: 'chute sem olhar o projeto' });
  assert.equal(await p.tryGate('O índice da tabela `users` do nosso projeto cobre a busca por e-mail?', [], {}), false);
  assert.equal(p.gateHint, require('../gate').HINT_INVESTIGAR);
  // dúvida geral: a porta responde, registra como resposta dela e encerra sem o orquestrador
  p.gateHint = null;
  p.gateAsk = async () => ({ rota: 'responder', resposta: '2' });
  const endsBefore = posts.filter((m) => m.type === 'turnEnd').length;
  assert.equal(await p.tryGate('quanto é 1+1?', [], {}), true);
  assert.equal(posts.filter((m) => m.type === 'turnEnd').length, endsBefore + 1);
  assert.deepEqual(p.transcript.slice(-2), [{ role: 'user', text: 'quanto é 1+1?' }, { role: 'assistant', text: '2', gateAnswer: true }]);
  assert.deepEqual(p.gatePending.at(-1), { user: 'quanto é 1+1?', answer: '2' });
  assert.equal(posts.findLast((m) => m.update?.state === 'answered').update.answer, '2');
  assert.deepEqual(steps(), ['checking', 'perguntar', 'checking', 'subir', 'checking', 'orquestrar', 'checking', 'orquestrar', 'checking', 'orquestrar', 'checking', 'answered']);
  // pedido interno e comando pulam
  assert.equal(await p.tryGate('/compactar', [], {}), false);
  assert.equal(await p.tryGate('segue', [], { agentFollowUp: true }), false);
  assert.equal(steps().length, 12);
  p.gateAsk = async () => { throw new Error('x'); };
  // porta quebrada (sem Claude, cota...): segue para o orquestrador sem travar o pedido
  p.gateTier = null;
  assert.equal(await p.tryGate('o que é um closure?', [], {}), false);
  // desligada: nada acontece
  p.gateConfig = () => ({ enabled: false, model: '' });
  const postsBeforeDisabled = posts.length;
  let calledWhenDisabled = false;
  p.gateAsk = async () => { calledWhenDisabled = true; };
  assert.equal(await p.tryGate('o que é um closure?', [], {}), false);
  assert.equal(calledWhenDisabled, false);
  assert.equal(posts.length, postsBeforeDisabled);
});

test('porta de entrada esclarece antes de chamar a engine e passa o pedido reescrito depois de reabrir', async () => {
  const engine = makeEngine('claude', async () => ({ stopReason: 'end_turn' }));
  const p = makeProvider({ 'claude:sonnet': engine });
  const request = 'implementa login com Google para os usuários do painel, preserve os outros modos de autenticação e atualize os testes';
  const question = 'O login com Google deve criar contas novas ou usar só as existentes?';
  const rewrite = 'Implemente login com Google no painel só para contas existentes. Preserve os outros modos de autenticação e atualize os testes.';
  try {
    p.saveSession = () => p.store.save({ ...p.session, transcript: p.transcript });
    p.post = (msg) => {
      p.posts.push(msg);
      if (msg.update?.sessionUpdate === 'gate_status') p.store.record(p.session, msg);
    };
    p.gateConfig = () => ({ enabled: true, model: 'haiku', provider: 'claude', name: 'Haiku', effort: 'auto' });
    p.gateOptions = () => [{ value: 'haiku', efforts: ['low', 'medium'] }];
    p.quickAiExes = async () => ({});
    p.gateAsk = async () => {
      p.queue.push({ text: 'Confira as permissões do painel depois.' });
      return { rota: 'perguntar', resposta: question };
    };
    await p.prompt(request);
    assert.equal(engine.calls.length, 0);
    assert.equal(p.posts.findLast(m => m.type === 'turnEnd').gateClarification, true);
    assert.equal(p.busy, false);
    assert.equal(p.queue.length, 1);
    p.queue = [];
    const saved = p.store.load(p.session.id);
    p.transcript = saved.transcript;
    p.gateAsk = async (prompt) => {
      assert.ok(prompt.includes(request));
      assert.ok(prompt.includes(question));
      return { rota: 'melhorar', prompt: rewrite };
    };
    await p.prompt('Só as existentes.');
    assert.equal(engine.calls.length, 1);
    assert.ok(engine.calls[0].some(block => block.text === rewrite));
    assert.equal(p.transcript.at(-2).text, 'Só as existentes.');
    assert.equal(p.posts.find(m => m.update?.state === 'melhorar').update.rewrittenPrompt, rewrite);
    assert.equal(p.store.load(p.session.id).events.find(e => e.update?.state === 'melhorar').update.rewrittenPrompt, rewrite);
    p.gateAsk = async () => ({ rota: 'orquestrar' });
    await p.prompt('revise o módulo de login, sem mudar arquivos');
    assert.ok(engine.calls[1].some(block => block.text === 'revise o módulo de login, sem mudar arquivos'));
  } finally { p.cleanup(); }
});

test('uma triagem que insiste em perguntar entrega ao orquestrador um pedido com referências', async () => {
  const engine = makeEngine('claude', async () => ({ stopReason: 'end_turn' }));
  const p = makeProvider({ 'claude:sonnet': engine });
  try {
    p.transcript = [
      { role: 'user', text: 'Valide ícones e telas do Jogo 2.' },
      { role: 'assistant', text: 'As pendências de ícones e telas foram listadas.' },
      { role: 'user', text: 'Faz tudo e usa o sistema de emulação Android que construí.' },
      { role: 'assistant', text: 'Onde fica o emulador? Você autoriza commitar?', gateClarification: true },
      { role: 'user', text: 'Pesquisa aí, eu usei ele para testar o Ponto de Volta.' },
      { role: 'assistant', text: 'Qual é o caminho da pasta?', gateClarification: true },
    ];
    p.gateConfig = () => ({ enabled: true, model: 'haiku', provider: 'claude', name: 'Haiku', effort: 'auto' });
    p.gateOptions = () => [{ value: 'haiku', efforts: ['low'] }];
    p.quickAiExes = async () => ({});
    p.gateAsk = async () => ({ rota: 'perguntar', resposta: 'Ainda preciso saber onde fica o emulador.' });
    const reply = 'foi um proprio que a i.a. construiu';
    await p.prompt(reply);
    assert.equal(engine.calls.length, 1);
    const revised = p.posts.find(msg => msg.update?.state === 'melhorar').update.rewrittenPrompt;
    assert.match(revised, /foi um proprio que a i\.a\. construiu/);
    assert.match(revised, /usei ele para testar o Ponto de Volta/);
    assert.ok(engine.calls[0].some(block => block.text === revised));
    const notes = engine.calls[0][0].text;
    assert.match(notes, /Use o histórico disponível e o projeto aberto/);
    assert.equal(p.posts.some(msg => msg.update?.state === 'perguntar'), false);
    assert.match(p.posts.find(msg => msg.update?.state === 'melhorar').update.reason, /reuniu o pedido/);
  } finally { p.cleanup(); }
});

test('erro do provedor da porta é explicado e o pedido segue para o orquestrador', async () => {
  const engine = makeEngine('claude', async () => ({ stopReason: 'end_turn' }));
  const p = makeProvider({ 'claude:sonnet': engine });
  try {
    p.gateConfig = () => ({ enabled: true, model: 'gemini:gemini-4-hydrogen', provider: 'gemini', name: 'Gemini 4 Hydrogen', effort: 'auto' });
    p.gateOptions = () => [];
    p.quickAiExes = async () => ({ agyExe: 'agy', quotaStatus: () => ({ exhausted: true }) });
    const request = 'Explique como o módulo de login valida as sessões.';
    await p.prompt(request);
    const failure = p.posts.find(msg => msg.update?.sessionUpdate === 'gate_status' && msg.update.state === 'failed');
    assert.match(failure.update.reason, /limite de cota/);
    assert.equal(engine.calls.length, 1);
    assert.ok(engine.calls[0].some(block => block.text === request));
  } finally { p.cleanup(); }
});

test('pedido de log usa o evento da conversa e o próximo pedido de correção passa esse contexto às IAs', async () => {
  const engine = makeEngine('claude', async () => ({ stopReason: 'end_turn' }));
  const p = makeProvider({ 'claude:sonnet': engine });
  const failure = 'O agente ficou 10 minutos sem atualização. A conclusão de Pesquisador do Jogo 2 não foi confirmada.';
  const reviewed = [];
  try {
    p.newSessionRecord();
    p.store.record(p.session, { type: 'user', text: 'Estude o projeto' });
    p.store.record(p.session, { type: 'note', text: failure });
    p.store.record(p.session, { type: 'turnEnd', stopReason: 'error', engine: 'agy' });
    p.gateConfig = () => ({ enabled: true, model: 'haiku', provider: 'claude', name: 'Haiku', effort: 'auto' });
    p.gateOptions = () => [{ value: 'haiku', efforts: ['low', 'medium'] }];
    p.quickAiExes = async () => ({});
    p.gateAsk = async (text) => { reviewed.push(text); return { rota: 'orquestrar' }; };
    await p.prompt('me de um log do que aconteceu para dar erro');
    assert.equal(reviewed.length, 0);
    assert.equal(engine.calls.length, 0);
    assert.match(p.turnText, /Pesquisador do Jogo 2/);
    assert.match(p.turnText, /Antigravity/);
    assert.equal(p.posts.findLast(m => m.type === 'turnEnd').engine, 'local');

    await p.prompt('corrige esse erro aqui');
    assert.ok(reviewed[0].includes(failure));
    assert.ok(engine.calls[0].some(block => block.text.includes(failure)));
  } finally { p.cleanup(); }
});

test('porta de entrada no modo "todas as IAs": ela escolhe o orquestrador entre as conectadas e com cota', async () => {
  const asks = [];
  let reply = { rota: 'orquestrar', orquestrador: 'gemini' };
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
    transcript: [],
    orchestrator: 'unified',
    output: { appendLine() {} },
    post() {},
    unifiedMembers: () => ['claude', 'gpt', 'gemini'],
    quota: (k) => ({ exhausted: k === 'gpt' }),
    gateConfig: () => ({ enabled: true, model: 'haiku', provider: 'claude', name: 'Haiku', effort: 'auto' }),
    gateOptions: () => [{ value: 'haiku', efforts: ['low'] }],
    quickAiExes: async () => ({}),
    gateAsk: async (prompt) => (asks.push(prompt), reply),
  });
  assert.equal(await p.tryGate('ideias '.repeat(100), [], {}), false);
  assert.equal(p.gateEngine, 'agy');
  // IA sem cota nem é oferecida à porta; resposta fora da lista é ignorada
  assert.ok(asks[0].includes("\"claude|gemini\""));
  assert.doesNotMatch(asks[0], /"gpt"/);
  reply = { rota: 'orquestrar', orquestrador: 'gpt' };
  await p.tryGate('ideias '.repeat(100), [], {});
  assert.equal(p.gateEngine, null);
  // fora do modo unificado a porta não escolhe ninguém
  p.orchestrator = 'claude:opus';
  reply = { rota: 'orquestrar', orquestrador: 'gemini' };
  await p.tryGate('ideias '.repeat(100), [], {});
  assert.equal(p.gateEngine, null);
  assert.doesNotMatch(asks[2], /"orquestrador"/);
});

test('porta de entrada no Gemini: lê o modelo salvo sem cortar o identificador e aplica o esforço auto', async (t) => {
  const asks = [];
  t.mock.method(vscodeMock.workspace, 'getConfiguration', () => ({
    get: (key, fallback) => key === 'gate.model' ? 'gemini:gemini-4-hydrogen' : fallback,
  }));
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
    transcript: [],
    output: { appendLine() {} },
    post() {},
    gateOptions: () => [{ value: 'gemini:gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high'] }],
    quickAiExes: async () => ({}),
    gateAsk: async (_, exes) => (asks.push(exes), { rota: 'orquestrar' }),
  });
  await p.tryGate('oi', [], {});
  await p.tryGate('me explica por que o céu é azul?', [], {});
  assert.deepEqual(asks[0].order, ['gemini']);
  assert.equal(asks[0].geminiModel, 'gemini-4-hydrogen');
  assert.deepEqual(asks.map((x) => x.effort), ['low', 'medium']);
});

test('porta de entrada: o Haiku é sempre o primeiro e o recomendado, mesmo sem o Claude conectado', () => {
  const models = {
    claude: [{ value: 'claude:sonnet', name: 'Sonnet' }, { value: 'claude:haiku', name: 'Haiku' }],
    gemini: [{ value: 'gemini:gemini-flash', name: 'Flash' }, { value: 'gemini:claude-sonnet', name: 'Claude via agy' }],
    gpt: [],
  };
  const make = (on) => Object.assign(Object.create(ApotheosysProvider.prototype), { connected: (id) => on.includes(id), allowedModels: (id) => models[id] });
  const all = make(['claude', 'gemini']).gateOptions();
  assert.deepEqual(all.map((o) => o.value), ['haiku', 'sonnet', 'gemini:gemini-flash']);
  assert.equal(all[0].recommended, true);
  const noClaude = make(['gemini']).gateOptions();
  assert.equal(noClaude[0].value, 'haiku');
  assert.equal(noClaude[0].available, false);
});

test('esforço automático: segue o tipo do pedido; no Claude reabre só para subir', async () => {
  const starts = [];
  const choice = { value: 'claude:opus', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' };
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
    orchestrator: 'claude:opus',
    efforts: {},
    transcript: [{ role: 'user', text: 'x' }],
    silentDepth: 0,
    currentChoice: () => choice,
    engine: { kind: 'claude', sessionId: 's1', opts: { effort: 'medium' } },
    swapEngine: (fn) => fn(),
    start: async (resume) => starts.push(resume.sessionId),
    postSession() {},
    output: { appendLine() {} },
  });
  p.pickAutoEffort('o que é um closure?');
  assert.equal(p.currentEffort(), 'low');
  await p.syncAutoEffort();
  assert.equal(starts.length, 0);
  p.pickAutoEffort('revisa a arquitetura do módulo de pagamentos');
  assert.equal(p.currentEffort(), 'high');
  await p.syncAutoEffort();
  assert.deepEqual(starts, ['s1']);
  // esforço escolhido à mão não muda com o pedido
  p.efforts = { 'claude:opus': 'low' };
  p.pickAutoEffort('revisa a arquitetura do módulo de pagamentos');
  assert.equal(p.currentEffort(), 'low');
});

test('motor do Claude: lista vazia de ferramentas desliga todas (--tools ""), sem a opção valem as padrão', () => {
  const { buildClaudeArgs: buildArgs } = require('../engines/claude');
  assert.ok(buildArgs, 'buildArgs precisa ser exportado');
  const idx = (a) => a.indexOf('--tools');
  assert.equal(idx(buildArgs({ model: 'haiku', restrictCli: true, tools: [] }, null)), buildArgs({ model: 'haiku', restrictCli: true, tools: [] }, null).indexOf('--tools'));
  const none = buildArgs({ model: 'haiku', restrictCli: true, tools: [] }, null);
  assert.equal(none[idx(none) + 1], '');
  const some = buildArgs({ model: 'haiku', restrictCli: true, tools: ['Read', 'Grep'] }, null);
  assert.equal(some[idx(some) + 1], 'Read,Grep');
  assert.equal(idx(buildArgs({ model: 'haiku' }, null)), -1);
  // com as CLIs livres (padrão) nenhuma restrição vai para a linha de comando
  assert.equal(idx(buildArgs({ model: 'haiku', tools: ['Read'] }, null)), -1);
});

test('instalar: ao terminar, relê as IAs e abre o login sozinho; durante a instalação o cartão mostra "instalando"', async () => {
  const logins = [];
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
    providers: { claude: { status: 'missing' } },
    installing: {},
    detecting: null,
    output: { appendLine() {} },
    refreshProviders: async (fresh) => {
      assert.equal(fresh, true, 'depois de instalar a leitura precisa ser nova');
      p.providers.claude = { status: 'disconnected' };
    },
    onProvidersChanged() {},
    login: (id) => logins.push(id),
  });
  await p.afterInstall('claude', { name: 'Claude' });
  assert.deepEqual(logins, ['claude']);
  assert.equal(p.providers.claude.status, 'disconnected');
  // já instalando: um segundo clique não começa outra instalação
  p.installing.claude = true;
  let ran = 0;
  p.runInstall = async () => ran++;
  await p.install('claude');
  assert.equal(ran, 0);
});

test('agentes ficam com a aba que os iniciou: outra aba não espera, encerra nem mostra os de fora', () => {
  const shared = new Map();
  const make = () => Object.assign(Object.create(ApotheosysProvider.prototype), {
    agentLog: shared, agySubs: [], subMeta: new Map(), turnRunning: true, turnAgentIds: new Set(), posted: [],
    post(m) { this.posted.push(m); }, scheduleSideViews() {}, checkAgentHold() {},
  });
  const a = make();
  const b = make();
  a.recordAgent({ toolCallId: 'ag-1', kind: 'agent', status: 'in_progress', background: true, rawInput: { subagent_type: 'revisor' } });
  assert.equal(shared.get('ag-1').owner, a.agentOwner());
  b.turnAgentIds = new Set();
  assert.equal(b.activeTurnAgents().length, 0);
  assert.deepEqual(b.liveBackgroundAgents(), []);
  assert.equal(a.activeTurnAgents().length, 1);
  b.markBackgroundKilled();
  assert.equal(shared.get('ag-1').status, 'running');
  assert.equal(b.posted.length, 0);
  a.markBackgroundKilled();
  assert.equal(shared.get('ag-1').status, 'killed');
});

test('abrir outra conversa no meio do turno deixa o resto do turno na conversa de origem', () => {
  const sessA = { id: 'A', events: [{ type: 'user', text: 'pedido' }], transcript: [] };
  const sessB = { id: 'B', events: [{ type: 'user', text: 'antigo' }], transcript: [{ role: 'user', text: 'antigo' }], contextIsolation: 1 };
  const shown = [];
  const store = {
    load: (id) => (id === 'B' ? sessB : null),
    record: (s, ev) => s.events.push(ev),
    save() {},
  };
  const p = Object.assign(Object.create(ApotheosysProvider.prototype), {
    store, session: sessA, transcript: [], busy: true, turnRunning: true, parent: {}, docked: false,
    subWarned: new Set(), pendingKills: new Map(), runningAgents: new Map(), hub: { schedule() {} },
    clearSaveTimer() {}, saveSession() {}, stop() {}, cancel() {}, writeLedgerPointer() {}, setTitle() {}, postSession() {}, postRecent() {}, postContextStats() {},
    postWorktrees: async () => {}, orchestratorChoices: () => [], learnFromTurn() {}, syncWorkingGuard() {}, scheduleIdleCompact() {}, clearIdleCompact() {}, checkSpendAlert() {},
    chatWebviews: () => [{ postMessage: (m) => shown.push(m) }],
  });
  assert.equal(p.restoreSession('B'), true);
  assert.equal(p.session, sessB);
  assert.equal(p.turnSession(), sessA);
  shown.length = 0;
  p.postLocal({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'parcial' } } });
  p.postLocal({ type: 'turnEnd', stopReason: 'cancelled' });
  assert.deepEqual(sessA.events.map((e) => e.type), ['user', 'update', 'turnEnd']);
  assert.deepEqual(sessB.events.map((e) => e.type), ['user']);
  assert.equal(shown.length, 0);
  p.postLocal({ type: 'busy', busy: false });
  assert.equal(shown.length, 1);
});
