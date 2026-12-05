'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const path = require('node:path');
const { credentialGuidance } = require('../lib/credential-policy');
const { orchestratorPrompt } = require('../orchestrator/prompt');
const { runSecure } = require('../lib/secure-exec');

test('credenciais do chat são opt-in e substituem as recusas do prompt sem alterar acesso', () => {
  const base = { cwd: '/repo', lead: 'gpt', ideControl: true, browser: true, access: { level: 'ask' } };
  const standard = orchestratorPrompt(base);
  assert.match(standard, /nunca peça nem digite credenciais/);
  const allowed = orchestratorPrompt({ ...base, access: { ...base.access, chatCredentials: true } });
  assert.match(allowed, /Não recuse só porque/);
  assert.doesNotMatch(allowed, /nunca peça nem digite credenciais/);
  assert.match(allowed, /Edições e comandos pedem permissão/);
  assert.match(allowed, /destino e a finalidade autorizados/);
  assert.match(allowed, /Não a publique/);
  assert.equal(credentialGuidance(false), '');
  assert.equal(require('../package.json').contributes.configuration.properties['apotheosys.security.allowChatCredentials'].default, false);
});

test('agentes recebem a permissão mesmo sem contexto da conversa, somente quando ligada', async t => {
  const before = process.env.APO_CHAT_CREDENTIALS;
  t.after(() => { if (before === undefined) delete process.env.APO_CHAT_CREDENTIALS; else process.env.APO_CHAT_CREDENTIALS = before; });
  const { conversationContext } = await import('../mcp/lib/server.mjs');
  process.env.APO_CHAT_CREDENTIALS = '0';
  assert.equal(conversationContext('credentials', { enabled: false }), '');
  process.env.APO_CHAT_CREDENTIALS = '1';
  assert.match(conversationContext('credentials', { enabled: false }), /credenciais pelo chat permitidas/);
});

async function tools(script, enabled) {
  const child = cp.spawn(process.execPath, [path.join(__dirname, '..', 'mcp', script)], { env: { ...process.env, APO_CHAT_CREDENTIALS: enabled ? '1' : '0', APO_ACCESS: 'auto' } });
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timeout = setTimeout(() => { child.kill(); reject(new Error('tools/list timeout')); }, 10000);
    child.on('error', reject);
    child.stdout.on('data', data => {
      buffer += data;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const r = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
        if (r.id === 1) { clearTimeout(timeout); child.stdin.end(); resolve(r.result.tools); }
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n');
  });
}

test('descrições MCP do navegador e execução acompanham a opção sem abrir serviços reais', async () => {
  const [browserOff, browserOn, execOff, execOn] = await Promise.all([
    tools('browser-server.mjs', false), tools('browser-server.mjs', true), tools('ide-control-server.mjs', false), tools('ide-control-server.mjs', true),
  ]);
  assert.match(browserOff.find(t => t.name === 'browser_handoff').description, /Use SEMPRE/);
  assert.doesNotMatch(browserOn.find(t => t.name === 'browser_handoff').description, /Use SEMPRE/);
  assert.match(browserOn.find(t => t.name === 'browser_handoff').description, /login no destino autorizado/);
  assert.match(execOff.find(t => t.name === 'secure_exec').inputSchema.properties.env.description, /não use para segredos/);
  assert.match(execOn.find(t => t.name === 'secure_exec').inputSchema.properties.env.description, /Pode receber credenciais/);
});

test('execução usa credencial sintética em env e mascara a saída sem gravar no cofre', async () => {
  const password = 'APO_SENHA_SINTETICA_87410';
  const vault = { resolveEnv: async () => ({}), allSecrets: async () => [] };
  const result = await runSecure({ command: process.execPath, args: ['-e', 'process.stdout.write(process.env.TEST_PASSWORD)'], env: { TEST_PASSWORD: password } }, vault);
  assert.equal(result.exitCode, 0);
  assert.doesNotMatch(result.stdout, new RegExp(password));
  assert.match(result.stdout, /ENV_TEST_PASSWORD/);
});

test('execução preserva orçamento numérico e mascara senha curta fornecida em env', async () => {
  const vault={resolveEnv:async()=>({}),allSecrets:async()=>[]};
  const result=await runSecure({command:process.execPath,args:['-e','console.log(process.env.MAX_TOKENS,process.env.TEST_PASSWORD)'],env:{MAX_TOKENS:'100',TEST_PASSWORD:'abcd'}},vault);
  assert.equal(result.exitCode,0);assert.match(result.stdout,/100/);assert.doesNotMatch(result.stdout,/abcd/);
  assert.match(result.stdout,/ENV_TEST_PASSWORD/);assert.doesNotMatch(result.stdout,/ENV_MAX_TOKENS/);
});
