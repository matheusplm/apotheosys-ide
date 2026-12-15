'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const cp = require('child_process');
const { PROVIDERS } = require('../providers');
const { CodexEngine, buildCodexArgs } = require('../engines/codex');
const { modelsFromChoices } = require('../engines/unified');
const { failureHint } = require('../lib/codex-policy');
const { normalizeText } = require('../lib/workspace-paths');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-native-'));
  fs.copyFileSync(path.join(__dirname, 'fixtures', 'fake-codex.js'), path.join(dir, 'fake-codex.js'));
  const exe = path.join(dir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  fs.writeFileSync(exe, process.platform === 'win32' ? '@echo off\r\nnode "%~dp0\\fake-codex.js" %*\r\n' : `#!/bin/sh\nexec "${process.execPath}" "${dir}/fake-codex.js" "$@"\n`, { mode: 0o755 });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { dir, exe };
}

test('engine GPT direto repassa os agentes nativos e preserva recibo único de uso', async t => {
  const { dir, exe } = fixture(t), updates = [];
  const engine = new CodexEngine({ exe, cwd: dir, env: { FAKE_CODEX_AGENTS: '1' }, log: () => {}, onUpdate: u => updates.push(u), onExit: () => {} });
  t.after(() => engine.dispose());
  const result = await engine.prompt([{ type: 'text', text: 'divida as duas tarefas' }]);
  const native = updates.filter(u => u.sessionUpdate === 'codex_agents');
  assert.ok(native.some(u => u.list[0].id === 'child-alpha' && u.list[0].status === 'completed'));
  assert.ok(native.some(u => u.list[0].id === 'child-beta' && u.list[0].status === 'failed'));
  assert.equal(result.usage.input + result.usage.cacheRead + result.usage.output, 110);
});

test('saída não zero sem turn.failed marca subagentes pendentes como falha', async t => {
  const {dir,exe}=fixture(t),updates=[];
  const engine=new CodexEngine({exe,cwd:dir,env:{FAKE_CODEX_AGENTS:'1',FAKE_CODEX_EXIT:'1'},log:()=>{},onUpdate:u=>updates.push(u),onExit:()=>{}});
  t.after(()=>engine.dispose());await assert.rejects(engine.prompt([{type:'text',text:'verifique'}]),/código 7/);
  const last=new Map(updates.filter(u=>u.sessionUpdate==='codex_agents').flatMap(u=>u.list.map(n=>[n.id,n])));
  assert.equal(last.get('child-alpha').status,'failed');assert.equal(last.get('child-beta').status,'failed');
});

test('cancelamento solicitado continua interrompendo subagentes sem marcar falha', {timeout:15000}, async t => {
  const {dir,exe}=fixture(t),updates=[];
  const started = new Set();
  const engine=new CodexEngine({exe,cwd:dir,env:{FAKE_CODEX_AGENTS:'1',FAKE_CODEX_PENDING:'1'},log:()=>{},onUpdate:u=>{
    updates.push(u);
    if (u.sessionUpdate !== 'codex_agents') return;
    const bothStarted = started.has('child-alpha') && started.has('child-beta');
    for (const node of u.list) if (node.status === 'in_progress') started.add(node.id);
    if (!bothStarted && started.has('child-alpha') && started.has('child-beta')) setImmediate(() => engine.cancel());
  },onExit:()=>{}});
  t.after(()=>engine.dispose());const result=await engine.prompt([{type:'text',text:'verifique'}]);
  assert.equal(result.stopReason,'cancelled');
  const last=new Map(updates.filter(u=>u.sessionUpdate==='codex_agents').flatMap(u=>u.list.map(n=>[n.id,n])));
  assert.equal(last.get('child-alpha').status,'cancelled');assert.equal(last.get('child-beta').status,'cancelled');
});

test('ponte transmite a árvore separada dos recibos e não retoma a mesma thread em paralelo', async t => {
  const { dir, exe } = fixture(t);
  const events = path.join(dir, 'agents.jsonl'), usage = path.join(dir, 'usage.jsonl'), log = path.join(dir, 'calls.jsonl');
  const child = cp.spawn(process.execPath, [path.join(__dirname, '..', 'mcp', 'codex-bridge.mjs')], { env: { ...process.env, CODEX_PATH: exe,
    APO_CWD: dir, APO_ACCESS: 'auto', APO_AGENT_EVENTS_FILE: events, APO_USAGE_FILE: usage,
    FAKE_CODEX_AGENTS: '1', FAKE_CODEX_DELAY: '100', FAKE_CODEX_LOG: log,
  } });
  t.after(() => child.kill());
  let buffer = '', seq = 0;
  const pending = new Map();
  child.stdout.on('data', data => {
    buffer += data;
    let i;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const r = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
      const done = pending.get(r.id); if (done) { pending.delete(r.id); done(r); }
    }
  });
  const call = (resume = false) => new Promise(resolve => {
    const id = ++seq; pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ask_gpt', arguments: { prompt: 'Implemente as partes independentes.', mode: 'plan', com_contexto: false, escalar: false, ...(resume ? { nova_conversa: false } : {}) } } }) + '\n');
  });
  assert.equal((await call()).result.isError, false);
  const replies = await Promise.all([call(true), call(true)]);
  assert.ok(replies.every(r => !r.result.isError));
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter(c => c.args.includes('resume')).length, 1);
  const receipts = fs.readFileSync(usage, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(receipts.length, 3);
  const telemetry = fs.readFileSync(events, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(telemetry.some(u => u.list.some(s => s.id === 'child-alpha' && s.status === 'completed')));
  assert.ok(telemetry.some(u => u.list.some(s => s.id === 'child-beta' && s.status === 'failed')));
  assert.ok(telemetry.every(u => u.sessionUpdate === 'codex_agents' && u.promptKey));
});

