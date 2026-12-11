'use strict';
// Porta de entrada: um modelo barato lê o pedido antes do orquestrador.
const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../gate');

test('porta: revisa implementação, leitura, continuação e pedidos com anexo', () => {
  const s = (text, extra) => gate.shouldGate({ text, ...(extra || {}) });
  assert.equal(s('o que é um closure em javascript?').gate, true);
  assert.equal(s('oi, tudo bem?').gate, true);
  for (const t of ['implementa o login com google nas telas de auth e atualiza os testes', 'revisa a arquitetura do módulo de pagamentos']) {
    assert.equal(s(t).gate, true, t);
  }
  assert.equal(s('Somente leitura. Abra src/labels.js e diga o valor de RELEASE_MARKER. Não altere arquivos.').gate, true);
  assert.equal(s('x'.repeat(1000)).gate, true);
  assert.equal(s('o que é isso?', { images: 1 }).hasAttachments, true);
  assert.equal(s('o que é isso?', { images: 1 }).gate, true);
  assert.equal(s('@gpt revise a integração').gate, true);
  assert.equal(s('continua', { previousTier: 'construcao' }).gate, true);
  assert.equal(s('/compactar').reason, 'comando');
  assert.equal(s('pergunta qualquer?', { opts: { agentFollowUp: true } }).reason, 'pedido interno');
  assert.equal(s('pergunta qualquer?', { opts: { isVerifyFix: true } }).gate, false);
  assert.equal(s('   ').reason, 'vazio');
});

test('porta: no modo "todas as IAs" ela também escolhe o orquestrador, só entre as IAs oferecidas', () => {
  const eng = ['claude', 'gpt', 'gemini'];
  const p = gate.gatePrompt('resume o README', [], eng);
  assert.ok(p.includes('"orquestrador":"claude|gpt|gemini"'));
  assert.doesNotMatch(gate.gatePrompt('oi', [], []), /"orquestrador"/);
  assert.equal(gate.parseGate({ rota: 'subir', orquestrador: 'Gemini' }, eng).engine, 'gemini');
  assert.equal(gate.parseGate({ rota: 'orquestrar', orquestrador: 'gpt' }, ['claude']).engine, null);
  assert.equal(gate.parseGate({ rota: 'orquestrar', orquestrador: 'claude' }).engine, null);
  assert.equal(gate.parseGate({ rota: 'responder', resposta: 'oi', orquestrador: 'claude' }, eng).engine, null);
  assert.equal(gate.parseGate({ rota: 'lixo', orquestrador: 'claude' }, eng).engine, null);
});

test('porta: interpreta a revisão e encaminha respostas fora do formato', () => {
  assert.deepEqual(gate.parseGate({ rota: 'subir' }), { route: 'subir', answer: '', engine: null });
  assert.deepEqual(gate.parseGate({ rota: 'orquestrar', resposta: 'ignorada' }), { route: 'orquestrar', answer: '', engine: null });
  assert.deepEqual(gate.parseGate({ rota: 'melhorar', prompt: ' Corrija o checkout em auth.ts. ' }), { route: 'melhorar', prompt: 'Corrija o checkout em auth.ts.', answer: '', engine: null });
  assert.deepEqual(gate.parseGate({ rota: 'perguntar', resposta: 'Qual fluxo deve usar Google?' }), { route: 'perguntar', answer: 'Qual fluxo deve usar Google?', engine: null });
  for (const rota of ['responder', 'perguntar', 'melhorar']) assert.equal(gate.parseGate({ rota }).route, 'orquestrar');
  for (const bad of [null, undefined, 'texto', 42, {}, { rota: 'inventada' }, { rota: 5 }]) assert.equal(gate.parseGate(bad).route, 'orquestrar');
});

test('porta: o prompt leva o pedido e a última troca; o orquestrador fica sabendo do que a porta respondeu', async () => {
  const p = gate.gatePrompt('e o que é um hook?', [
    { role: 'user', text: 'o que é um componente react?' },
    { role: 'assistant', text: 'É uma função que devolve interface.' },
    { role: 'user', text: 'valeu' },
  ]);
  assert.match(p, /Pedido do usuário:\ne o que é um hook\?/);
  assert.match(p, /Usuário: valeu/);
  assert.doesNotMatch(p, /componente react/); // só as duas últimas mensagens
  assert.match(p, /descoberto lendo o projeto/);
  assert.match(p, /Preserve todos os requisitos/);
  let asked = '';
  const r = await gate.runGate(async (prompt) => ((asked = prompt), { rota: 'subir' }), {}, 'oi', []);
  assert.equal(r.route, 'subir');
  assert.match(asked, /Pedido do usuário:\noi/);
  assert.equal(gate.pendingNote([]), '');
  const note = gate.pendingNote([{ user: 'oi', answer: 'Olá!' }]);
  assert.match(note, /a porta de entrada[\s\S]*Usuário: oi\nResposta da porta de entrada: Olá!/);
});

test('porta: passou do limite de tempo, falha rápido para o fluxo seguir sem ela', async () => {
  const t0 = Date.now();
  let aborted = false;
  await assert.rejects(gate.runGate((_, { signal }) => new Promise(() => signal.addEventListener('abort', () => { aborted = true; })), {}, 'oi', [], [], 50), /demorou/);
  assert.equal(aborted, true);
  assert.ok(Date.now() - t0 < 2000);
  assert.equal((await gate.runGate(async () => ({ rota: 'subir' }), {}, 'oi', [], [], 50)).route, 'subir');
});
