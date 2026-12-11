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
      "  setTimeout(() => {",
      "    require('fs').appendFileSync(process.env.FAKE_LOG, 'terminou ' + ms + '\\n');",
      "    process.stdout.write(JSON.stringify({ type: 'result', result: quota ? 'You have hit your usage limit' : 'RESUMO: pronto depois de ' + ms, session_id: 'sess-bg-00001', is_error: quota }));",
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
function session(env) {
  const child = cp.spawn(process.execPath, [BRIDGE], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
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
  const env = { CLAUDE_PATH: fakeClaude(dir), APO_CWD: dir, APO_ACCESS: 'full', FAKE_LOG: log, APO_CONTEXT_FILE: '', APO_CALL_DEADLINE_S: '5', APO_DELEGATION_EVENTS_FILE: events };
  return { dir, log, env, events };
}

test('ask_*: passou do prazo de quem chama, segue em segundo plano e ask_status entrega o resultado', async () => {
  const { dir, env, events } = setup();
  const timeline = () => fs.readFileSync(events, 'utf8').trim().split('\n').map((event) => JSON.parse(event));
  const s = session(env);
  try {
    assert.ok((await s.tools()).includes('ask_status'));
    // rápida: responde direto, como antes
    const fast = await s.call('ask_claude', { prompt: 'demora:0', cwd: dir, nova_conversa: true });
    assert.match(fast.text, /RESUMO: pronto depois de 0/);

    const t0 = Date.now();
    const slow = await s.call('ask_claude', { prompt: 'demora:9000', cwd: dir, nova_conversa: true });
    assert.ok(Date.now() - t0 < 8500, 'a chamada tem que voltar no prazo, não no fim da tarefa');
    assert.equal(slow.isError, false);
    const id = /TAREFA EM SEGUNDO PLANO: (\S+)\]/.exec(slow.text)[1];
    assert.match(slow.text, /NÃO foi interrompido/);
    assert.deepEqual(timeline().map((e) => e.status), ['in_progress']);

    let r;
    for (let i = 0; i < 10; i++) {
      r = await s.call('ask_status', { tarefa: id });
      if (!/AINDA RODANDO/.test(r.text)) break;
    }
    assert.match(r.text, new RegExp(`^\\[tarefa ${id} terminou em \\d+s\\]`));
    assert.match(r.text, /RESUMO: pronto depois de 9000/);
    const history = timeline();
    assert.deepEqual(history.map((e) => e.status), ['in_progress', 'completed', 'delivered']);
    assert.ok(history[0].deadlineAt > history[0].startedAt);
    assert.equal(new Set(history.map((e) => e.id)).size, 1);
    assert.match(history[1].result, /RESUMO: pronto depois de 9000/);
    // entregue uma vez só
    assert.equal((await s.call('ask_status', { tarefa: id })).isError, true);
  } finally {
    s.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
  }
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
    assert.ok(failure.quota.resetAt > Date.now() / 1000);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test('ask_status cancelar interrompe o agente; sem o prazo configurado nada muda', async () => {
  const { dir, log, env } = setup();
  const s = session(env);
  try {
    const slow = await s.call('ask_claude', { prompt: 'demora:11000', cwd: dir, nova_conversa: true });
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
    const r = await plain.call('ask_claude', { prompt: 'demora:1500', cwd: dir, nova_conversa: true });
    assert.match(r.text, /RESUMO: pronto depois de 1500/);
  } finally {
    plain.close();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {}
  }
});
