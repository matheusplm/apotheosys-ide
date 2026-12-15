'use strict';
// Regras de economia garantidas no código (não só no texto do prompt).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const guard = require('../mcp/hooks/guard');
// o guarda só age com as CLIs restritas (padrão: livres); aqui ele é exercitado de propósito
process.env.APO_GUARD_FORCE = '1';

// roda o guarda como o Claude Code roda: JSON no stdin, decisão no stdout
function runGuard(input) {
  let out = '';
  const orig = process.stdout.write;
  process.stdout.write = (s) => {
    out += s;
    return true;
  };
  try {
    guard.main(JSON.stringify(input));
  } finally {
    process.stdout.write = orig;
  }
  return out ? JSON.parse(out).hookSpecificOutput : null;
}

test('guarda: terminal não serve para ler nem buscar arquivos; comandos de verdade passam', () => {
  const nega = ['cat src/app.js', 'Get-Content extension.js', 'grep -rn foo src', 'rg TODO', 'git diff', 'git -C repo show HEAD', 'cat ~/.gemini/antigravity-cli/brain/x/y.md', 'npm run build && cat dist/out.js'];
  const libera = ['cat src/app.js | head -50', 'Get-Content x.js -TotalCount 40', 'grep -c foo a.txt', 'rg -l foo', 'sed -n 10,40p a.js', 'npm test 2>&1 | grep -i fail', 'cat > out.txt <<EOF', 'type node', 'node test/run.js', 'git diff --stat', 'git diff -- src/a.js', 'git log --oneline -5'];
  nega.forEach((c) => assert.ok(guard.checkShell(c), `deveria negar: ${c}`));
  libera.forEach((c) => assert.equal(guard.checkShell(c), null, `deveria liberar: ${c}`));
});

