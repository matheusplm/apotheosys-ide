'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EngineRunner } = require('../engines/index');
const { UnifiedEngine } = require('../engines/unified');
const { GeminiEngine } = require('../engines/gemini');
const { AgySubagentWatcher } = require('../engines/agy-subagents');

const ROOT = path.join(__dirname, '..');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeFactory(log, hook) {
  return (opts) => {
    const inst = {
      opts,
      sessionId: opts.resume || null,
      exited: false,
      async start() {},
      async prompt(blocks) {
        log.push({ opts, blocks });
        if (hook) return hook(inst, blocks, log.length);
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
        inst.sessionId = inst.sessionId || `sess-${log.length}`;
        return { stopReason: 'end_turn', usage: { input: 1, output: 1 } };
      },
      cancel() {},
      async setAutonomy() {},
      async setModel(m) {
        inst.model = m;
      },
      dispose() {
        inst.exited = true;
      },
    };
    return inst;
  };
}

test('sessão do agy que não reabriu recebe o histórico completo uma vez', async () => {
  const log = [];
  const factory = (opts) => {
    const inst = fakeFactory(log)(opts);
    inst.resumeFailed = true;
    inst.sessionId = 'nova';
    return inst;
  };
  const r = new EngineRunner('agy', { factory, resume: 'velha' });
  const res = await r.run({ prompt: 'oi', cwd: 'c', context: 'DELTA', freshContext: () => 'HISTORICO INTEIRO' });
  assert.equal(log[0].blocks[0].text, 'HISTORICO INTEIRO');
  assert.equal(res.freshSession, true);
  await r.run({ prompt: 'de novo', cwd: 'c', context: 'DELTA', freshContext: () => 'HISTORICO INTEIRO' });
  assert.equal(log[1].blocks[0].text, 'DELTA');
});

test('unificado: membro com sessão perdida volta a ver a conversa inteira, inclusive as próprias respostas', () => {
  const u = new UnifiedEngine({ available: ['agy', 'claude'], resume: null });
  u.record('pergunta 1', 'agy', 'resposta do gemini');
  u.record('pergunta 2', 'claude', 'resposta do claude');
  u.members.agy = { sessionId: 'nova', resumeFailed: false };
  const delta = u.contextFor('agy');
  assert.doesNotMatch(delta || '', /resposta do gemini/);
  u.members.agy = { sessionId: 'nova', resumeFailed: true };
  const full = u.contextFor('agy');
  assert.match(full, /resposta do gemini/);
  assert.match(full, /pergunta 1/);
  assert.match(u.contextFor('agy', null, true), /nesta conversa/);
});

test('unificado repassa freshContext que monta o histórico completo', async () => {
  const seen = [];
  const member = {
    sessionId: 'x',
    async run(req) {
      seen.push(req);
      return { text: 'feito', stopReason: 'end_turn' };
    },
  };
  const u = new UnifiedEngine({ available: ['agy'], members: { agy: member } });
  u.record('antes', 'agy', 'eu mesmo respondi');
  await u.run({ prompt: 'continua' });
  assert.equal(typeof seen[0].freshContext, 'function');
  assert.match(seen[0].freshContext(), /eu mesmo respondi/);
});

test('Claude: esforço só respawna quando sobe; descer ou trocar de modelo mantém o processo', async () => {
  const log = [];
  const spawned = [];
  const base = fakeFactory(log);
  const factory = (opts) => {
    spawned.push(opts.effort);
    return base(opts);
  };
  const r = new EngineRunner('claude', { factory });
  await r.run({ prompt: 'a', cwd: 'c', model: 'haiku' });
  await r.run({ prompt: 'b', cwd: 'c', model: 'opus', effort: 'high' });
  assert.deepEqual(spawned, [null, 'high']);
  await r.run({ prompt: 'c', cwd: 'c', model: 'haiku', effort: 'low' });
  await r.run({ prompt: 'd', cwd: 'c', model: 'sonnet' });
  await r.run({ prompt: 'e', cwd: 'c', model: 'opus', effort: 'high' });
  assert.deepEqual(spawned, [null, 'high'], 'não deveria respawnar');
  assert.equal(r.live.model, 'opus');
  await r.run({ prompt: 'f', cwd: 'c', model: 'opus', effort: 'max' });
  assert.deepEqual(spawned, [null, 'high', 'max']);
  assert.equal(log[log.length - 1].opts.resume, 'sess-1');
});

