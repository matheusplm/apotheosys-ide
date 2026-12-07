'use strict';
// Rede de segurança: erro desta extensão que escapou vai para o log e avisa o chat (uma vez por minuto).
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { installErrorGuard, isOurs } = require('../error-guard');

test('rede de segurança: só os erros desta extensão, com log sempre e aviso no máximo um por minuto', () => {
  const proc = new EventEmitter();
  const logs = [];
  const notes = [];
  let t = 1000;
  const g = installErrorGuard({ extensionPath: 'C:\\ext\\apo', log: (l) => logs.push(l), notify: (m) => notes.push(m), proc, now: () => t });
  const ours = new Error('quebrou');
  ours.stack = 'Error: quebrou\n    at x (c:/ext/apo/extension.js:10:5)';
  const theirs = new Error('outra');
  theirs.stack = 'Error: outra\n    at y (c:/ext/outra/main.js:1:1)';
  proc.emit('unhandledRejection', theirs);
  assert.equal(logs.length, 0);
  proc.emit('unhandledRejection', ours);
  proc.emit('unhandledRejection', ours);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /\[erro inesperado\] promessa sem tratamento: quebrou/);
  assert.deepEqual(notes, ['quebrou']);
  t += 61000;
  proc.emit('uncaughtExceptionMonitor', ours);
  assert.equal(notes.length, 2);
  g.dispose();
  assert.equal(proc.listenerCount('unhandledRejection'), 0);
  assert.equal(isOurs(ours, 'C:/ext/apo-outra'), false, 'pasta com o mesmo começo não conta');
});
