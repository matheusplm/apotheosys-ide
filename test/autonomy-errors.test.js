'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { GeminiEngine } = require('../engines/gemini');
const { EngineRunner } = require('../engines/index');

function codexLike(modes, requestFails) {
  const logs = [];
  const e = new GeminiEngine({ kind: 'gpt', exe: 'x', log: (s) => logs.push(s), cwd: '.' });
  e.modes = { availableModes: modes };
  e.sessionId = 's';
  e.conn = { request: async () => { if (requestFails) throw new Error('boom'); return {}; } };
  return { e, logs };
}

test('autonomia restritiva sem modo correspondente falha em vez de ficar em silêncio', async () => {
  const { e } = codexLike([{ id: 'full', name: 'Full access' }]);
  await assert.rejects(() => e.setAutonomy('planejar'), /planejar/);
});

test('autonomia restritiva com falha do set_mode também falha', async () => {
  const { e } = codexLike([{ id: 'read-only', name: 'Read only' }], true);
  await assert.rejects(() => e.setAutonomy('perguntar'), /perguntar/);
});

test('autonomia auto sem modo correspondente só loga', async () => {
  const { e, logs } = codexLike([{ id: 'read-only', name: 'Read only' }]);
  await e.setAutonomy('auto');
  assert.ok(logs.some((l) => /não encontrado/.test(l)));
});

test('EngineRunner propaga falha de setAutonomy e não marca o modo como aplicado', async () => {
  const inst = {
    exited: false,
    sessionId: 'a',
    start: async () => {},
    setAutonomy: async () => { throw new Error('nao aplicou'); },
    prompt: async () => ({}),
    cancel() {},
    dispose() {},
  };
  const r = new EngineRunner('claude', { factory: () => inst });
  await r.ensure({ cwd: '.', autonomy: 'auto' });
  await assert.rejects(() => r.run({ cwd: '.', autonomy: 'planejar', prompt: 'oi' }), /nao aplicou/);
  assert.notStrictEqual(r.lastMode, 'planejar|');
});

const { UnifiedEngine, classify } = require('../engines/unified');

test('resposta curta herda a tier do turno anterior', () => {
  assert.strictEqual(classify('sim, pode fazer', 'construcao').tier, 'construcao');
  assert.strictEqual(classify('sim, pode fazer', null).tier, 'rapido');
  assert.strictEqual(classify('onde fica o login?', 'construcao').tier, 'rapido');
});

test('balanceamento: peso do Gemini e saldo de cota mudam quem lidera a construção', () => {
  const st = { claude: { worst: 0.1 }, agy: { worst: 0.1 }, codex: { worst: 0.1 } };
  const mk = (extra) => new UnifiedEngine({ available: ['claude', 'agy', 'codex'], statusOf: (id) => st[id], ...extra });
  assert.strictEqual(mk().plan('implemente o login').order[0].engine, 'claude');
  assert.strictEqual(mk({ weights: { agy: 1.5 } }).plan('implemente o login').order[0].engine, 'agy');
  st.claude.worst = 0.9;
  assert.notStrictEqual(mk().plan('implemente o login').order[0].engine, 'claude');
  assert.strictEqual(mk({ balance: false }).plan('implemente o login').order[0].engine, 'claude');
  // crítica: qualidade primeiro, mas a IA quase sem cota (85%+ usada) vai para o fim
  assert.strictEqual(mk().plan('revise a arquitetura').order[0].engine, 'codex');
  st.claude.worst = 0.5;
  assert.strictEqual(mk().plan('revise a arquitetura').order[0].engine, 'claude');
});

test('roteador: intenção antes da palavra-chave', () => {
  const cases = [
    ['explique a arquitetura desse projeto', null, 'rapido'],
    ['o teste falhou?', null, 'rapido'],
    ['Somente leitura. Abra src/labels.js e diga o valor de RELEASE_MARKER. Não altere arquivos.', null, 'rapido'],
    ['Não altere o README, mas corrija o teste.', null, 'construcao'],
    ['rode os testes e corrija o que quebrar', null, 'construcao'],
    ['qual a melhor estratégia de cache pra esse caso?', null, 'critico'],
    ['refatore a arquitetura para separar o backend', null, 'critico'],
    ['pode implementar o filtro?', null, 'construcao'],
    ['faz tudo, melhora esses pontos fracos', null, 'construcao'],
    ['faz tudo', 'construcao', 'construcao'],
    ['e o CORS?', 'construcao', 'construcao'],
    ['tem um bug no login quando a senha tem acento', null, 'construcao'],
    ['Responda só com a palavra PONG, sem usar ferramentas.', null, 'rapido'],
  ];
  for (const [t, prev, want] of cases) assert.strictEqual(classify(t, prev).tier, want, t);
});

