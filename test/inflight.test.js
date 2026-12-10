'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('node:child_process');
const { InflightStore, resumePrompt, MAX_AGE_MS } = require('../inflight');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apo-inflight-'));
}

// pid que com certeza não está rodando (no Linux os pids podem passar de 999999)
function deadPid() {
  for (let pid = 999999; ; pid += 7919) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code === 'ESRCH') return pid;
    }
  }
}

// simula um turno gravado por outro processo (a IDE que fechou): pid que não existe mais
function crashed(store, id, extra) {
  const all = store.read();
  all[id] = { sessionId: id, text: 'refatore o login', cwd: 'C:\\proj', files: [], startedAt: Date.now(), pid: deadPid(), ...extra };
  store.write(all);
}

test('turno que terminou normalmente não aparece como interrompido', () => {
  const dir = tmp();
  try {
    const s = new InflightStore(dir);
    s.start('s1', { text: 'oi', cwd: 'C:\\proj' });
    // ainda rodando neste processo: não é interrompido
    assert.equal(s.interrupted('C:\\proj').length, 0);
    s.clear('s1');
    assert.deepEqual(s.read(), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('turno de uma IDE que fechou aparece, filtrado pelo projeto, e os velhos somem', () => {
  const dir = tmp();
  try {
    const s = new InflightStore(dir);
    crashed(s, 'a', { files: ['src/login.js'] });
    crashed(s, 'b', { cwd: 'C:\\outro' });
    crashed(s, 'velho', { startedAt: Date.now() - MAX_AGE_MS - 1000 });
    const list = s.interrupted('C:\\proj');
    assert.deepEqual(list.map((e) => e.sessionId), ['a']);
    assert.equal(s.read().velho, undefined);
    const p = resumePrompt(list[0]);
    assert.match(p, /refatore o login/);
    assert.match(p, /src\/login\.js/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('arquivos alterados são gravados com intervalo, e force grava na hora', () => {
  const dir = tmp();
  try {
    const s = new InflightStore(dir);
    s.start('s1', { text: 'x', cwd: 'C:\\proj' });
    s.files('s1', ['a.js'], true);
    s.files('s1', ['a.js', 'b.js']);
    assert.deepEqual(s.read().s1.files, ['a.js']);
    s.files('s1', ['a.js', 'b.js'], true);
    assert.deepEqual(s.read().s1.files, ['a.js', 'b.js']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('turno de outra janela ainda viva não é oferecido para retomar', () => {
  const dir = tmp();
  try {
    const s = new InflightStore(dir);
    crashed(s, 'viva', { pid: process.ppid || 1 });
    assert.equal(s.interrupted('C:\\proj').length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('diários em sessões diferentes são atualizados sem regravar o mesmo arquivo', () => {
  const dir = tmp();
  const a = new InflightStore(dir);
  const b = new InflightStore(dir);
  a.start('a', { text: 'primeira', cwd: dir, appVersion: '2.20.0' });
  b.start('b', { text: 'segunda', cwd: dir });
  const otherFile = b.entryFile('b');
  const before = fs.statSync(otherFile, { bigint: true });
  a.step('a', 'Leu o arquivo');
  a.clear('a');
  assert.equal(fs.statSync(otherFile, { bigint: true }).ino, before.ino);
  assert.equal(b.read().b.text, 'segunda');
  assert.equal(b.read().a, undefined);
});

test('nova instância recupera o diário e a versão de um turno deixado em andamento', () => {
  const dir = tmp();
  const code = `
    const { InflightStore } = require(process.argv[1]);
    const store = new InflightStore(process.argv[2]);
    store.start('interrompida', { text: 'implementar menu', cwd: process.argv[2], appVersion: '2.19.0' });
    store.agent('interrompida', { id: 'ui', task: 'desenhar menu', status: 'done', result: 'Menu criado' });
    store.agent('interrompida', { id: 'test', task: 'validar teclado', status: 'running' });
  `;
  const child = spawnSync(process.execPath, ['-e', code, require.resolve('../inflight'), dir], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const [interrupted] = new InflightStore(dir).interrupted(dir);
  const prompt = resumePrompt(interrupted);
  assert.match(prompt, /2\.19\.0/);
  assert.match(prompt, /Menu criado/);
  assert.match(prompt, /INTERROMPIDOS[\s\S]*validar teclado/);
});
