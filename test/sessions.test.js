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

test('48 turnos sobrevivem à compactação e registram qual versão participou da sessão', () => {
  const dir = tmpDir();
  const a = new SessionStore(dir, { version: '2.19.0' });
  let s = a.create({ cwd: dir });
  const fill = (store, start, end) => {
    for (let i = start; i < end; i++) {
      store.record(s, { type: 'user', text: `Pedido ${i}` });
      store.record(s, { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: `t${i}`, title: 'ação'.repeat(41000) } });
      store.record(s, { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Resposta ${i}` } } });
      store.record(s, { type: 'turnEnd', stopReason: 'end_turn' });
    }
    store.save(s);
  };
  fill(a, 0, 24);
  const b = new SessionStore(dir, { version: '2.20.0' });
  s = b.load(s.id);
  fill(b, 24, 48);
  const saved = b.load(s.id);
  const anchors = saved.events.filter((event) => event.type === 'user' || event.type === 'turnEnd');
  assert.equal(anchors.length, 96);
  assert.equal(saved.createdWithVersion, '2.19.0');
  assert.deepEqual(anchors.map((e) => e.type), Array.from({ length: 48 }, () => ['user', 'turnEnd']).flat());
  assert.deepEqual(anchors.map((e) => e.appVersion), [...Array(48).fill('2.19.0'), ...Array(48).fill('2.20.0')]);
  assert.equal(saved.events.filter((event) => event.update?.sessionUpdate === 'agent_message_chunk').length, 48);
});

test('duas janelas com o índice aquecido enxergam as inclusões e exclusões da outra', (t) => {
  const dir = tmpDir();
  const a = new SessionStore(dir);
  const b = new SessionStore(dir);
  a.list();
  b.list();
  const add = (store, title) => {
    const s = store.create({ cwd: dir, title });
    store.record(s, { type: 'user', text: title });
    store.save(s);
    return s.id;
  };
  const first = add(a, 'primeira');
  const second = add(b, 'segunda');
  for (const store of [a, b]) assert.deepEqual(store.list().map((s) => s.id).sort(), [first, second].sort());
  a.list();
  const statSync = fs.statSync;
  const directoryStat = statSync(dir, { bigint: true });
  t.mock.method(fs, 'statSync', (file, options) => file === dir && options?.bigint ? directoryStat : statSync(file, options));
  b.remove(first);
  assert.deepEqual(a.list().map((s) => s.id), [second]);
});