test('catálogo nativo lista famílias e esforços da conta sem adaptador ACP', async t => {
  const { exe } = fixture(t);
  const p = await PROVIDERS.gpt.detect(exe, {});
  assert.equal(p.status, 'connected');
  assert.equal(p.native, true);
  assert.equal(p.models.length, 3);
  assert.deepEqual(p.models[0].efforts, ['low', 'high', 'ultra']);
  assert.equal(p.models[0].defaultEffort, 'low');
  const tiers = modelsFromChoices(p.models).codex;
  assert.equal(tiers.rapido.model, 'gpt-6-luna');
  assert.equal(tiers.construcao.model, 'gpt-6.2-sol');
  assert.equal(tiers.critico.model, 'gpt-6.2-astra');
});

test('GPT envia imagem real, retoma thread e remove o anexo temporário', async t => {
  const { dir, exe } = fixture(t);
  const log = path.join(dir, 'calls.jsonl');
  const engine = new CodexEngine({ exe, cwd: dir, mode: 'auto', autonomy: 'auto', model: 'gpt-6.2-sol', effort: 'max', env: { FAKE_CODEX_LOG: log }, log: () => {}, onUpdate: () => {}, onExit: () => {} });
  t.after(() => engine.dispose());
  await engine.prompt([{ type: 'text', text: 'analise o anexo' }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }]);
  await engine.setModel('gpt-6-luna');
  await engine.setConfig('effort', 'low');
  await engine.prompt([{ type: 'text', text: 'continue' }]);
  const [first, second] = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(first.imageExists, [true]);
  assert.equal(fs.existsSync(first.images[0]), false);
  assert.equal(second.args[second.args.indexOf('resume') + 1], 'fake-thread-12345678');
  assert.ok(second.args.indexOf('approvals_reviewer="auto_review"') > second.args.indexOf('resume'));
  assert.ok(first.args.includes('model_reasoning_effort="max"'));
  assert.ok(second.args.includes('model_reasoning_effort="low"'));
  assert.equal(second.args[second.args.indexOf('-m') + 1], 'gpt-6-luna');
});

test('planejamento nunca solicita aprovação, inclusive ao retomar sessão automática', () => {
  const { args } = buildCodexArgs({ mode: 'auto', autonomy: 'planejar', resume: 'saved-thread' });
  assert.ok(args.includes('sandbox_mode="read-only"'));
  assert.ok(args.includes('approval_policy="never"'));
  assert.ok(!args.includes('approvals_reviewer="auto_review"'));
  assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.match(failureHint('authorization: approval request failed'), /Falha de aprovação/);
  assert.match(failureHint('Your access token could not be refreshed. Please log out and sign in again.'), /login/);
  assert.match(failureHint('3221225786'), /interrompido/);
});

test('mapeamento WSL é explícito e preserva caminhos no Windows', () => {
  const text = 'Leia `X:\\home\\dev\\repo\\app.js`';
  assert.equal(normalizeText(text, {}, 'linux'), text);
  assert.equal(normalizeText(text, { 'X:': '/' }, 'linux'), 'Leia `/home/dev/repo/app.js`');
  assert.equal(normalizeText(text, { 'X:': '/' }, 'win32'), text);
});

test('ponte GPT não repete tarefa após rejeição de aprovação nem pede novo login', async t => {
  const { dir, exe } = fixture(t);
  const log = path.join(dir, 'calls.jsonl');
  const catalog = [
    { value: 'gpt:gpt-6-luna', efforts: ['low', 'medium'] },
    { value: 'gpt:gpt-6.2-sol', efforts: ['low', 'medium', 'high'] },
    { value: 'gpt:gpt-6.2-astra', efforts: ['low', 'high'] },
  ];
  const child = cp.spawn(process.execPath, [path.join(__dirname, '..', 'mcp', 'codex-bridge.mjs')], { env: { ...process.env, CODEX_PATH: exe, CODEX_MODELS: JSON.stringify(catalog), APO_CWD: dir, APO_ACCESS: 'auto', FAKE_CODEX_LOG: log, FAKE_FAIL_RESUME: '1' } });
  t.after(() => child.kill());
  let buf = '', seq = 0;
  const pending = new Map();
  child.stdout.on('data', data => {
    buf += data;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const r = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
      if (pending.has(r.id)) { pending.get(r.id)(r); pending.delete(r.id); }
    }
  });
  const call = (prompt = 'implemente o ajuste', mode = 'edit', resume = false) => new Promise(resolve => {
    const id = ++seq; pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'ask_gpt', arguments: { prompt, mode, escalar: false, ...(resume ? { nova_conversa: false } : {}) } } }) + '\n');
  });
  assert.equal((await call()).result.isError, false);
  const failed = (await call(undefined, undefined, true)).result;
  assert.equal(failed.isError, true);
  assert.match(failed.content[0].text, /Falha de aprovação/);
  assert.doesNotMatch(failed.content[0].text, /Peça ao usuário para conectar/);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
  assert.equal((await call('audite a segurança do módulo', 'plan')).result.isError, false);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls[0].args[calls[0].args.indexOf('-m') + 1], 'gpt-6.2-sol');
  assert.ok(calls[0].args.includes('model_reasoning_effort="medium"'));
  assert.equal(calls[2].args[calls[2].args.indexOf('-m') + 1], 'gpt-6.2-astra');
  assert.ok(calls[2].args.includes('model_reasoning_effort="high"'));
});
