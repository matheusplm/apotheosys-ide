'use strict';
// O agy derruba chamadas MCP em 3 min. Com APO_CALL_DEADLINE_S, uma ask_* que passa do prazo
// responde com o código da tarefa e continua rodando; ask_status busca o resultado depois.
// Usa um "claude" falso que demora o tanto de ms pedido no prompt ("demora:2500").
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const BRIDGE = path.join(__dirname, '..', 'mcp', 'claude-bridge.mjs');

function fakeClaude(dir) {
  const script = path.join(dir, 'fake-claude.js');
  fs.writeFileSync(
    script,
    [
      "let input = '';",
      "process.stdin.on('data', (d) => (input += d)).on('end', () => {",
      "  const ms = Number((/demora:(\\d+)/.exec(input) || [])[1] || 0);",
      "  const quota = input.includes('simular-sem-cota');",
      "  const used = input.includes('simular-margem');",
      "  const opus = input.includes('simular-so-opus');",
      "  const bigContext = input.includes('simular-contexto');",
      "  const manySteps = input.includes('simular-passos');",
      "  if (bigContext || manySteps) {",
      "    const event = (id, tool) => JSON.stringify({ type: 'assistant', message: { id, usage: { input_tokens: 1500, cache_read_input_tokens: bigContext ? 119000 : 9000 }, content: [{ type: 'text', text: 'Revisei os arquivos.' }, { type: 'tool_use', id: tool, name: 'Read' }] } }) + '\\n';",
      "    process.stdout.write(event('msg-1', 'tool-1'));",
      "    if (manySteps) process.stdout.write(event('msg-1', 'tool-1') + event('msg-2', 'tool-2'));",
      "  }",
      "  if (used || opus) process.stdout.write(JSON.stringify({type:'rate_limit_event', rate_limit_info:{rateLimitType: opus ? 'seven_day_opus' : 'five_hour', utilization: 0.95, resetsAt: Math.ceil(Date.now()/1000)+600}})+'\\n');",
      "  const scope = (/^Escopo: (.+)$/m.exec(input) || [])[1];",
      "  const children = scope === 'assets' ? ['assets/sprites', 'assets/sounds'] : scope === 'assets/sprites' ? ['assets/sprites/a', 'assets/sprites/b'] : [];",
      "  const report = scope ? JSON.stringify({ resultado: 'Conferido ' + scope, frentes: children.map(s => ({ titulo: s, escopo: s, objetivo: 'Checar referências' })) }) : 'RESUMO: pronto depois de ' + ms;",
      "  setTimeout(() => {",
      "    require('fs').appendFileSync(process.env.FAKE_LOG, 'terminou ' + ms + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'result', result: quota ? 'You have hit your usage limit' : report, session_id: 'sess-bg-00001', is_error: quota }));",
      "  }, ms);",
      "});",
    ].join('\n')
  );
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'claude.cmd');
    fs.writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const sh = path.join(dir, 'claude');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  fs.chmodSync(sh, 0o755);
  return sh;
}

// sessão MCP com várias chamadas no mesmo processo da ponte
function session(env, script = BRIDGE) {
  const child = cp.spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiters = new Map();
  let buf = '';
  let seq = 0;
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const msg = line.trim() ? JSON.parse(line) : null;
      const w = msg && waiters.get(msg.id);
      if (w) {
        waiters.delete(msg.id);
        w(msg);
      }
    }
  });
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => reject(new Error(`sem resposta para ${method}`)), 20000);
      waiters.set(id, (m) => {
        clearTimeout(timer);
        resolve(m);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  return {
    cancelStatusRequest(tarefa) {
      const id = ++seq;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ask_status', arguments: { tarefa } } }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }) + '\n');
    },
    tools: async () => (await rpc('tools/list', {})).result.tools.map((t) => t.name),
    call: async (name, args) => {
      const r = (await rpc('tools/call', { name, arguments: args })).result;
      return { text: r.content[0].text, isError: r.isError };
    },
    close: () => child.kill(),
  };
}

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-bg-'));
  const log = path.join(dir, 'log.txt');
  const events = path.join(dir, 'agents.jsonl');
  fs.writeFileSync(log, '');
  const env = { CLAUDE_PATH: fakeClaude(dir), APO_CWD: dir, APO_ACCESS: 'full', FAKE_LOG: log, APO_CONTEXT_FILE: '', APO_CALL_DEADLINE_S: '5', APO_DELEGATION_EVENTS_FILE: events, APO_AGENT_WRITES_DIR: path.join(dir, 'reservas') };
  return { dir, log, env, events };
}

