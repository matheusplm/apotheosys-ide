'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const proc = require('../lib/proc');

function fixture(t, { arch = 'x64', legacy = false, official = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-codex-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const root = path.join(dir, 'node_modules', '@openai', 'codex');
  const js = path.join(root, 'bin', 'codex.js');
  fs.mkdirSync(path.dirname(js), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: official ? '@openai/codex' : 'custom-codex', bin: { codex: 'bin/codex.js' } }));
  fs.writeFileSync(js, 'throw new Error("Wrapper must not be executed during resolution");');
  const nativeRoot = legacy ? root : path.join(root, 'node_modules', '@openai', `codex-win32-${arch}`);
  fs.mkdirSync(nativeRoot, { recursive: true });
  if (!legacy) fs.writeFileSync(path.join(nativeRoot, 'package.json'), '{"name":"@openai/codex"}');
  const triple = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const binary = path.join(nativeRoot, 'vendor', triple, 'bin', 'codex.exe');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, 'native fixture');
  const shim = path.join(dir, 'codex.cmd');
  fs.writeFileSync(shim, '@echo off\r\nnode "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  return { dir, root, js, binary, shim };
}

test('Codex npm: resolve a dependência nativa x64 sem executar o wrapper', t => {
  const f = fixture(t);
  const resolved = proc.nativeCodexTarget(f.js, 'win32', 'x64');
  assert.equal(resolved.command, f.binary);
  assert.equal(resolved.env.CODEX_MANAGED_PACKAGE_ROOT, fs.realpathSync(f.root));
  assert.equal(resolved.env.CODEX_MANAGED_BY_NPM, '1');
});

test('Codex npm: ARM64 usa sua arquitetura e vendor legado continua disponível', t => {
  const arm = fixture(t, { arch: 'arm64' });
  assert.equal(proc.nativeCodexTarget(arm.js, 'win32', 'arm64').command, arm.binary);
  assert.equal(proc.nativeCodexTarget(arm.js, 'win32', 'x64'), null);
  const legacy = fixture(t, { legacy: true });
  assert.equal(proc.nativeCodexTarget(legacy.js, 'win32', 'x64').command, legacy.binary);
});

test('Codex npm: não substitui wrapper personalizado, instalação incompleta ou Linux/WSL', t => {
  const custom = fixture(t, { official: false });
  assert.equal(proc.nativeCodexTarget(custom.js, 'win32', 'x64'), null);
  const f = fixture(t);
  assert.equal(proc.nativeCodexTarget(f.js, 'linux', 'x64'), null);
  assert.equal(proc.nativeCodexTarget(f.js, 'win32', 'ia32'), null);
  fs.unlinkSync(f.binary);
  assert.equal(proc.nativeCodexTarget(f.js, 'win32', 'x64'), null);
});

test('Codex Windows: ocultação e argumentos chegam diretamente ao executável nativo', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t, { arch: process.arch });
  const original = cp.spawn;
  const seen = [];
  cp.spawn = (command, args, options) => { seen.push({ command, args, options }); return {}; };
  try {
    proc.spawnSafe(f.shim, ['app-server'], { env: { PRIVATE_TEST_VALUE: 'kept' } });
    proc.spawnSafe(f.js, ['exec', '--json', '-'], { group: true });
  } finally { cp.spawn = original; }
  assert.equal(seen.length, 2);
  for (const call of seen) {
    assert.equal(call.command, f.binary);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.shell, undefined);
    assert.equal(call.args.includes(f.js), false);
  }
  assert.deepEqual(seen[0].args, ['app-server']);
  assert.equal(seen[0].options.env.PRIVATE_TEST_VALUE, 'kept');
  assert.deepEqual(seen[1].args, ['exec', '--json', '-']);
});

test('Codex Windows: sem binário nativo conserva o fallback do shim', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  fs.unlinkSync(f.binary);
  const resolved = proc.resolveCommand(f.shim);
  assert.equal(resolved.command, process.execPath);
  assert.deepEqual(resolved.prefix, [f.js]);
  assert.equal(resolved.viaCmd, false);
});