test('roteador aprende com reclamação e verificação: o acerto anterior vira falha uma vez', () => {
  const { RouterStats } = require('../router-learning');
  const stats = new RouterStats();
  for (let i = 0; i < 5; i++) stats.record('construcao', 'claude', true);
  const before = stats.factor('construcao', 'claude');
  stats.amendLast('construcao', 'claude', false);
  assert.ok(stats.factor('construcao', 'claude') < before);
});

test('handoff leva os arquivos alterados pela IA anterior', async () => {
  const edit = { sessionUpdate: 'tool_call_update', kind: 'edit', locations: [{ path: 'src/a.js' }] };
  const claude = { run: async (r) => { r.onEvent({ type: 'tool', update: edit }); return { text: 'feito', stopReason: 'end_turn' }; } };
  const agy = { run: async () => ({ text: 'ok', stopReason: 'end_turn' }) };
  const u = new UnifiedEngine({ members: { claude, agy }, available: ['claude', 'agy'], onUpdate() {} });
  await u.run({ prompt: 'implemente x' });
  assert.match(u.contextFor('agy'), /arquivos alterados: src\/a\.js/);
});

test('ask_*: a IA consultada recebe a conversa, depois só o que ainda não viu; com_contexto false não leva nada', async () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ctx-'));
  const file = path.join(dir, 'ctx.json');
  const old = process.env.APO_CONTEXT_FILE;
  process.env.APO_CONTEXT_FILE = file;
  try {
    const { conversationContext, commitContext } = await import('../mcp/lib/server.mjs');
    const write = (id, entries) => fs.writeFileSync(file, JSON.stringify({ id, entries }));
    write('s1', [
      { role: 'user', text: 'o bucket se chama fotos-prod' },
      { role: 'assistant', text: 'ok, vou usar fotos-prod' },
      { role: 'user', text: 'agora crie a policy', current: true },
    ]);
    const first = conversationContext('k', {});
    assert.match(first, /fotos-prod/);
    assert.match(first, /Usuário \(pedido atual\): agora crie a policy/);
    // a chamada falhou (sem commit): a próxima reenvia o mesmo contexto, nada se perde
    assert.match(conversationContext('k', {}), /fotos-prod/);
    commitContext('k');
    // mesma conversa reaproveitada, nada novo: não repete
    assert.equal(conversationContext('k', {}), '');
    // turno seguinte: o pedido atual virou histórico e chegou uma resposta nova
    write('s1', [
      { role: 'user', text: 'o bucket se chama fotos-prod' },
      { role: 'assistant', text: 'ok, vou usar fotos-prod' },
      { role: 'user', text: 'agora crie a policy' },
      { role: 'assistant', text: 'policy criada' },
      { role: 'user', text: 'e o CORS?', current: true },
    ]);
    const delta = conversationContext('k', {});
    assert.match(delta, /desde a sua última consulta/);
    assert.match(delta, /policy criada/);
    assert.doesNotMatch(delta, /fotos-prod/);
    // conversa nova (ou sessão que não reabriu): tudo de novo
    assert.match(conversationContext('k', { fresh: true }), /fotos-prod/);
    // outro chat (id diferente) com a mesma chave: começa do zero
    write('s2', [{ role: 'user', text: 'outro assunto' }]);
    assert.match(conversationContext('k', {}), /outro assunto/);
    assert.equal(conversationContext('k2', { enabled: false }), '');
  } finally {
    if (old === undefined) delete process.env.APO_CONTEXT_FILE;
    else process.env.APO_CONTEXT_FILE = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('conversa reaberta: IA que perdeu a sessão recebe o histórico salvo, a que retomou não recebe de novo', () => {
  const { encodeResume } = require('../engines/unified');
  const history = [
    { role: 'user', text: 'meu projeto usa a porta 4321' },
    { role: 'assistant', text: 'anotado, porta 4321' },
    { role: 'user', text: '' },
  ];
  const u = new UnifiedEngine({ available: ['claude', 'agy'], resume: encodeResume({ agy: 'sess-velha' }), history });
  assert.equal(u.transcript.length, 2);
  // agy retomou a própria sessão: nada a repetir
  assert.equal(u.contextFor('agy'), null);
  // a sessão do agy sumiu (resumeFailed): o contexto completo vem do histórico salvo
  assert.match(u.contextFor('agy', null, true), /porta 4321/);
  u.members.agy = { resumeFailed: true, sessionId: 'nova' };
  assert.match(u.contextFor('agy'), /porta 4321/);
  // claude nunca participou: recebe tudo
  assert.match(u.contextFor('claude'), /Usuário: meu projeto usa a porta 4321/);
  // o histórico passado não é alterado por fora
  assert.equal(history.length, 3);
});

const { isLimitError } = require('../limits');

test('regex de limite: pega limites reais e ignora falsos positivos', () => {
  ['You\'ve hit your limit', 'Claude AI usage limit reached', 'HTTP 429 Too Many Requests', 'RESOURCE_EXHAUSTED', 'quota exceeded for model'].forEach((m) => assert.ok(isLimitError(m), m));
  ['erro na linha 429 do arquivo', 'disk quota check ok', 'memory exhausted no node', 'porta 4290 ocupada'].forEach((m) => assert.ok(!isLimitError(m), m));
});

test('EngineRunner não começa o turno se o Parar chegou durante a preparação', async () => {
  let prompted = false;
  const inst = { exited: false, sessionId: 'a', start: async () => {}, setAutonomy: async () => {}, prompt: async () => { prompted = true; return {}; }, cancel() {}, dispose() {} };
  const ctrl = new AbortController();
  const factory = () => ({ ...inst, start: async () => ctrl.abort() });
  const r = new EngineRunner('claude', { factory });
  const out = await r.run({ cwd: '.', autonomy: 'auto', prompt: 'oi', signal: ctrl.signal });
  assert.strictEqual(out.stopReason, 'cancelled');
  assert.strictEqual(prompted, false);
});

test('falha de setModel não marca o modelo como aplicado', async () => {
  const logs = [];
  const inst = { exited: false, sessionId: 'a', start: async () => {}, setAutonomy: async () => {}, setModel: async () => { throw new Error('timeout'); }, prompt: async () => ({}), cancel() {}, dispose() {} };
  const r = new EngineRunner('claude', { factory: () => inst, log: (s) => logs.push(s) });
  await r.run({ cwd: '.', autonomy: 'auto', prompt: 'oi', model: 'sonnet' });
  await r.run({ cwd: '.', autonomy: 'auto', prompt: 'oi', model: 'opus' });
  assert.strictEqual(r.lastModel, 'sonnet');
  assert.ok(logs.some((l) => /modelo opus/.test(l)));
});

const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore } = require('../sessions');
const { SkillsStore } = require('../knowledge');

test('shrink corta sessão enorme rápido e respeita o teto', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-sess-'));
  const store = new SessionStore(dir);
  const s = store.create({ cwd: '.' });
  s.events.push({ type: 'user', text: 'oi' });
  for (let i = 0; i < 6000; i++) s.events.push({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: String(i), title: 'x'.repeat(900) } });
  const t0 = Date.now();
  const json = store.shrink(s);
  assert.ok(json.length <= 3 * 1024 * 1024, `tamanho ${json.length}`);
  assert.ok(Date.now() - t0 < 3000);
  assert.ok(s.events.some((e) => e.type === 'user'));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('SkillsStore.list usa cache por mtime e enxerga mudanças', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-skill-'));
  const sd = path.join(dir, '.claude', 'skills', 'minha');
  fs.mkdirSync(sd, { recursive: true });
  const f = path.join(sd, 'SKILL.md');
  fs.writeFileSync(f, '---\nname: minha\ndescription: v1\n---\ncorpo');
  const st = new SkillsStore();
  assert.strictEqual(st.list(dir).find((x) => x.name === 'minha').description, 'v1');
  fs.writeFileSync(f, '---\nname: minha\ndescription: versao dois\n---\ncorpo');
  assert.strictEqual(st.list(dir).find((x) => x.name === 'minha').description, 'versao dois');
  fs.rmSync(f);
  assert.ok(!st.list(dir).some((x) => x.name === 'minha'));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('SessionStore remove .tmp órfão antigo e mantém o recente', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-tmp-'));
  const old = path.join(dir, 'a.json.1.abcd.tmp');
  const fresh = path.join(dir, 'b.json.1.abcd.tmp');
  fs.writeFileSync(old, 'x');
  fs.writeFileSync(fresh, 'x');
  const past = new Date(Date.now() - 2 * 3600 * 1000);
  fs.utimesSync(old, past, past);
  new SessionStore(dir);
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(fresh));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('server MCP descarta o resto de uma linha grande demais sem gerar Parse error', async () => {
  const { spawn } = require('child_process');
  const srv = path.join(__dirname, '..', 'mcp', 'gemini-agy.mjs');
  const p = spawn(process.execPath, [srv], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  const big = 'a'.repeat(5 * 1024 * 1024);
  p.stdin.write(big.slice(0, 4.5 * 1024 * 1024));
  await new Promise((r) => setTimeout(r, 300));
  p.stdin.write(big.slice(0, 1024 * 1024) + '\n' + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n');
  // espera a resposta do ping (até 10 s) em vez de um tempo fixo, que falha em CI lento
  for (let i = 0; i < 100 && !/"id":1\b/.test(out); i++) await new Promise((r) => setTimeout(r, 100));
  p.kill();
  const lines = out.trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(lines.filter((l) => l.error && /Parse error/.test(l.error.message)).length, 0);
  assert.ok(lines.some((l) => l.id === 1 && l.result));
});

test('a regex de limite dos bridges MCP é idêntica à de limits.js', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const grab = (text, name) => (text.match(new RegExp(`const ${name} = (/.+/i);`)) || [])[1];
  const ref = grab(src('limits.js'), 'LIMIT_ERROR');
  assert.ok(ref, 'regex de referência não encontrada');
  ['claude-bridge', 'codex-bridge', 'gemini-agy'].forEach((b) => {
    assert.strictEqual(grab(src(`mcp/${b}.mjs`), 'LIMIT'), ref, b);
  });
});

test('modo unificado: Claude via Antigravity entra logo depois do Claude da assinatura, com cota própria', () => {
  const { UnifiedEngine, modelsFromChoices } = require('../engines/unified');
  const { QUOTA_OF, ENGINE_NAME, engineIdOf } = require('../engines/index');
  assert.equal(QUOTA_OF.agyc, 'agy3p');
  assert.equal(ENGINE_NAME.agyc, 'Claude (via Antigravity)');
  assert.equal(engineIdOf('agyc'), 'agyc');
  const choices = [
    { value: 'gemini:gemini-4-neon', efforts: ['low', 'medium', 'high'] },
    { value: 'gemini:gemini-3.8-flash', efforts: ['low', 'medium', 'high'] },
    { value: 'gemini:claude-opus-5-5', efforts: ['low', 'medium', 'high'] },
    { value: 'gemini:claude-sonnet-5-5', efforts: ['low', 'medium', 'high'] },
  ];
  const m = modelsFromChoices(choices);
  // os modelos Claude do agy não viram "modelo Gemini"
  assert.ok(!/claude/.test(JSON.stringify(m.agy)));
  assert.equal(m.agyc.critico.model, 'claude-opus-5-5');
  assert.equal(m.agyc.construcao.model, 'claude-sonnet-5-5');
  const status = { claude: { exhausted: false, worst: 0.2 }, agy3p: { exhausted: false, worst: 0 }, gemini: { exhausted: false, worst: 0.9 }, gpt: { exhausted: false, worst: 0.3 } };
  const u = new UnifiedEngine({ available: ['claude', 'gpt', 'gemini', 'agyc'], statusOf: (id) => status[QUOTA_OF[id]], choices, balance: false, log() {} });
  const crit = u.plan('revise a arquitetura do módulo de pagamentos e decida');
  assert.deepEqual(crit.order.map((x) => x.engine).slice(0, 2), ['claude', 'agyc']);
  // assinatura do Claude sem cota: o Claude pelo Antigravity assume a frente
  status.claude = { exhausted: true, worst: 1 };
  const u2 = new UnifiedEngine({ available: ['claude', 'gpt', 'gemini', 'agyc'], statusOf: (id) => status[QUOTA_OF[id]], choices, balance: false, log() {} });
  const p2 = u2.plan('implemente o filtro por data na listagem');
  assert.equal(p2.order[0].engine, 'agyc');
  assert.equal(p2.order[0].model, 'claude-sonnet-5-5');
  // com @agyc o usuário escolhe ele
  status.claude = { exhausted: false, worst: 0.1 };
  assert.equal(new UnifiedEngine({ available: ['claude', 'agyc'], statusOf: (id) => status[QUOTA_OF[id]], choices, log() {} }).plan('@agyc revise isto').order[0].engine, 'agyc');
});

test('roteador: redesenho e restyle de tela são construção, não camada rápida', () => {
  const { classify: c } = require('../engines/unified');
  assert.strictEqual(c('a barra de entrada do chat tá feia, redesenha ela').tier, 'construcao');
  assert.strictEqual(c('reestiliza a tela de login').tier, 'construcao');
  assert.strictEqual(c('o que é um closure?').tier, 'rapido');
});