test('a árvore cruza três níveis e entrega um só relatório', async () => {
  const { dir, env, events } = setup();
  const s = session({ ...env, APO_CALL_DEADLINE_S: '0' });
  try {
    const result = await s.call('ask_claude', { prompt: 'Valide os recursos e ferramentas', cwd: dir, frentes: [
      { titulo: 'Recursos', escopo: 'assets', objetivo: 'Valide as referências' },
      { titulo: 'Ferramentas', escopo: 'tools', objetivo: 'Valide os pontos de entrada' },
    ] });
    assert.equal(result.isError, false);
    assert.match(result.text, /6 frentes · 0 com falha/);
    assert.match(result.text, /1\.1\.1 .*Conferido assets\/sprites\/a/);
    assert.match(result.text, /2 Ferramentas .*Conferido tools/);
    const timeline = fs.readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const root = timeline[0];
    const leaf = timeline.find(e => e.id === root.id + '/1.1.1' && e.status === 'completed');
    assert.equal(leaf.parentJob, root.id + '/1.1');
    assert.equal(timeline.at(-1).status, 'delivered');
    assert.equal(timeline.at(-1).id, root.id);
  } finally {
    s.close();
  }
});

test('a árvore que se desprende mantém as frentes e ask_status recolhe a entrega consolidada', async () => {
  const { dir, env } = setup();
  const s = session(env);
  try {
    const initial = await s.call('ask_claude', { prompt: 'Valide os dois escopos', cwd: dir, frentes: [
      { titulo: 'Dados', escopo: 'dados', objetivo: 'Checar formatos demora:5600' },
      { titulo: 'Ferramentas', escopo: 'tools', objetivo: 'Checar pontos de entrada' },
    ] });
    const handle = /TAREFA EM SEGUNDO PLANO: ([^\]]+)/.exec(initial.text);
    assert.ok(handle, initial.text);
    const result = await s.call('ask_status', { tarefa: handle[1] });
    assert.equal(result.isError, false);
    assert.match(result.text, /Conferido dados/);
    assert.match(result.text, /Conferido tools/);
  } finally {
    s.close();
  }
});

test('uma árvore enfileirada vence no prazo sem deixar agentes aparecerem depois', async () => {
  const { dir, env, events, log } = setup();
  const s = session({ ...env, APO_CALL_DEADLINE_S: '0' });
  try {
    const ocupados = [0, 1, 2].map(() => s.call('ask_claude', { prompt: 'demora:11500', cwd: dir, nova_conversa: true }));
    const result = await s.call('ask_claude', { prompt: 'Revisar o projeto', timeout_seconds: 10, cwd: dir, frentes: [
      { titulo: 'Dados', escopo: 'dados', objetivo: 'Checar formatos' },
      { titulo: 'Ferramentas', escopo: 'tools', objetivo: 'Checar pontos de entrada' },
    ] });
    assert.equal(result.isError, true);
    assert.match(result.text, /2 com falha/);
    assert.match(result.text, /ficou na fila até o prazo/);
    await Promise.all(ocupados);
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /terminou 0/);
    const timeline = fs.readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(timeline.filter(event => event.parentJob && event.status === 'in_progress').length, 0);
  } finally {
    s.close();
  }
});

