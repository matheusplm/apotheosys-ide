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

test('a sessão guarda saltos de contexto na ordem em que aconteceram, com um teto por turno', (t) => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(dir);
  const session = store.create();
  const sample = (used, at) => store.record(session, { type: 'update', update: { sessionUpdate: 'usage_update', used, size: 200000, at } });
  store.record(session, { type: 'user', text: 'investigue' });
  sample(2000, 1);
  store.record(session, { type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' } });
  sample(22000, 2);
  sample(23000, 3);
  assert.deepEqual(session.events.slice(1).map(e => e.update.at || e.update.toolCallId), [1, 'read', 3]);

  for (let i = 0; i < 30; i++) sample(30000 + i * 5000, 4 + i);
  store.record(session, { type: 'turnEnd', stopReason: 'end_turn' });
  sample(3000, 34);
  store.save(session);
  const samples = store.load(session.id).events.filter(e => e.update?.sessionUpdate === 'usage_update');
  assert.equal(samples.length, 25);
  assert.deepEqual([samples[0].update.at, samples.at(-2).update.at, samples.at(-1).update.at], [1, 33, 34]);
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
  store.record(s, { type: 'update', update: { sessionUpdate: 'usage_update', used: 5000, size: 200000 } });
  store.record(s, { type: 'update', update: { sessionUpdate: 'usage_update', used: 120000, size: 200000 } });
  const big = 'x'.repeat(50000);
  for (let i = 0; i < 120; i++) store.record(s, { type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: `t${i}`, title: big } });
  store.save(s);
  const size = fs.statSync(store.file(s.id)).size;
  assert.ok(size <= 3 * 1024 * 1024, `ficou com ${size} bytes`);
  const events = store.load(s.id).events;
  assert.ok(events.some((e) => e.type === 'user'));
  assert.deepEqual(events.filter(e => e.update?.sessionUpdate === 'usage_update').map(e => e.update.used), [5000, 120000]);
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
