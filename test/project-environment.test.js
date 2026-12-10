'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectProjectEnvironment, projectEnvironmentNote } = require('../lib/project-environment');

const WIN = process.platform === 'win32';

function executable(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'fixture that must not be executed', { mode: 0o755 });
  return file;
}

test('inventário confirma pandas no venv do projeto e distingue o Python e LibreOffice no PATH', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ambiente-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'bin global');
  const systemPython = executable(path.join(bin, WIN ? 'python3.exe' : 'python3'));
  const office = executable(path.join(bin, WIN ? 'soffice.exe' : 'soffice'));
  const venv = path.join(cwd, 'ambiente dados');
  const localPython = executable(path.join(venv, WIN ? 'Scripts/python.exe' : 'bin/python'));
  fs.writeFileSync(path.join(venv, 'pyvenv.cfg'), '');
  fs.mkdirSync(path.join(venv, WIN ? 'Lib/site-packages' : 'lib/python3.12/site-packages', 'pandas-2.2.3.dist-info'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.env'), 'TOKEN=fixture-nao-exportar');
  const subproject = path.join(cwd, 'scripts');
  fs.mkdirSync(subproject);

  const options = { projectRoot: cwd, env: { PATH: bin, PATHEXT: '.EXE' }, commandNames: ['python3', 'soffice', 'faltando'], packageNames: ['pandas', 'numpy'], listAll: true, limit: 1 };
  const result = await inspectProjectEnvironment({ cwd: subproject, ...options });
  assert.deepEqual(result.commands, { python3: systemPython, soffice: office, faltando: null });
  assert.deepEqual(result.python, [{ python: localPython, active: false, packages: ['pandas'], packagesTotal: 1 }]);
  assert.deepEqual(result.pathCommands, { items: ['python3'], total: 2, nextOffset: 1 });
  const note = await projectEnvironmentNote(subproject, { ...options, listAll: false });
  assert.ok(note.includes(JSON.stringify(localPython)));
  assert.match(note, /Pacotes confirmados pelos metadados deste ambiente: pandas/);
  assert.doesNotMatch(note, /fixture-nao-exportar|numpy/);
});

test('inventário descobre ferramentas do projeto, ignora comandos sem execução e separa a segunda página', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-path-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, 'bin');
  executable(path.join(bin, WIN ? 'git.exe' : 'git'));
  executable(path.join(bin, WIN ? 'make.exe' : 'make'));
  fs.writeFileSync(path.join(bin, WIN ? 'recibo.txt' : 'recibo'), 'dados', { mode: 0o644 });
  const vite = executable(path.join(cwd, 'node_modules', '.bin', WIN ? 'vite.cmd' : 'vite'));
  const node = executable(path.join(cwd, WIN ? 'nodejs/node.exe' : '.local/bin/node'));
  const env = { PATH: bin, PATHEXT: '.EXE;.CMD', HOME: cwd, ProgramFiles: cwd };
  const result = await inspectProjectEnvironment({ cwd, env, commandNames: ['vite', 'recibo', 'node', '../segredo'], listAll: true, offset: 1, limit: 1 });
  assert.equal(result.commands.vite, null);
  assert.equal(result.commands.recibo, null);
  assert.equal(Object.hasOwn(result.commands, '../segredo'), false);
  assert.equal(result.localCommands.vite, vite);
  assert.equal(result.commands.node, null);
  assert.equal(result.installedOutsidePath.node, node);
  assert.deepEqual(result.pathCommands, { items: ['make'], total: 2, nextOffset: null });
});
