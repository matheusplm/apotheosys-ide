'use strict';
// Sinal de trabalho: um estado só para a barra de status e os avisos do sistema.
const test = require('node:test');
const assert = require('node:assert/strict');
const ws = require('../work-status');

test('estado de trabalho: esperar o usuário vence trabalhando, que vence parado', () => {
  assert.deepEqual(ws.workState([]), { state: 'idle', count: 0 });
  assert.deepEqual(ws.workState([{ working: true }, { working: false }]), { state: 'working', count: 1 });
  assert.deepEqual(ws.workState([{ working: true }, { waiting: true, working: true }]), { state: 'waiting', count: 1 });
});

test('barra de status: trabalhando com tempo, esperando você, pronto; parado sem nada', () => {
  const now = 10 * 60000;
  assert.match(ws.statusText({ state: 'working', count: 1 }, now - 3 * 60000, now).text, /trabalhando · 3 min/);
  assert.doesNotMatch(ws.statusText({ state: 'working', count: 1 }, now - 20000, now).text, /min/);
  assert.match(ws.statusText({ state: 'waiting', count: 1 }, 0, now).text, /esperando você/);
  assert.match(ws.statusText({ state: 'done' }, 0, now).text, /pronto/);
  assert.equal(ws.statusText({ state: 'idle' }, 0, now), null);
});

test('aviso do sistema só com a janela sem foco: terminou ou precisa de permissão', () => {
  assert.equal(ws.notice('working', 'idle', false), 'A IA terminou.');
  assert.equal(ws.notice('working', 'waiting', false), 'A IA está esperando sua permissão.');
  assert.equal(ws.notice('working', 'idle', true), null);
  assert.equal(ws.notice('idle', 'working', false), null);
  assert.equal(ws.notice('working', 'working', false), null);
});
