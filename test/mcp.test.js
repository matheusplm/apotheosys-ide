'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const proc = require('../lib/proc');
const { WorktreeManager } = require('../worktrees');

const ROOT = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fixtures', 'fake-cli.js');

function fakeCmd(dir) {
  if (process.platform === 'win32') {
    const shim = path.join(dir, 'fake.cmd');
    fs.writeFileSync(shim, `@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\fake-cli.js" %*\r\n`);
    fs.copyFileSync(FAKE, path.join(dir, 'fake-cli.js'));
    return shim;
  }
  const sh = path.join(dir, 'fake');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`, { mode: 0o755 });
  return sh;
}

function start(file, env) {
  const child = cp.spawn(process.execPath, [path.join(ROOT, 'mcp', file)], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  const waiters = new Map();
  const notes = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      } else notes.push(msg);
    }
  });
  let seq = 0;
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++seq;
      waiters.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const raw = (line) => child.stdin.write(line + '\n');
  return { child, request, raw, notes, nextId: () => seq + 1 };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('retry e escalada de uma delegação compartilham o prazo da execução inicial', async () => {
  const { delegationTimeLeft } = await import('../mcp/lib/server.mjs');
  const ctx = {};
  const original = delegationTimeLeft(ctx, 10);
  const fastRetry = delegationTimeLeft(ctx, 6000);
  assert.ok(original() <= 10000);
  assert.ok(fastRetry() <= 10000);
  ctx.delegationDeadline = Date.now() - 1;
  assert.equal(delegationTimeLeft(ctx, 6000)(), 0);
});

test('servidor responde initialize, tools/list e erros de protocolo', async () => {
  const s = start('claude-bridge.mjs', { CLAUDE_PATH: 'nao-existe' });
  const init = await s.request('initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.result.serverInfo.name, 'claude-bridge');
  const list = await s.request('tools/list');
  assert.equal(list.result.tools[0].name, 'ask_claude');
  s.raw('isto não é json');
  s.raw('[1,2]');
  s.raw('null');
  // o servidor responde em ordem: quando a próxima requisição volta, as linhas inválidas já foram
  // tratadas (antes era uma espera fixa de 100 ms, que falha em máquina lenta de CI)
  const unknown = await s.request('tools/call', { name: 'outra', arguments: {} });
  assert.equal(unknown.error.code, -32602);
  assert.ok(s.notes.some((n) => n.error && n.error.code === -32700));
  assert.ok(s.notes.some((n) => n.error && n.error.code === -32600));
  const nope = await s.request('metodo/qualquer');
  assert.equal(nope.error.code, -32601);
  s.child.kill();
});

test('bridge valida cwd, model e manda o prompt por stdin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-mcp-'));
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
  const s = start('claude-bridge.mjs', { CLAUDE_PATH: fakeCmd(dir), APO_CWD: dir, APO_ACCESS: 'edits' });
  const outside = await s.request('tools/call', { name: 'ask_claude', arguments: { prompt: 'x', cwd: os.homedir() } });
  assert.ok(outside.result.isError);
  assert.match(outside.result.content[0].text, /fora do projeto/);
  const badModel = await s.request('tools/call', { name: 'ask_claude', arguments: { prompt: 'x', model: '--dangerously-skip-permissions' } });
  assert.ok(badModel.result.isError);
  const ok = await s.request('tools/call', { name: 'ask_claude', arguments: { prompt: 'olá & echo INJ "aspas"', mode: 'edit' } });
  assert.ok(!ok.result.isError, ok.result.content[0].text);
  const out = ok.result.content[0].text;
  assert.match(out, /INPUT=olá & echo INJ "aspas"/);
  assert.match(out, /Ambiente detectado na máquina/);
  assert.match(out, /acceptEdits/);
  assert.doesNotMatch(out, /^INJ$/m);
  s.child.kill();
});

test('inventário está disponível em modo de leitura e respeita as pastas liberadas', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-env-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projeto');
  const other = path.join(root, 'outra pasta');
  fs.mkdirSync(path.join(project, 'scripts'), { recursive: true });
  fs.mkdirSync(other);
  const s = start('apotheosys-server.mjs', { APO_CWD: project, APO_STORAGE: project, APO_ACCESS: 'plan', APO_ADD_DIRS: '', APO_TOOLSET: 'core' });
  t.after(() => s.child.kill());
  const list = await s.request('tools/list');
  assert.ok(list.result.tools.some(tool => tool.name === 'project_environment'));
  const result = await s.request('tools/call', { name: 'project_environment', arguments: { cwd: 'scripts', commands: [], pythonPackages: [] } });
  assert.equal(JSON.parse(result.result.content[0].text).cwd, path.join(project, 'scripts'));
  const denied = await s.request('tools/call', { name: 'project_environment', arguments: { cwd: other } });
  assert.ok(denied.result.isError);
  assert.match(denied.result.content[0].text, /fora do projeto/);
});

test('acesso "plan" rebaixa edição para leitura', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-mcp-'));
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
  const s = start('codex-bridge.mjs', { CODEX_PATH: fakeCmd(dir), APO_CWD: dir, APO_ACCESS: 'plan' });
  const r = await s.request('tools/call', { name: 'ask_gpt', arguments: { prompt: 'edite', mode: 'edit' } });
  const out = r.result.content[0].text;
  assert.match(out, /read-only/);
  assert.match(out, /não liberou edição/);
  s.child.kill();
});

test('cancelamento mata o processo filho', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-mcp-'));
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
  const pidFile = path.join(dir, 'pid');
  const s = start('claude-bridge.mjs', { CLAUDE_PATH: fakeCmd(dir), APO_CWD: dir, FAKE_MODE: 'sleep', FAKE_PIDFILE: pidFile });
  const id = s.nextId();
  const pending = s.request('tools/call', { name: 'ask_claude', arguments: { prompt: 'demora' } });
  for (let i = 0; i < 150 && !fs.existsSync(pidFile); i++) await wait(100);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(alive(pid));
  s.raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }));
  for (let i = 0; i < 80 && alive(pid); i++) await wait(100);
  assert.ok(!alive(pid), 'o filho continuou vivo');
  const race = await Promise.race([pending.then(() => 'respondeu'), wait(300).then(() => 'quieto')]);
  assert.equal(race, 'quieto');
  s.child.kill();
});

test('fechar o stdin encerra os filhos', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-mcp-'));
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
  const pidFile = path.join(dir, 'pid');
  const s = start('codex-bridge.mjs', { CODEX_PATH: fakeCmd(dir), APO_CWD: dir, FAKE_MODE: 'sleep', FAKE_PIDFILE: pidFile });
  s.request('tools/call', { name: 'ask_gpt', arguments: { prompt: 'demora' } });
  for (let i = 0; i < 150 && !fs.existsSync(pidFile); i++) await wait(100);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  s.child.stdin.end();
  for (let i = 0; i < 80 && alive(pid); i++) await wait(100);
  assert.ok(!alive(pid), 'o filho ficou órfão');
});

test('servidor do Apotheosys respeita as chaves e cria ferramentas', async (t) => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-st-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-cwd-'));
  const off = start('apotheosys-server.mjs', { APO_STORAGE: storage, APO_CWD: cwd, APO_MEMORY: '0', APO_SKILLS: '0', APO_SELF: '0' });
  t.after(() => off.child.kill());
  const l0 = await off.request('tools/list');
  assert.deepEqual(l0.result.tools.map(tool => tool.name), ['project_environment']);
  const blocked = await off.request('tools/call', { name: 'memory_save', arguments: { text: 'x', tags: ['a'], scope: 'global' } });
  assert.ok(blocked.error);
  off.child.kill();

  const on = start('apotheosys-server.mjs', { APO_STORAGE: storage, APO_CWD: cwd, APO_ACCESS: 'auto' });
  const names = (await on.request('tools/list')).result.tools.map((t) => t.name);
  ['memory_search', 'memory_save', 'skill_load', 'skill_save', 'rule_add', 'tool_create', 'tool_run', 'mcp_add', 'self_inventory'].forEach((n) => assert.ok(names.includes(n), n));
  const saved = await on.request('tools/call', { name: 'memory_save', arguments: { text: 'O projeto usa pnpm', tags: ['pnpm'], scope: 'project', type: 'comando' } });
  assert.match(saved.result.content[0].text, /guardada/);
  const found = await on.request('tools/call', { name: 'memory_search', arguments: { query: 'pnpm' } });
  assert.match(found.result.content[0].text, /pnpm/);
  const created = await on.request('tools/call', {
    name: 'tool_create',
    arguments: { name: 'soma', description: 'soma a e b', scope: 'project', code: 'export default async function (args, ctx) { return { total: args.a + args.b, cwd: ctx.cwd.length > 0 }; }' },
  });
  assert.match(created.result.content[0].text, /aprovada/);
  const ran = await on.request('tools/call', { name: 'tool_run', arguments: { name: 'soma', args: { a: 2, b: 3 } } });
  assert.ok(!ran.result.isError, ran.result.content[0].text);
  assert.match(ran.result.content[0].text, /"total": 5/);
  const inv = await on.request('tools/call', { name: 'self_inventory', arguments: {} });
  assert.match(inv.result.content[0].text, /soma/);
  on.child.kill();

  const ask = start('apotheosys-server.mjs', { APO_STORAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'apo-st-')), APO_CWD: cwd, APO_ACCESS: 'edits' });
  const pending = await ask.request('tools/call', { name: 'tool_run', arguments: { name: 'soma', args: { a: 1, b: 1 } } });
  assert.ok(pending.result.isError);
  assert.match(pending.result.content[0].text, /aprovação/);
  ask.child.kill();

  const plan = start('apotheosys-server.mjs', { APO_STORAGE: storage, APO_CWD: cwd, APO_ACCESS: 'plan' });
  const planNames = (await plan.request('tools/list')).result.tools.map((t) => t.name);
  assert.ok(!planNames.includes('tool_create'));
  plan.child.kill();
});

test('gemini-agy com APO_ACCESS edits repassa --mode accept-edits para mode edit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-mcp-gem-'));
  let s = null;
  try {
    if (process.platform === 'win32') fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
    s = start('gemini-agy.mjs', { AGY_PATH: fakeCmd(dir), APO_CWD: dir, APO_ACCESS: 'edits' });
    const res = await s.request('tools/call', { name: 'ask_gemini', arguments: { prompt: 'ajuste o botao', mode: 'edit' } });
    assert.ok(!res.result.isError, res.result.content[0].text);
    const out = res.result.content[0].text;
    assert.doesNotMatch(out, /Rodei em modo plan/);
    assert.match(out, /"--mode","accept-edits"/);
    assert.doesNotMatch(out, /"--mode","plan"/);
  } finally {
    if (s) {
      s.child.kill();
      await new Promise((r) => s.child.once('close', r));
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
});

test('apotheosys-server expoe e executa worktree_create, worktree_list e worktree_diff em repo git', async () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-st-wt-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-repo-wt-'));
  let s = null;
  let createdId = null;
  try {
    const runGit = async (args) => {
      const r = await proc.run('git', args, { cwd: repoDir, timeoutMs: 10000 });
      assert.equal(r.code, 0, `git ${args.join(' ')} falhou: ${r.err || r.out}`);
    };
    await runGit(['init']);
    await runGit(['config', 'core.autocrlf', 'false']);
    await runGit(['config', 'user.name', 'Teste']);
    await runGit(['config', 'user.email', 'teste@local']);
    fs.writeFileSync(path.join(repoDir, 'app.txt'), 'linha inicial\n');
    await runGit(['add', '-A']);
    await runGit(['commit', '-m', 'inicial']);

    s = start('apotheosys-server.mjs', { APO_STORAGE: storage, APO_CWD: repoDir, APO_ACCESS: 'auto' });
    const listTools = (await s.request('tools/list')).result.tools.map((t) => t.name);
    for (const name of ['worktree_create', 'worktree_list', 'worktree_diff']) {
      assert.ok(listTools.includes(name), `faltou tool ${name}`);
    }

    const createdRes = await s.request('tools/call', { name: 'worktree_create', arguments: { name: 'agente-mcp' } });
    assert.ok(!createdRes.result.isError, createdRes.result.content[0].text);
    const created = JSON.parse(createdRes.result.content[0].text);
    createdId = created.id;
    assert.ok(created.id.startsWith('apo-wt-agente-mcp-'));
    assert.ok(fs.existsSync(created.dir));

    fs.writeFileSync(path.join(created.dir, 'app.txt'), 'linha inicial\nlinha adicionada no mcp\n');

    const wtListRes = await s.request('tools/call', { name: 'worktree_list', arguments: {} });
    assert.ok(!wtListRes.result.isError, wtListRes.result.content[0].text);
    const wtListText = wtListRes.result.content[0].text;
    assert.ok(wtListText.includes(created.id));
    assert.match(wtListText, /1 arquivo\(s\) alterado\(s\)/);

    const wtDiffRes = await s.request('tools/call', { name: 'worktree_diff', arguments: { id: created.id } });
    assert.ok(!wtDiffRes.result.isError, wtDiffRes.result.content[0].text);
    const wtDiffText = wtDiffRes.result.content[0].text;
    assert.ok(wtDiffText.includes('app.txt'));
    assert.match(wtDiffText, /\+linha adicionada no mcp/);
  } finally {
    if (s) {
      s.child.kill();
      await new Promise((r) => s.child.once('close', r));
    }
    if (createdId) {
      await new WorktreeManager(repoDir).discard(createdId).catch(() => {});
    }
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('ask_claude só retoma a sessão com pedido explícito e recomeça se ela sumiu', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-mcp-'));
  if (process.platform === 'win32') fs.copyFileSync(process.execPath, path.join(dir, 'node.exe'));
  const s = start('claude-bridge.mjs', { CLAUDE_PATH: fakeCmd(dir), APO_CWD: dir, APO_ACCESS: 'edits', FAKE_MODE: 'claudejson' });
  const call = (args) => s.request('tools/call', { name: 'ask_claude', arguments: args }).then((r) => r.result);
  const r1 = await call({ prompt: 'leia' });
  assert.ok(!r1.isError, r1.content[0].text);
  assert.doesNotMatch(r1.content[0].text, /--resume/);
  assert.doesNotMatch(r1.content[0].text, /no-session-persistence/);
  const r2 = await call({ prompt: 'agora edite', nova_conversa: false });
  assert.match(r2.content[0].text, /"--resume","sess-abcdef12"/);
  assert.match(r2.content[0].text, /continuei a sessão anterior/);
  const r3 = await call({ prompt: 'outra coisa' });
  assert.doesNotMatch(r3.content[0].text, /--resume/);
  const r4 = await call({ prompt: 'com opus', model: 'opus' });
  assert.doesNotMatch(r4.content[0].text, /--resume/);
  s.child.kill();

  const s2 = start('claude-bridge.mjs', { CLAUDE_PATH: fakeCmd(dir), APO_CWD: dir, APO_ACCESS: 'edits', FAKE_MODE: 'claudejson', FAKE_SESSION: 'sess-sumiu-00' });
  await s2.request('tools/call', { name: 'ask_claude', arguments: { prompt: 'primeiro' } });
  const again = (await s2.request('tools/call', { name: 'ask_claude', arguments: { prompt: 'segundo', nova_conversa: false } })).result;
  assert.ok(!again.isError, again.content[0].text);
  assert.doesNotMatch(again.content[0].text, /--resume/);
  s2.child.kill();
});

test('pasta fora do projeto: acesso total aceita (ex.: projeto irmão); nos outros níveis recusa dizendo como liberar', async () => {
  const { resolveCwd } = await import('../mcp/lib/server.mjs');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-irmao-'));
  const jogo1 = path.join(base, 'Jogo 1');
  const jogo2 = path.join(base, 'Jogo 2');
  fs.mkdirSync(jogo1);
  fs.mkdirSync(jogo2);
  const saved = { cwd: process.env.APO_CWD, access: process.env.APO_ACCESS, dirs: process.env.APO_ADD_DIRS };
  try {
    process.env.APO_CWD = jogo1;
    delete process.env.APO_ADD_DIRS;
    process.env.APO_ACCESS = 'edits';
    assert.throws(() => resolveCwd(jogo2), /fora do projeto[\s\S]*Adicionar pasta[\s\S]*Avise o usuário/);
    const relativeWorktree = path.join(jogo1, 'worktree');
    fs.mkdirSync(relativeWorktree);
    assert.equal(resolveCwd('worktree'), relativeWorktree);
    assert.throws(() => resolveCwd('~'), { code: 'APO_WORKTREE_DENIED' });
    process.env.APO_ADD_DIRS = jogo2;
    assert.equal(resolveCwd(jogo2), path.resolve(jogo2));
    delete process.env.APO_ADD_DIRS;
    process.env.APO_ACCESS = 'full';
    assert.equal(resolveCwd(jogo2), path.resolve(jogo2));
    assert.equal(resolveCwd('~'), os.homedir());
    assert.throws(() => resolveCwd(path.join(base, 'nao-existe')), /não existe/);
  } finally {
    for (const [k, v] of [['APO_CWD', saved.cwd], ['APO_ACCESS', saved.access], ['APO_ADD_DIRS', saved.dirs]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('ponte: agente que terminou mas deixou um processo filho segurando a saída não prende a chamada até o tempo limite', async () => {
  const { runChild } = await import('../mcp/lib/server.mjs');
  // o "agente" imprime o resultado, deixa um neto vivo com a mesma saída e sai
  const script =
    "const { spawn } = require('child_process');" +
    "const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit', detached: true }); c.unref();" +
    "console.log('RESULTADO pid=' + c.pid); setTimeout(() => process.exit(0), 200);";
  const t0 = Date.now();
  const r = await runChild(process.execPath, ['-e', script], { timeoutMs: 25000 });
  const pid = Number((r.out.match(/pid=(\d+)/) || [])[1]);
  try { if (pid) process.kill(pid); } catch {}
  assert.match(r.out, /RESULTADO/);
  assert.equal(r.code, 0);
  assert.ok(!r.timedOut, 'não pode esperar o tempo limite');
  assert.ok(Date.now() - t0 < 10000, `demorou ${Date.now() - t0} ms`);
});