test('ask_status entrega uma só vez mesmo com consultas simultâneas e canceladas', async () => {
  const { dir, env, events } = setup();
  const timeline = () => fs.readFileSync(events, 'utf8').trim().split('\n').map((event) => JSON.parse(event));
  const s = session(env);
  try {
    assert.ok((await s.tools()).includes('ask_status'));
    // rápida: responde direto, como antes
    const fast = await s.call('ask_claude', { prompt: 'demora:0', cwd: dir, nova_conversa: true });
    assert.match(fast.text, /RESUMO: pronto depois de 0/);

    const t0 = Date.now();
    const slow = await s.call('ask_claude', { prompt: 'demora:9000', cwd: dir, mode: 'edit', nova_conversa: true });
    assert.ok(Date.now() - t0 < 8500, 'a chamada tem que voltar no prazo, não no fim da tarefa');
    assert.equal(slow.isError, false);
    const id = /TAREFA EM SEGUNDO PLANO: (\S+)\]/.exec(slow.text)[1];
    assert.match(slow.text, /NÃO foi interrompido/);
    const started = timeline().filter(e => e.title === 'demora:9000');
    assert.equal(started[0].managed, true);
    assert.equal(started[0].detached, false);
    assert.equal(started.at(-1).detached, true);
    assert.ok(started.every(e => e.status === 'in_progress'));

    s.cancelStatusRequest(id);
    const poll = () => Promise.all([s.call('ask_status', { tarefa: id }), s.call('ask_status', { tarefa: id })]);
    const pollUntil = Date.now() + 20000;
    let replies = await poll();
    while (replies.every(reply => !reply.isError && reply.text.startsWith('[TAREFA AINDA RODANDO:')) && Date.now() < pollUntil) {
      replies = await poll();
    }
    const r = replies.find(reply => !reply.isError);
    assert.ok(r);
    assert.equal(replies.filter(reply => reply.isError).length, 1);
    assert.match(r.text, new RegExp(`^\\[tarefa ${id} terminou em \\d+s\\]`));
    assert.match(r.text, /RESUMO: pronto depois de 9000/);
    const history = timeline().filter(e => e.title === 'demora:9000');
    assert.deepEqual(history.slice(-2).map(e => e.status), ['completed', 'delivered']);
    assert.ok(history[0].deadlineAt > history[0].startedAt);
    assert.equal(new Set(history.map((e) => e.id)).size, 1);
    assert.match(history.at(-2).result, /RESUMO: pronto depois de 9000/);
    // entregue uma vez só
    assert.equal((await s.call('ask_status', { tarefa: id })).isError, true);
  } finally {
    s.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
  }
});