test('guarda: arquivo grande inteiro é negado; trecho passa; releitura sem mudança nega uma vez', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-guard-'));
  try {
    const big = path.join(dir, 'grande.js');
    fs.writeFileSync(big, Array.from({ length: 1200 }, (_, i) => `const linha${i} = ${i}; // ${'x'.repeat(30)}`).join('\n'));
    const small = path.join(dir, 'pequeno.js');
    fs.writeFileSync(small, 'const a = 1;\n');
    const sid = `teste-${Date.now()}`;
    const ev = (tool, input, extra) => ({ hook_event_name: 'PreToolUse', session_id: sid, prompt_id: 'p1', tool_name: tool, tool_input: input, ...(extra || {}) });

    const d1 = runGuard(ev('Read', { file_path: big }));
    assert.equal(d1.permissionDecision, 'deny');
    assert.match(d1.permissionDecisionReason, /1200 linhas.*offset e limit/);
    assert.equal(runGuard(ev('Read', { file_path: big, offset: 100, limit: 120 })), null);

    assert.equal(runGuard(ev('Read', { file_path: small })), null);
    const again = runGuard(ev('Read', { file_path: small }));
    assert.equal(again.permissionDecision, 'deny');
    assert.match(again.permissionDecisionReason, /já leu este trecho/);
    // se insistir (o conteúdo saiu do contexto, por exemplo), libera
    assert.equal(runGuard(ev('Read', { file_path: small })), null);
    // arquivo mudou: lê de novo sem reclamar
    fs.writeFileSync(small, 'const a = 2;\n');
    fs.utimesSync(small, new Date(), new Date(Date.now() + 5000));
    assert.equal(runGuard(ev('Read', { file_path: small })), null);
    // subagente não entra no contador nem na regra de releitura
    assert.equal(runGuard(ev('Read', { file_path: small }, { agent_id: 'a1' })), null);

    // pastas internas das IAs
    assert.equal(runGuard(ev('Grep', { pattern: 'x', path: path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain') })).permissionDecision, 'deny');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('guarda: passou de 12 leituras no mesmo pedido, pede para delegar uma vez', () => {
  const sid = `teste-cont-${Date.now()}`;
  const ev = (prompt) => ({ hook_event_name: 'PreToolUse', session_id: sid, prompt_id: prompt, tool_name: 'Glob', tool_input: { pattern: '*.js' } });
  for (let i = 0; i < 12; i++) assert.equal(runGuard(ev('p1')), null);
  const d = runGuard(ev('p1'));
  assert.equal(d.permissionDecision, 'deny');
  assert.match(d.permissionDecisionReason, /Delegue/);
  assert.equal(runGuard(ev('p1')), null);
  // pedido novo zera a conta
  assert.equal(runGuard(ev('p2')), null);
});

test('pontes: resposta com teto, gasto registrado e contexto só marcado depois do sucesso', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ponte-'));
  const usage = path.join(dir, 'uso.jsonl');
  const old = process.env.APO_USAGE_FILE;
  process.env.APO_USAGE_FILE = usage;
  try {
    const lib = await import('../mcp/lib/server.mjs');
    const long = 'a'.repeat(70000);
    const capped = lib.capReply(long);
    assert.ok(capped.length <= 12000);
    assert.match(capped, /resposta cortada: 70000 caracteres/);
    assert.equal(lib.capReply('curta'), 'curta');
    lib.recordUsage({ engine: 'claude', model: 'haiku', input: 1000, output: 200, cacheRead: 5000 });
    lib.recordUsage({ engine: 'gemini', input: 0, output: 0 });
    const lines = fs.readFileSync(usage, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].engine, 'claude');
    // pacote grande já traz o histórico: a conversa não vai em dobro
    assert.equal(lib.contextWanted({ prompt: 'x'.repeat(7000) }), false);
    assert.equal(lib.contextWanted({ prompt: 'x'.repeat(7000), com_contexto: true }), true);
    assert.equal(lib.contextWanted({ prompt: 'curto' }), true);
  } finally {
    if (old === undefined) delete process.env.APO_USAGE_FILE;
    else process.env.APO_USAGE_FILE = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('conversa: o gasto dos agentes das pontes entra no total, separado por IA', () => {
  const { SessionStore } = require('../sessions');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-gasto-'));
  try {
    const store = new SessionStore(dir);
    const s = { id: 'x', events: [], transcript: [] };
    store.record(s, { type: 'turnEnd', engine: 'claude', usage: { input: 100, output: 50, cacheRead: 1000 }, agents: { gemini: { tokens: 20000, cacheRead: 15000 }, claude: { tokens: 3000 } } });
    assert.equal(s.spend.tokens, 1150 + 23000);
    assert.equal(s.spend.turns, 1);
    assert.equal(s.spend.byEngine['gemini (agentes)'].tokens, 20000);
    assert.equal(s.spend.byEngine['claude (agentes)'].tokens, 3000);
    // turno só de agentes (o orquestrador não informou uso) também conta
    store.record(s, { type: 'turnEnd', engine: 'claude', agents: { gpt: { tokens: 500 } } });
    assert.equal(s.spend.byEngine['gpt (agentes)'].tokens, 500);
    assert.equal(s.spend.turns, 2);
    store.record(s, { type: 'turnEnd', engine: 'claude', usage: {
      input: 125, cacheRead: 10,
      byEngine: { agy: { tokens: 110, cacheRead: 10 }, claude: { tokens: 25, cacheRead: 0 } },
    } });
    assert.equal(s.spend.tokens, 1150 + 23000 + 500 + 135);
    assert.equal(s.spend.turns, 3);
    assert.deepEqual(s.spend.byEngine.agy, { tokens: 110, cacheRead: 10, turns: 1 });
    assert.deepEqual(s.spend.byEngine.claude, { tokens: 1175, cacheRead: 1000, turns: 2 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ferramentas enxutas (Gemini e GPT): só as mais usadas + "outras", que roda o resto pelo nome', async () => {
  const cp = require('child_process');
  const server = path.join(__dirname, '..', 'mcp', 'browser-server.mjs');
  const session = (env) => {
    const child = cp.spawn(process.execPath, [server], { env: { ...process.env, APO_ACCESS: 'auto', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const waiting = new Map();
    let seq = 0;
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const m = line.trim() ? JSON.parse(line) : null;
        if (m && waiting.has(m.id)) {
          waiting.get(m.id)(m);
          waiting.delete(m.id);
        }
      }
    });
    const rpc = (method, params) =>
      new Promise((ok) => {
        const id = ++seq;
        waiting.set(id, ok);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    return { rpc, close: () => child.kill() };
  };
  const full = session({ APO_TOOLSET: '' });
  const lean = session({ APO_TOOLSET: 'core' });
  try {
    const all = (await full.rpc('tools/list', {})).result.tools.map((t) => t.name);
    const few = (await lean.rpc('tools/list', {})).result.tools;
    const names = few.map((t) => t.name);
    assert.ok(all.length >= 15);
    assert.ok(names.length < all.length / 2, `${names.length} de ${all.length}`);
    assert.ok(names.includes('browser_navigate') && names.includes('browser_outras'));
    const outras = few.find((t) => t.name === 'browser_outras');
    // o que saiu da lista continua acessível, e a descrição diz o que tem dentro
    assert.ok(outras.inputSchema.properties.ferramenta.enum.includes('browser_eval'));
    assert.match(outras.description, /browser_highlight/);
    const bad = (await lean.rpc('tools/call', { name: 'browser_outras', arguments: { ferramenta: 'nao_existe' } })).result;
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /Ferramenta desconhecida em browser_outras/);
  } finally {
    full.close();
    lean.close();
  }
});

test('agy sem janela piscando: todo agy aberto pelo Apotheosys vai sem a atualização automática dele', () => {
  const proc = require('../lib/proc');
  const cp = require('child_process');
  const orig = cp.spawn;
  const seen = [];
  cp.spawn = (cmd, args, opts) => {
    seen.push({ cmd, env: opts.env });
    return { on() {}, stdout: { on() {} }, stderr: { on() {} }, stdin: { end() {} } };
  };
  try {
    proc.spawnSafe(path.join('C:', 'agy', 'bin', 'agy.exe'), ['acp']);
    proc.spawnSafe(path.join('C:', 'agy', 'bin', 'agy.exe'), ['--bg-updater'], { env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' } });
    proc.spawnSafe(process.execPath, ['-v']);
  } finally {
    cp.spawn = orig;
  }
  assert.equal(seen[0].env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  // o atualizador que o próprio Apotheosys roda (escondido, 1x por dia) mantém o que pediu
  assert.equal(seen[1].env.AGY_CLI_DISABLE_AUTO_UPDATE, 'false');
  // outros programas não ganham a variável
  assert.equal(seen[2].env.AGY_CLI_DISABLE_AUTO_UPDATE, process.env.AGY_CLI_DISABLE_AUTO_UPDATE);
});

test('agente GPT: orçamento de passos e de contexto para o Codex no meio', async () => {
  const { budgetWatcher, budgetFromEnv } = await import('../mcp/lib/codex-budget.mjs');
  assert.deepEqual(budgetFromEnv({}), { steps: 0, ctx: 0, minutes: 0 });
  assert.deepEqual(budgetFromEnv({ APO_AGENT_STEPS: '0', APO_AGENT_CTX: '50000', APO_AGENT_MIN: '5' }), { steps: 0, ctx: 50000, minutes: 5 });
  const ev = (o) => JSON.stringify(o) + '\n';
  const cmd = (i) => ev({ type: 'item.completed', item: { id: `c${i}`, type: 'command_execution', command: 'ls' } });
  // passos: para no terceiro
  let why = null;
  const w = budgetWatcher({ steps: 3, ctx: 0 });
  w.onData(ev({ type: 'thread.started', thread_id: 'th-1' }) + ev({ type: 'item.completed', item: { type: 'agent_message', text: 'olhando' } }) + cmd(1), (r) => (why = r));
  w.onData(cmd(2).slice(0, 10), (r) => (why = r));
  assert.equal(why, null);
  w.onData(cmd(2).slice(10) + cmd(3), (r) => (why = r));
  assert.equal(why, '3 passos');
  assert.equal(w.threadId, 'th-1');
  assert.equal(w.lastMessage, 'olhando');
  // contexto: confere a cada 3 passos
  why = null;
  const seen = [];
  const c = budgetWatcher({ steps: 0, ctx: 100000 }, (tid) => (seen.push(tid), 150000));
  c.onData(ev({ type: 'thread.started', thread_id: 'th-2' }) + cmd(1) + cmd(2), (r) => (why = r));
  assert.equal(why, null);
  c.onData(cmd(3), (r) => (why = r));
  assert.equal(why, 'contexto de 150k tokens');
  assert.deepEqual(seen, ['th-2']);
});

test('orquestrador: com uma IA ajudante só, no máximo 2 frentes e sem relançar agente que falhou', () => {
  const { orchestratorPrompt } = require('../orchestrator/prompt');
  const p = orchestratorPrompt({ cwd: '/p', lead: 'gpt', helpers: { claude: true }, access: { level: 'auto' }, repoMap: { sizeTier: 'large' } });
  assert.match(p, /no máximo 2 frentes/);
  assert.match(p, /não relance a mesma tarefa inteira/);
  const many = orchestratorPrompt({ cwd: '/p', lead: 'gpt', helpers: { claude: true, gemini: true }, access: { level: 'auto' }, repoMap: { sizeTier: 'large' } });
  assert.match(many, /comece com 2 a 3 frentes/);
});