test('Claude com --resume de sessão apagada recomeça do zero com o histórico completo', async () => {
  const log = [];
  const factory = (opts) => {
    const inst = fakeFactory(log, (self, blocks) => {
      if (opts.resume) {
        self.resumeFailed = true;
        self.exited = true;
        return Promise.reject(new Error('O Claude encerrou (código 1; a sessão velha não existe mais)'));
      }
      opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'oi de novo' } });
      self.sessionId = 'nova';
      return { stopReason: 'end_turn', usage: { output: 3 } };
    })(opts);
    return inst;
  };
  const r = new EngineRunner('claude', { factory, resume: 'velha' });
  const events = [];
  const res = await r.run({ prompt: 'oi', cwd: 'c', context: 'DELTA', freshContext: 'TUDO', onEvent: (e) => events.push(e) });
  assert.equal(res.text, 'oi de novo');
  assert.equal(res.freshSession, true);
  assert.equal(r.sessionId, 'nova');
  assert.equal(log.length, 2);
  assert.equal(log[1].opts.resume, null);
  assert.equal(log[1].blocks[0].text, 'TUDO');
  assert.ok(!events.some((e) => e.type === 'error'), 'a tentativa que falhou não vira erro na tela');
});

test('resposta curta só com aviso de cota vira erro de limite, sem passar o aviso como resposta parcial', async () => {
  const factory = fakeFactory([], (self) => {
    self.opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Individual quota reached. Try again later.' } });
    return { stopReason: 'end_turn', usage: { input: 10, output: 0 } };
  });
  const r = new EngineRunner('agy', { factory });
  await assert.rejects(r.run({ prompt: 'x', cwd: 'c' }), (e) => e.limit === true && e.partial === '');
  const ok = new EngineRunner('agy', {
    factory: fakeFactory([], (self) => {
      self.opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Use backoff quando bater rate limit.' } });
      return { stopReason: 'end_turn', usage: { output: 12 } };
    }),
  });
  assert.equal((await ok.run({ prompt: 'x', cwd: 'c' })).text, 'Use backoff quando bater rate limit.');
});

function geminiWith(conn, extra) {
  const g = new GeminiEngine({ exe: 'agy', cwd: '.', log: () => {}, onUpdate: () => {}, onExit: () => {}, ...extra });
  g.conn = conn;
  g.sessionId = 's1';
  return g;
}

function hangingConn() {
  let pending = null;
  return {
    notes: [],
    disposed: 0,
    request(method) {
      if (method !== 'session/prompt') return Promise.resolve({});
      return new Promise((resolve, reject) => (pending = { resolve, reject }));
    },
    notify(method) {
      this.notes.push(method);
      if (method === 'session/cancel' && this.obeyCancel && pending) pending.resolve({ stopReason: 'cancelled' });
    },
    dispose() {
      this.disposed++;
      if (pending) pending.reject(new Error('O agy encerrou (fechado)'));
    },
  };
}

test('Gemini: cancelar que o agy ignora derruba a conexão e fecha o turno como cancelado', async () => {
  const conn = hangingConn();
  const g = geminiWith(conn, { cancelGraceMs: 30 });
  const turn = g.prompt([{ type: 'text', text: 'oi' }]);
  await wait(5);
  g.cancel();
  const res = await turn;
  assert.equal(res.stopReason, 'cancelled');
  assert.equal(conn.disposed, 1);
  assert.equal(g.busy, false);
});

test('Gemini: killSubagent com timeout cancela o turno e confere se o subagente parou', async () => {
  const conn = hangingConn();
  conn.obeyCancel = true;
  const g = geminiWith(conn);
  let status = 'running';
  g.watcher = { snapshot: () => [{ id: 'sub1', role: 'busca', status }], stop() {} };
  await assert.rejects(g.killSubagent({ id: 'sub1', role: 'busca' }, { timeoutMs: 20 }), /não encerrou "busca"/);
  assert.ok(conn.notes.includes('session/cancel'));
  status = 'killed';
  const res = await g.killSubagent({ id: 'sub1', role: 'busca' }, { timeoutMs: 20 });
  assert.equal(res.killTimedOut, true);
  assert.equal(res.stopReason, 'cancelled');
});

