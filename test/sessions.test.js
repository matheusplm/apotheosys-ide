'use strict';
const { transcriptFromEvents } = require('../sessions');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SessionStore } = require('../sessions');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apo-sessions-'));
}

test('recupera pedido original e respostas pelo histórico visível, sem transcript de outra aba', () => {
  assert.deepEqual(transcriptFromEvents([
    { type: 'user', text: 'melhorar pipeline' },
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Inspeção ' } } },
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { text: 'concluída.' } } },
    { type: 'turnEnd' },
    { type: 'user', text: 'Continue' },
  ]), [
    { role: 'user', text: 'melhorar pipeline' },
    { role: 'assistant', text: 'Inspeção concluída.' },
    { role: 'user', text: 'Continue' },
  ]);
});

test('salva, lista pelo índice e apaga', () => {
  const dir = tmpDir();
  const store = new SessionStore(dir);
  const s = store.create({ cwd: 'C:/proj', orchestratorName: 'Opus' });
  store.record(s, { type: 'user', text: 'oi' });
  store.record(s, { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'olá ' } } });
  store.record(s, { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mundo' } } });
  s.title = 'Teste';
  store.save(s);
  assert.equal(s.events.length, 2);
  assert.equal(s.events[1].update.content.text, 'olá mundo');
  const list = store.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].title, 'Teste');
  assert.equal(list[0].turns, 1);
  assert.ok(fs.existsSync(path.join(dir, 'index.json')));
  const fresh = new SessionStore(dir);
  assert.equal(fresh.list()[0].id, s.id);
  fresh.remove(s.id);
  assert.equal(fresh.list().length, 0);
  assert.equal(new SessionStore(dir).list().length, 0);
});

test('conversa sem mensagem do usuário não é salva', () => {
  const store = new SessionStore(tmpDir());
  const s = store.create({ cwd: 'x' });
  store.save(s);
  assert.equal(store.list().length, 0);
});

test('reconstrói o índice quando ele falta', () => {
  const dir = tmpDir();
  const a = new SessionStore(dir);
  const s = a.create({ cwd: 'x' });
  a.record(s, { type: 'user', text: 'a' });
  a.save(s);
  fs.unlinkSync(path.join(dir, 'index.json'));
  assert.equal(new SessionStore(dir).list().length, 1);
});

test('respeita o teto de tamanho', () => {
  const store = new SessionStore(tmpDir());
  const s = store.create({ cwd: 'x' });
  store.record(s, { type: 'user', text: 'grande' });
  const big = 'x'.repeat(50000);
  for (let i = 0; i < 120; i++) store.record(s, { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: `t${i}`, title: big } });
  store.save(s);
  const size = fs.statSync(store.file(s.id)).size;
  assert.ok(size <= 3 * 1024 * 1024, `ficou com ${size} bytes`);
  assert.ok(store.load(s.id).events.some((e) => e.type === 'user'));
});
