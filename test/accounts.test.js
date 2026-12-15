'use strict';
// Várias contas de Claude e GPT: cada conta extra é uma pasta (CLAUDE_CONFIG_DIR / CODEX_HOME),
// a conta da máquina nunca é tocada e a fila de uso é de cada janela.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { AccountStore, MACHINE, orderQueue, activeAccount, moveInQueue } = require('../accounts');

function tmpStore() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-acct-'));
  return { home, store: new AccountStore(home) };
}

test('contas: a da máquina sempre existe; as extras ganham pasta e variável própria', () => {
  const { home, store } = tmpStore();
  try {
    assert.deepEqual(store.list('claude').map((a) => a.id), [MACHINE]);
    assert.deepEqual(store.env('claude', MACHINE), {});
    const a = store.add('claude', 'trabalho');
    assert.equal(a.label, 'trabalho');
    assert.ok(fs.statSync(a.dir).isDirectory());
    assert.deepEqual(store.env('claude', a.id), { CLAUDE_CONFIG_DIR: a.dir });
    const g = store.add('gpt', 'pessoal 2');
    assert.deepEqual(store.env('gpt', g.id), { CODEX_HOME: g.dir });
    // provedor sem suporte a várias contas
    assert.throws(() => store.add('outra-ia', 'x'));
    store.update('claude', a.id, { email: 'a@exemplo.com', plan: 'max' });
    assert.equal(store.get('claude', a.id).email, 'a@exemplo.com');
    // sem cota até um horário; depois volta
    store.markExhausted('claude', a.id, Date.now() / 1000 + 600);
    assert.equal(store.isExhausted('claude', a.id), true);
    store.clearExhausted('claude', a.id);
    assert.equal(store.isExhausted('claude', a.id), false);
    // remover apaga só a pasta daquela conta; a da máquina não sai
    assert.equal(store.remove('claude', MACHINE), false);
    assert.equal(store.remove('claude', a.id), true);
    assert.equal(fs.existsSync(a.dir), false);
    assert.deepEqual(store.list('claude').map((x) => x.id), [MACHINE]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('fila: ordem salva da janela, contas novas no fim, conta da vez é a primeira com cota', () => {
  const accts = [{ id: MACHINE }, { id: 'y' }, { id: 'x' }, { id: 'z' }];
  assert.deepEqual(orderQueue(accts, ['y', 'x', 'sumiu']), ['y', 'x', MACHINE, 'z']);
  assert.deepEqual(orderQueue(accts, undefined), [MACHINE, 'y', 'x', 'z']);
  const q = ['y', 'x', 'z'];
  assert.equal(activeAccount(q, () => false), 'y');
  assert.equal(activeAccount(q, (id) => id === 'y'), 'x');
  assert.equal(activeAccount(q, () => true), null);
  assert.deepEqual(moveInQueue(q, 'z', -1), ['y', 'z', 'x']);
  assert.deepEqual(moveInQueue(q, 'y', -1), q);
});

test('o ambiente da conta chega ao processo do Claude, do Codex e dos membros do modo unificado', () => {
  const { instanceOptions } = require('../engines/index');
  const env = { CLAUDE_CONFIG_DIR: 'C:\\contas\\y' };
  assert.deepEqual(instanceOptions('claude', { cwd: '.' }, { exe: 'claude', env }, {}).env, env);
  assert.deepEqual(instanceOptions('codex', { cwd: '.' }, { exe: 'codex', env: () => ({ CODEX_HOME: 'C:\\contas\\g' }) }, {}).env, { CODEX_HOME: 'C:\\contas\\g' });
  assert.equal(instanceOptions('claude', { cwd: '.' }, { exe: 'claude' }, {}).env, undefined);
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  assert.match(src('engines/claude.js'), /spawnSafe\(this\.exe, args, \{ cwd: o\.cwd, group: true, env: o\.env \|\| undefined \}\)/);
  assert.match(src('engines/acp.js'), /env: opts\.env \|\| undefined/);
  assert.match(src('engines/unified.js'), /env: o\.env && o\.env\[id\]/);
  const ext = src('extension.js');
  assert.match(ext, /env: \{ \.\.\.this\.accountEnv\('claude'\), .*CLAUDE_PATH/);
  assert.match(ext, /env: \{\s*\.\.\.this\.accountEnv\('gpt'\),\s*CODEX_PATH/);
});

test('conectar e instalar são pela interface: nada abre terminal', () => {
  const ext = fs.readFileSync(path.join(__dirname, '..', 'extension.js'), 'utf8');
  assert.doesNotMatch(ext, /createTerminal\(/);
  // Claude e GPT: o login do CLI roda escondido e a IA acompanha; Gemini: login Google pelo ACP do agy
  assert.match(ext, /async uiLogin\(provider, env, label\)/);
  assert.match(ext, /request\('authenticate', \{ methodId: m\.id \}/);
  assert.match(ext, /x\.id === 'oauth-personal'/);
  assert.match(ext, /'Colar código'/);
});

test('Gemini com várias contas: o login de cada conta Google fica no cofre da IDE e é trocado no agy', () => {
  const { home, store } = tmpStore();
  try {
    const g = store.add('gemini', 'pessoal 2');
    // nada de variável de ambiente: a troca é do login guardado do agy
    assert.deepEqual(store.env('gemini', g.id), {});
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  const root = path.join(__dirname, '..');
  const ext = fs.readFileSync(path.join(root, 'extension.js'), 'utf8');
  // login guardado no SecretStorage da IDE, nunca em arquivo comum
  const has = (src, s) => assert.ok(src.includes(s), `faltou: ${s}`);
  has(ext, 'context.secrets.store(`apotheosys.agyLogin.${id}`');
  // antes de o agy subir, entra o login da conta da vez
  has(ext, 'await this.applyGeminiCredential()');
  // login de conta nova: guarda o atual e devolve no fim, mesmo se cancelar
  has(ext, 'if (before.found && !(await this.saveGeminiLogin(applied))) throw');
  has(ext, 'if (before.found) await this.loadGeminiLogin(applied)');
  // fila do Gemini é da máquina
  has(ext, "provider === 'gemini' ? root.context.globalState : root.context.workspaceState");
  // o script do cofre do Windows lê o segredo pelo stdin, nunca pela linha de comando
  const ps = fs.readFileSync(path.join(root, 'lib', 'wincred.ps1'), 'utf8');
  has(ps, '[Console]::In.ReadToEnd()');
});

test('instalar sem administrador: Codex usa o instalador nativo no Linux e no macOS', () => {
  const { installSteps, NO_PERMISSION } = require('../providers');
  const lin = installSteps('claude', 'linux', '/home/x');
  assert.equal(lin[0].cmd, 'bash');
  assert.match(lin[0].args.join(' '), /claude\.ai\/install\.sh/);
  assert.match(installSteps('claude', 'win32', 'C:/Users/x')[0].args.join(' '), /install\.ps1/);
  const gpt = installSteps('gpt', 'linux', '/home/x');
  assert.equal(gpt.length, 1);
  assert.equal(gpt[0].cmd, 'sh');
  assert.equal(gpt[0].args.at(-1), 'https://chatgpt.com/codex/install.sh');
  assert.equal(gpt[0].env.CODEX_NON_INTERACTIVE, '1');
  assert.equal(gpt[0].env.CODEX_INSTALL_DIR, path.join('/home/x', '.local', 'bin'));
  assert.equal(installSteps('gpt', 'darwin', '/Users/x')[0].cmd, 'sh');
  assert.equal(installSteps('gpt', 'win32', 'C:/Users/x').length, 1);
  assert.deepEqual(installSteps('gemini', 'linux', '/home/x'), []);
  assert.ok(NO_PERMISSION.test('npm ERR! code EACCES'));
  assert.ok(!NO_PERMISSION.test('npm ERR! network timeout'));
});