test('Gemini: falha de autonomia depois de um session/load bom não conta como sessão perdida', async () => {
  const acp = require('../engines/acp');
  const original = acp.AcpConnection;
  const gemPath = require.resolve('../engines/gemini');
  const calls = [];
  acp.AcpConnection = class {
    constructor() {
      this.exited = false;
    }
    async request(method) {
      calls.push(method);
      if (method === 'initialize') return {};
      if (method === 'session/load') return {};
      if (method === 'session/set_config_option') throw new Error('modo recusado');
      return { sessionId: 'outra' };
    }
    notify() {}
    dispose() {}
  };
  delete require.cache[gemPath];
  try {
    const { GeminiEngine: G } = require('../engines/gemini');
    const g = new G({ exe: 'agy', cwd: '.', log: () => {}, onUpdate: () => {}, onExit: () => {}, resume: 'velha', autonomy: 'planejar' });
    await assert.rejects(g.start(), /planejar/);
    assert.equal(!!g.resumeFailed, false);
    assert.ok(!calls.includes('session/new'), 'não deveria abrir sessão nova');
    if (g.watcher) g.watcher.stop();
  } finally {
    acp.AcpConnection = original;
    delete require.cache[gemPath];
  }
});

function brainWith(parent, subs) {
  const brain = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-brain-'));
  const regDir = path.join(brain, parent, '.system_generated', 'subagents');
  fs.mkdirSync(regDir, { recursive: true });
  subs.forEach((s) => {
    fs.writeFileSync(path.join(regDir, `${s.id}.json`), JSON.stringify({ conversationId: s.id, state: s.state, subagentDescriptor: { role: s.id } }));
    const logDir = path.join(brain, s.id, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), tool_calls: [{ name: 'grep', args: {} }] }) + '\n');
  });
  return { brain, regDir };
}

