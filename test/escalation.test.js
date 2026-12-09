'use strict';
// Escalonamento nas pontes ask_*: o agente responde ESCALAR e a ponte repete no modelo seguinte,
// levando o que ele já descobriu. Usa um "claude" falso (script Node) no lugar do CLI.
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
      "const args = process.argv.slice(2);",
      "const model = args[args.indexOf('--model') + 1];",
      "const tools = args[args.indexOf('--tools') + 1];",
      "const resume = args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;",
      "let input = '';",
      "process.stdin.on('data', (d) => (input += d)).on('end', () => {",
      "  require('fs').appendFileSync(process.env.FAKE_LOG, JSON.stringify({ model, tools, input, resume }) + '\\n');",
      "  const result = model === 'haiku'",
      "    ? 'ESCALAR: a causa envolve concorrencia entre dois modulos\\nachei src/fila.js e src/worker.js'",
      "    : model === 'opus' ? 'ESCALAR: nem eu' : 'RESUMO: corrigido no ' + model;",
      "  process.stdout.write(JSON.stringify({ type: 'result', result, session_id: 'sess-' + model + '-0001', is_error: false }));",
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

function callBridge(env, args) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, [BRIDGE], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('a ponte não respondeu'));
    }, 30000);
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        const msg = line.trim() ? JSON.parse(line) : null;
        if (msg && msg.id === 1) {
          clearTimeout(timer);
          child.kill();
          resolve(msg.result);
        }
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask_claude', arguments: args } }) + '\n');
  });
}

test('ask_claude: haiku pede ESCALAR, a ponte sobe para sonnet com os achados; opus no topo só devolve', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-esc-'));
  const log = path.join(dir, 'log.jsonl');
  try {
    const env = { CLAUDE_PATH: fakeClaude(dir), APO_CWD: dir, APO_ACCESS: 'full', APO_CLI_RESTRICT: '1', FAKE_LOG: log, APO_CONTEXT_FILE: '' };
    const r = await callBridge(env, { prompt: 'corrija o travamento da fila', cwd: dir, model: 'haiku', mode: 'edit' });
    assert.equal(r.isError, false, r.content[0].text);
    assert.match(r.content[0].text, /^\[escalei de haiku para sonnet: a causa envolve concorrencia/);
    assert.match(r.content[0].text, /RESUMO: corrigido no sonnet/);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(calls.map((c) => c.model), ['haiku', 'sonnet']);
    // o sonnet recebe o que o haiku descobriu e o pedido original
    // o sonnet retoma a MESMA sessão do haiku (já tem o que ele leu) e recebe só os achados
    assert.equal(calls[1].resume, 'sess-haiku-0001');
    assert.match(calls[1].input, /achei src\/fila\.js e src\/worker\.js/);
    assert.doesNotMatch(calls[1].input, /corrija o travamento da fila/);
    // os dois sabem que podem escalar e que podem criar subagentes
    assert.match(calls[0].input, /ESCALAR:/);
    assert.match(calls[0].tools, /\bTask\b/);

    fs.writeFileSync(log, '');
    const top = await callBridge(env, { prompt: 'algo impossível', cwd: dir, model: 'opus' });
    assert.match(top.content[0].text, /já é o maior/);
    const topCalls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(topCalls.length, 1);
    // no topo não adianta pedir para escalar
    assert.doesNotMatch(topCalls[0].input, /responda começando exatamente com "ESCALAR:"/);

    fs.writeFileSync(log, '');
    const off = await callBridge(env, { prompt: 'x', cwd: dir, model: 'haiku', escalar: false });
    assert.match(off.content[0].text, /^ESCALAR:/);
    assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