test('duas pontes esperam por uma edição sobreposta e deixam outra área avançar', async () => {
  const { dir, env, events } = setup();
  const { reserveAgentWrites, writeScopes } = await import('../mcp/lib/agent-writes.mjs');
  const owner = await reserveAgentWrites(env.APO_AGENT_WRITES_DIR, writeScopes(dir, ['lib/game']), {
    deadline: Date.now() + 10000, signal: new AbortController().signal, onWait() {},
  });
  assert.ok(owner);
  const editEnv = { ...env, APO_CALL_DEADLINE_S: '0' };
  const first = session(editEnv);
  const second = session(editEnv);
  try {
    const overlap = first.call('ask_claude', { prompt: 'Refatorar controller', cwd: dir, mode: 'edit', arquivos: ['lib/game/controller.dart'], timeout_seconds: 15 });
    const timeline = () => fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
    const waiting = () => timeline().filter(event => event.title === 'Refatorar controller');
    const until = Date.now() + 5000;
    while (!waiting().some(event => /mesmos arquivos/.test(event.activity)) && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(waiting().some(event => /mesmos arquivos/.test(event.activity)));
    const independent = await second.call('ask_claude', { prompt: 'Editar sprites', cwd: dir, mode: 'edit', arquivos: ['assets/sprites'], timeout_seconds: 15 });
    assert.equal(independent.isError, false);
    assert.ok(waiting().every(event => event.status === 'in_progress'));
    owner();
    assert.equal((await overlap).isError, false);
    assert.ok(timeline().some(event => event.title === 'Refatorar controller' && event.status === 'completed'));
  } finally {
    owner();
    first.close();
    second.close();
  }
});

test('a reserva reconhece caminhos reais e recusa escopos que saem do projeto', async () => {
  const { dir } = setup();
  const { writeScopes } = await import('../mcp/lib/agent-writes.mjs');
  const project = path.join(dir, 'project');
  const real = path.join(project, 'lib');
  const other = path.join(dir, 'other');
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(other);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(real, path.join(project, 'alias'), linkType);
  fs.symlinkSync(other, path.join(project, 'outside'), linkType);
  assert.deepEqual(writeScopes(project, ['alias/novo.dart']), writeScopes(project, ['lib/novo.dart']));
  assert.throws(() => writeScopes(project, ['outside/novo.dart']), /dentro de cwd/);
  assert.throws(() => writeScopes(project, ['../other']), /caminhos relativos/);
});

test('a ponte em segundo plano publica a falha de cota mesmo sem solicitarem o resultado', async () => {
  const { dir, env, events } = setup();
  const s = session(env);
  try {
    const pending = await s.call('ask_claude', { prompt: 'simular-sem-cota demora:5300', cwd: dir });
    assert.match(pending.text, /TAREFA EM SEGUNDO PLANO/);
    const deadline = Date.now() + 5000;
    let failure;
    do {
      const lines = fs.readFileSync(events, 'utf8').trim().split('\n');
      failure = lines.map(line => JSON.parse(line)).find(event => event.status === 'failed');
      if (!failure) await new Promise(resolve => setTimeout(resolve, 50));
    } while (!failure && Date.now() < deadline);
    assert.equal(failure?.quota?.key, 'claude');
    assert.equal(failure.workerStarted, true);
    assert.ok(failure.quota.resetAt > Date.now() / 1000);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('Gemini informa a causa e distingue o worktree ausente de um processo que iniciou', async () => {
  const { dir, env, events } = setup();
  const script = path.join(__dirname, '..', 'mcp', 'gemini-agy.mjs');
  const s = session(env, script);
  try {
    const result = await s.call('ask_gemini', { prompt: 'Implemente a API da central de permissões', mode: 'edit', cwd: path.join(dir, 'worktree-ausente') });
    assert.equal(result.isError, true);
    assert.match(result.text, /worktree-ausente.*não existe/);
    const failure = fs.readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(event => event.status === 'failed');
    assert.equal(failure?.workerStarted, false);
    assert.match(failure.result, /worktree-ausente.*não existe/);
    assert.equal(failure.recovery.failureCode, 'APO_WORKTREE_MISSING');
    assert.equal(failure.recovery.cwd, path.join(dir, 'worktree-ausente'));
    assert.equal(failure.recovery.goal, 'Implemente a API da central de permissões');
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('ponte Claude encerra o agente na margem em tempo real e poupa chamadas seguintes', async () => {
  const { dir, log, env, events } = setup();
  const s = session({ ...env, APO_QUOTA_THRESHOLD: '0.95' });
  try {
    const available = await s.call('ask_claude', { prompt: 'simular-so-opus demora:5', cwd: dir });
    assert.match(available.text, /RESUMO: pronto/);
    const protectedJob = await s.call('ask_claude', { prompt: 'simular-margem demora:8000', cwd: dir, nova_conversa: true });
    assert.match(protectedJob.text, /95% da janela de 5h/);
    const next = await s.call('ask_claude', { prompt: 'trabalho seguinte demora:10', cwd: dir });
    assert.match(next.text, /95% da janela de 5h/);
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /terminou (10|8000)\b/);
    const failure = fs.readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line)).find(event => event.quota?.protection);
    assert.equal(failure?.quota?.key, 'claude');
    assert.ok(failure?.quota?.resetAt > Date.now() / 1000);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('a ponte Claude interrompe o contexto excessivo, registra o que foi gasto e mantém a conta disponível', async (t) => {
  const { dir, log, env, events } = setup();
  const usage = path.join(dir, 'usage.jsonl');
  const s = session({ ...env, APO_AGENT_CTX: '120000', APO_CALL_DEADLINE_S: '0', APO_USAGE_FILE: usage });
  t.after(() => {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const stopped = await s.call('ask_claude', { prompt: 'simular-contexto demora:8000', cwd: dir });
  assert.equal(stopped.isError, true);
  assert.match(stopped.text, /120\.500 tokens de contexto/);
  assert.match(stopped.text, /Revisei os arquivos/);
  assert.match((await s.call('ask_claude', { prompt: 'demora:5', cwd: dir })).text, /RESUMO: pronto/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /terminou 8000/);
  const [record] = fs.readFileSync(usage, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(record.input, 1500);
  assert.equal(record.cacheRead, 119000);
  assert.equal(record.costUsd, null);
  const failure = fs.readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse).find(event => event.status === 'failed');
  assert.equal(failure.recovery.failureCode, 'APO_AGENT_BUDGET');
  assert.equal(failure.quota, undefined);
});

test('a ponte Claude conta chamadas distintas e respeita o limite configurado', async (t) => {
  const { dir, log, env } = setup();
  const usage = path.join(dir, 'usage.jsonl');
  const s = session({ ...env, APO_AGENT_STEPS: '2', APO_AGENT_CTX: '0', APO_CALL_DEADLINE_S: '0', APO_USAGE_FILE: usage });
  t.after(() => {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const stopped = await s.call('ask_claude', { prompt: 'simular-passos demora:8000', cwd: dir });
  assert.equal(stopped.isError, true);
  assert.match(stopped.text, /2 chamadas de ferramenta/);
  assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /terminou 8000/);
  const [record] = fs.readFileSync(usage, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(record.input, 3000);
  assert.equal(record.cacheRead, 18000);
});

test('o orçamento do turno encerra as frentes de outras pontes sem travar o pedido seguinte', async (t) => {
  const { dir, log, env, events } = setup();
  const context = path.join(dir, 'context.json');
  const budgetFile = context + '.budget';
  const startTurn = (id, offset = 0) => fs.writeFileSync(context, JSON.stringify({ id: 'chat', entries: [], budget: { id, limit: 20000, offset } }));
  startTurn('first');
  const shared = { ...env, APO_CONTEXT_FILE: context, APO_CALL_DEADLINE_S: '0', APO_AGENT_STEPS: '0', APO_AGENT_CTX: '0' };
  const first = session(shared);
  const second = session(shared);
  t.after(() => {
    first.close();
    second.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  const timeline = () => fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const waiting = first.call('ask_claude', { prompt: 'demora:12000', cwd: dir });
  const until = Date.now() + 5000;
  while (!timeline().some(e => e.title === 'demora:12000' && e.activity === 'Claude trabalhando') && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.ok(timeline().some(e => e.title === 'demora:12000' && e.activity === 'Claude trabalhando'));
  const results = await Promise.all([waiting, second.call('ask_claude', { prompt: 'simular-passos demora:8000', cwd: dir })]);
  for (const result of results) {
    assert.equal(result.isError, true);
    assert.match(result.text, /orçamento deste turno/);
  }
  assert.match((await first.call('ask_claude', { prompt: 'demora:7', cwd: dir })).text, /orçamento deste turno/);
  const usage = fs.readFileSync(budgetFile, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(usage.map(record => record.tokens), [10500, 10500]);
  assert.ok(timeline().filter(e => e.status === 'failed').every(e => e.recovery.failureCode === 'APO_TURN_BUDGET' && !e.quota));
  startTurn('second', fs.statSync(budgetFile).size);
  assert.match((await second.call('ask_claude', { prompt: 'demora:5', cwd: dir })).text, /RESUMO: pronto/);
  assert.equal(fs.readFileSync(log, 'utf8').trim(), 'terminou 5');
});

test('ask_status cancela a edição e a entrega síncrona também fecha a telemetria', async () => {
  const { dir, log, env, events } = setup();
  const s = session(env);
  try {
    const slow = await s.call('ask_claude', { prompt: 'demora:11000', cwd: dir, mode: 'edit', nova_conversa: true });
    const id = /TAREFA EM SEGUNDO PLANO: (\S+)\]/.exec(slow.text)[1];
    assert.match((await s.call('ask_status', {})).text, new RegExp(`${id} · ask_claude · rodando há`));
    assert.match((await s.call('ask_status', { tarefa: id, cancelar: true })).text, /cancelada/);
    await new Promise((ok) => setTimeout(ok, 7000));
    assert.doesNotMatch(fs.readFileSync(log, 'utf8'), /terminou 11000/);
  } finally {
    s.close();
  }
  const plain = session({ ...env, APO_CALL_DEADLINE_S: '' });
  try {
    assert.ok(!(await plain.tools()).includes('ask_status'));
    const r = await plain.call('ask_claude', { prompt: 'demora:1500', cwd: dir, mode: 'edit', nova_conversa: true });
    assert.match(r.text, /RESUMO: pronto depois de 1500/);
    const timeline = fs.readFileSync(events, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const sync = timeline.filter(e => e.title === 'demora:1500');
    assert.equal(sync[0].managed, true);
    assert.ok(sync.every(e => !e.detached));
    assert.deepEqual(sync.slice(-2).map(e => e.status), ['completed', 'delivered']);
    assert.ok(timeline.some(e => e.title === 'demora:11000' && e.status === 'cancelled'));
  } finally {
    plain.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
  }
});