test('agy-subagents: espaça a checagem quando nada muda e volta ao ritmo rápido com novidade', () => {
  const { brain, regDir } = brainWith('p', [{ id: 'a', state: 'RUNNING' }]);
  try {
    let changes = 0;
    const w = new AgySubagentWatcher({ parentId: 'p', brain, fastMs: 100, slowMs: 400, onChange: () => changes++ });
    w.tick();
    assert.equal(w.delay, 100);
    w.tick();
    w.tick();
    w.tick();
    w.tick();
    assert.equal(w.delay, 400);
    assert.equal(changes, 1);
    fs.writeFileSync(path.join(regDir, 'b.json'), JSON.stringify({ conversationId: 'b', state: 'RUNNING', subagentDescriptor: { role: 'b' } }));
    w.tick();
    assert.equal(w.delay, 100);
    assert.equal(changes, 2);
  } finally {
    fs.rmSync(brain, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('agy-subagents: tenta entregar de novo o estado final se a primeira entrega falhar', () => {
  const delivered = [];
  const logs = [];
  let attempts = 0;
  const watcher = new AgySubagentWatcher({ parentId: 'p', log: line => logs.push(line), onChange(list) {
    if (++attempts === 1) throw new Error('aba ainda inicializando');
    delivered.push(list);
  } });
  watcher.snapshot = () => [{ id: 'a', status: 'done', steps: 96 }];
  watcher.tick();
  assert.equal(delivered.length, 0);
  assert.match(logs[0], /aba ainda inicializando/);
  watcher.tick();
  watcher.tick();
  assert.equal(attempts, 2);
  assert.equal(delivered[0][0].status, 'done');
});

test('agy-subagents: aviso de erro do agy (cota) na pasta messages marca o subagente como falho', () => {
  const { subagentFailure } = require('../engines/agy-subagents');
  const { brain } = brainWith('p', [
    { id: 'sem-cota', state: 'SUBAGENT_STATE_ALIVE' },
    { id: 'vivo', state: 'SUBAGENT_STATE_ALIVE' },
  ]);
  try {
    const msgDir = path.join(brain, 'p', '.system_generated', 'messages');
    fs.mkdirSync(msgDir, { recursive: true });
    const ts = new Date(Date.now() + 1000).toISOString();
    const content = 'The subagent MSW Admin (self) with id "sem-cota" encountered an error and has either stopped or failed to start execution: RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h20m56s.';
    fs.writeFileSync(path.join(msgDir, 'm1.json'), JSON.stringify({ id: 'm1', sender: 'system', timestamp: ts, content }));
    const f = subagentFailure({ sender: 'system', timestamp: ts, content });
    assert.equal(f.id, 'sem-cota');
    assert.equal(f.limit, true);
    assert.equal(f.resetAt, Math.floor(Date.parse(ts) / 1000) + 4 * 3600 + 20 * 60 + 56);
    assert.equal(subagentFailure({ sender: 'vivo', content: 'relatório' }), null);
    const w = new AgySubagentWatcher({ parentId: 'p', brain, onChange: () => {} });
    const list = w.snapshot();
    const s = list.find((x) => x.id === 'sem-cota');
    assert.equal(s.status, 'failed');
    assert.equal(s.limit, true);
    assert.match(s.error, /RESOURCE_EXHAUSTED/);
    assert.equal(list.find((x) => x.id === 'vivo').status, 'running');
    assert.ok(!w.reported.has('system'));
    // o orquestrador reenviou a tarefa e o subagente voltou a trabalhar: não está mais falho
    const log = path.join(brain, 'sem-cota', '.system_generated', 'logs', 'transcript.jsonl');
    fs.appendFileSync(log, JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(Date.now() + 120000).toISOString(), tool_calls: [{ name: 'grep', args: {} }] }) + '\n');
    assert.equal(w.snapshot().find((x) => x.id === 'sem-cota').status, 'running');
  } finally {
    fs.rmSync(brain, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});


test('agy-subagents: cota no transcript, aviso tardio e falha antes da criação chegam ao observador', () => {
  const { brain } = brainWith('p', [{ id: 'sem-cota', state: 'SUBAGENT_STATE_ALIVE' }, { id: 'tardio', state: 'FAILED' }]);
  try {
    const w = new AgySubagentWatcher({ parentId: 'p', brain, onChange() {} });
    assert.equal(w.snapshot().find(sub => sub.id === 'tardio').limit, undefined);
    const timestamp = new Date().toISOString();
    const content = 'RESOURCE_EXHAUSTED (code 429): Individual quota reached.';
    const transcript = path.join(brain, 'sem-cota', '.system_generated', 'logs', 'transcript.jsonl');
    fs.appendFileSync(transcript, [
      { type: 'ERROR_MESSAGE', content, created_at: timestamp }, { type: 'STATUS', created_at: timestamp },
    ].map(JSON.stringify).join('\n') + '\n');
    const messages = path.join(brain, 'p', '.system_generated', 'messages');
    fs.mkdirSync(messages, { recursive: true });
    for (const id of ['tardio', 'sem-registro']) fs.writeFileSync(path.join(messages, `${id}.json`), JSON.stringify({
      sender: 'system', timestamp, content: `The subagent Revisão (self) with id "${id}" failed to start: ${content}`,
    }));
    const seen = w.snapshot();
    for (const id of ['sem-cota', 'tardio', 'sem-registro']) {
      const sub = seen.find(item => item.id === id);
      assert.equal(sub?.status, 'failed', id);
      assert.equal(sub.limit, true, id);
    }
  } finally {
    fs.rmSync(brain, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('agy-subagents: subagente terminado sai do cache de transcript e some quando o registro some', () => {
  const { brain, regDir } = brainWith('p', [
    { id: 'vivo', state: 'RUNNING' },
    { id: 'pronto', state: 'DONE' },
  ]);
  try {
    const w = new AgySubagentWatcher({ parentId: 'p', brain, onChange: () => {} });
    const list = w.snapshot();
    assert.equal(list.find((x) => x.id === 'pronto').status, 'done');
    assert.ok(w.cache.has('vivo'));
    assert.ok(!w.cache.has('pronto'));
    assert.ok(w.ended.has('pronto'));
    assert.equal(w.snapshot().find((x) => x.id === 'pronto').status, 'done');
    fs.unlinkSync(path.join(regDir, 'pronto.json'));
    w.snapshot();
    assert.ok(!w.ended.has('pronto'));
    assert.ok(!w.regCache.has('pronto.json'));
  } finally {
    fs.rmSync(brain, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('agy-subagents: start de novo reinicia o ritmo rápido e stop limpa o timer', () => {
  const { brain } = brainWith('p', [{ id: 'a', state: 'RUNNING' }]);
  try {
    const w = new AgySubagentWatcher({ parentId: 'p', brain, fastMs: 1000, slowMs: 5000, onChange: () => {} });
    w.start();
    assert.ok(w.running);
    w.delay = 5000;
    w.start();
    assert.equal(w.delay, 1000);
    w.stop();
    assert.ok(!w.running);
  } finally {
    fs.rmSync(brain, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// ---- ask_gemini (mcp/gemini-agy.mjs) com um agy falso ----

const FAKE_AGY = `
const fs = require('fs');
const a = process.argv.slice(2);
const mode = process.env.FAKE_AGY || 'echo';
if (process.env.FAKE_COUNT) fs.appendFileSync(process.env.FAKE_COUNT, 'x');
if (mode === 'deny') {
  process.stderr.write('--mode auto is not available for this account; continuing in the default mode\\n');
  process.stderr.write('a tool required the write_file permission that headless mode cannot prompt for\\n');
  process.exit(0);
}
if (mode === 'quota') {
  process.stderr.write('Error: RESOURCE_EXHAUSTED: Individual quota reached\\n');
  process.exit(1);
}
if (mode === 'empty') process.exit(0);
if (a[0] === 'models') {
  process.stdout.write('Fetching available models...\\ngemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-3.8-flash-medium\\tFlash\\ngemini-3.8-flash-low\\tFlash Low\\n');
  process.exit(0);
}
const i = a.indexOf('--settings');
const settings = i >= 0 ? fs.readFileSync(a[i + 1], 'utf8') : '';
const body = 'ARGS=' + JSON.stringify(a) + '\\nSETTINGS=' + settings;
if (mode === 'json') {
  const c = a.indexOf('--conversation');
  if (c >= 0 && a[c + 1] === 'conv-sumiu-0000') {
    process.stderr.write('conversation not found\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ conversation_id: process.env.FAKE_CONV || 'conv-1234abcd', status: 'SUCCESS', response: body }));
} else process.stdout.write(body);
`;

function fakeAgy(dir) {
  const js = path.join(dir, 'fake-agy.js');
  fs.writeFileSync(js, FAKE_AGY);
  if (process.platform === 'win32') {
    const shim = path.join(dir, 'agy.cmd');
    fs.writeFileSync(shim, `@ECHO off\r\nnode "%~dp0fake-agy.js" %*\r\n`);
    return shim;
  }
  const sh = path.join(dir, 'agy');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  return sh;
}

function startAgy(env) {
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'mcp', 'gemini-agy.mjs')], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      }
    }
  });
  let seq = 0;
  const ask = (args) =>
    new Promise((resolve) => {
      const id = ++seq;
      waiters.set(id, (m) => resolve(m.result));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ask_gemini', arguments: args } }) + '\n');
    });
  const close = () =>
    new Promise((r) => {
      child.once('close', r);
      child.kill();
    });
  return { ask, close };
}

async function withAgy(env, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-agy-'));
  const s = startAgy({ AGY_PATH: fakeAgy(dir), APO_CWD: dir, ...env(dir) });
  try {
    await fn(s, dir);
  } finally {
    await s.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('ask_gemini: acesso edits manda accept-edits, escreve só no projeto e terminal só no sandbox (CLIs restritas)', async () => {
  await withAgy(() => ({ APO_ACCESS: 'edits', APO_CLI_RESTRICT: '1' }), async (s, dir) => {
    const r = await s.ask({ prompt: 'ajuste', mode: 'edit' });
    const out = r.content[0].text;
    assert.ok(!r.isError, out);
    assert.match(out, /"--mode","accept-edits"/);
    const args = JSON.parse(out.match(/ARGS=(.*)/)[1]);
    assert.equal(args[args.indexOf('--add-dir') + 1], dir);
    const settings = JSON.parse(out.match(/SETTINGS=(.*)/)[1]);
    assert.deepEqual(settings.permissions.deny, []);
    assert.ok(settings.permissions.allow.includes('command(*)'));
    assert.ok(args.includes('--sandbox'), 'terminal precisa ficar no sandbox');
    assert.ok(!(settings.permissions.allow || []).includes('write_file(*)'), 'não libera escrita no disco todo');
    assert.doesNotMatch(out, /dangerously-skip-permissions/);
  });
});

test('ask_gemini: CLIs livres (padrão) + edição: terminal liberado fora do sandbox, sem negar nada', async () => {
  await withAgy(() => ({ APO_ACCESS: 'edits' }), async (s) => {
    const out = (await s.ask({ prompt: 'ajuste', mode: 'edit' })).content[0].text;
    const args = JSON.parse(out.match(/ARGS=(.*)/)[1]);
    const settings = JSON.parse(out.match(/SETTINGS=(.*)/)[1]);
    assert.deepEqual(settings.permissions.deny, []);
    assert.ok(settings.permissions.allow.includes('command(*)'));
    assert.ok(!args.includes('--sandbox'));
  });
});

test('ask_gemini: modo plan bloqueia escrita de verdade e o terminal fica no sandbox (o --mode plan do agy é só uma dica)', async () => {
  await withAgy(() => ({ APO_ACCESS: 'full' }), async (s) => {
    const r = await s.ask({ prompt: 'leia' });
    const out = r.content[0].text;
    assert.ok(!r.isError, out);
    assert.match(out, /"--mode","plan"/);
    const settings = JSON.parse(out.match(/SETTINGS=(.*)/)[1]);
    assert.deepEqual(settings.permissions.deny, ['write_file(*)']);
    assert.match(out, /"--sandbox"/);
    assert.doesNotMatch(out, /"--add-dir"/);
  });
});

test('ask_gemini: acesso auto com mode auto edita arquivos mas não pula permissões', async () => {
  await withAgy(() => ({ APO_ACCESS: 'auto' }), async (s) => {
    const r = await s.ask({ prompt: 'faça', mode: 'auto' });
    const out = r.content[0].text;
    assert.ok(!r.isError, out);
    assert.doesNotMatch(out, /dangerously-skip-permissions/);
    assert.match(out, /"--mode","accept-edits"/);
  });
});

test('ask_gemini: acesso total com mode auto pula permissões em vez de pedir --mode auto', async () => {
  await withAgy(() => ({ APO_ACCESS: 'full' }), async (s) => {
    const r = await s.ask({ prompt: 'faça', mode: 'auto' });
    const out = r.content[0].text;
    assert.ok(!r.isError, out);
    assert.match(out, /--dangerously-skip-permissions/);
    assert.doesNotMatch(out, /"--mode"/);
    assert.doesNotMatch(out, /NAO rode comandos/);
  });
});

test('ask_gemini: acesso edits não deixa mode auto pular permissões', async () => {
  await withAgy(() => ({ APO_ACCESS: 'edits' }), async (s) => {
    const r = await s.ask({ prompt: 'faça', mode: 'auto' });
    const out = r.content[0].text;
    assert.doesNotMatch(out, /dangerously-skip-permissions/);
    assert.match(out, /"--mode","accept-edits"/);
  });
});

test('ask_gemini: escrita negada no headless vira erro claro, não sucesso vazio', async () => {
  await withAgy(() => ({ APO_ACCESS: 'edits', FAKE_AGY: 'deny' }), async (s) => {
    const r = await s.ask({ prompt: 'edite', mode: 'edit' });
    const out = r.content[0].text;
    assert.equal(r.isError, true);
    assert.match(out, /NAO alterou arquivos/);
    assert.match(out, /modo "auto" não existe nesta conta/);
  });
});

test('ask_gemini: saída vazia com código 0 é falha', async () => {
  await withAgy(() => ({ APO_ACCESS: 'plan', FAKE_AGY: 'empty' }), async (s) => {
    const r = await s.ask({ prompt: 'leia' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /sem nenhuma resposta/);
  });
});

test('ask_gemini: cota esgotada responde LIMITE e as chamadas seguintes nem sobem o agy', async () => {
  await withAgy((dir) => ({ APO_ACCESS: 'plan', FAKE_AGY: 'quota', FAKE_COUNT: path.join(dir, 'count') }), async (s, dir) => {
    const r1 = await s.ask({ prompt: 'leia', peso: 'normal' });
    assert.equal(r1.isError, true);
    assert.match(r1.content[0].text, /LIMITE/);
    assert.match(r1.content[0].text, /NAO chame ask_gemini/);
    assert.match(r1.content[0].text, /Individual quota reached/);
    const r2 = await s.ask({ prompt: 'leia de novo', peso: 'normal' });
    assert.equal(r2.isError, true);
    assert.match(r2.content[0].text, /LIMITE/);
    assert.equal(fs.readFileSync(path.join(dir, 'count'), 'utf8'), 'x', 'o agy não deveria rodar de novo');
  });
});

test('ask_gemini: retoma o agy por opção explícita e abre sessão nova por padrão', async () => {
  await withAgy(() => ({ APO_ACCESS: 'edits', FAKE_AGY: 'json' }), async (s) => {
    const r1 = await s.ask({ prompt: 'leia o projeto' });
    assert.ok(!r1.isError, r1.content[0].text);
    assert.doesNotMatch(r1.content[0].text, /--conversation/);
    assert.match(r1.content[0].text, /"--output-format","json"/);
    const r2 = await s.ask({ prompt: 'e agora o arquivo x', nova_conversa: false });
    assert.match(r2.content[0].text, /"--conversation","conv-1234abcd"/);
    assert.match(r2.content[0].text, /continuei a conversa anterior/);
    const r3 = await s.ask({ prompt: 'assunto novo' });
    assert.doesNotMatch(r3.content[0].text, /--conversation/);
    // modo diferente não mistura conversas
    const r4 = await s.ask({ prompt: 'edite', mode: 'edit' });
    assert.doesNotMatch(r4.content[0].text, /--conversation/);
  });
});

test('ask_gemini: conversa que não reabre recomeça do zero em vez de falhar', async () => {
  await withAgy(() => ({ APO_ACCESS: 'edits', FAKE_AGY: 'json', FAKE_CONV: 'conv-sumiu-0000' }), async (s) => {
    await s.ask({ prompt: 'primeiro' });
    const r = await s.ask({ prompt: 'segundo', nova_conversa: false });
    assert.ok(!r.isError, r.content[0].text);
    assert.doesNotMatch(r.content[0].text, /--conversation/);
  });
});

test('ask_gemini: peso leve escolhe o flash mais barato da lista do agy', async () => {
  await withAgy(() => ({ APO_ACCESS: 'edits', FAKE_AGY: 'json' }), async (s) => {
    const r = await s.ask({ prompt: 'resuma o README', peso: 'leve', effort: 'high' });
    const out = r.content[0].text;
    assert.ok(!r.isError, out);
    assert.match(out, /"--model","gemini-3.8-flash-low"/);
    assert.doesNotMatch(out, /"--effort"/);
    const normal = await s.ask({ prompt: 'desenhe a tela', nova_conversa: true, peso: 'normal' });
    assert.doesNotMatch(normal.content[0].text, /"--model"/);
    // sem peso, leitura (mode plan, o padrão) também vai no leve
    const leitura = await s.ask({ prompt: 'resuma o CHANGELOG', nova_conversa: true });
    assert.match(leitura.content[0].text, /"--model","gemini-3.8-flash-low"/);
  });
});

test('ask_gemini: AGY_SANDBOX_COMMANDS=0 volta a negar o terminal', async () => {
  await withAgy(() => ({ APO_ACCESS: 'edits', APO_CLI_RESTRICT: '1', AGY_SANDBOX_COMMANDS: '0' }), async (s) => {
    const r = await s.ask({ prompt: 'ajuste', mode: 'edit' });
    const out = r.content[0].text;
    const settings = JSON.parse(out.match(/SETTINGS=(.*)/)[1]);
    assert.deepEqual(settings.permissions.deny, ['command(*)']);
    assert.doesNotMatch(out, /"--sandbox"/);
    assert.match(out, /NAO rode comandos/);
  });
});

test('ask_gemini: acesso total com mode auto não usa sandbox (pula as permissões)', async () => {
  await withAgy(() => ({ APO_ACCESS: 'full' }), async (s) => {
    const r = await s.ask({ prompt: 'faça', mode: 'auto' });
    assert.doesNotMatch(r.content[0].text, /"--sandbox"/);
  });
});

test('ask_gemini: acesso total com edição comum (edit/accept-edits) já roda sem as travas, para gravar também fora da pasta do projeto', async () => {
  for (const mode of ['edit', 'accept-edits']) {
    await withAgy(() => ({ APO_ACCESS: 'full' }), async (s) => {
      const r = await s.ask({ prompt: 'faça', mode });
      const out = r.content[0].text;
      assert.ok(!r.isError, out);
      assert.match(out, /--dangerously-skip-permissions/, mode);
      assert.doesNotMatch(out, /"--mode"/, mode);
    });
  }
  // nos outros níveis a edição segue restrita ao projeto
  await withAgy(() => ({ APO_ACCESS: 'edits' }), async (s) => {
    const out = (await s.ask({ prompt: 'faça', mode: 'edit' })).content[0].text;
    assert.doesNotMatch(out, /dangerously-skip-permissions/);
    assert.match(out, /"--mode","accept-edits"/);
  });
});
