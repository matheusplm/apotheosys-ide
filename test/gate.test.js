'use strict';
// Porta de entrada: um modelo barato lê o pedido antes do orquestrador.
const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../gate');

test('porta: responde perguntas simples e deixa pedidos claros seguirem direto', () => {
  const s = (text, extra) => gate.shouldGate({ text, ...(extra || {}) });
  assert.deepEqual([s('o que é um closure em javascript?').gate, s('o que é um closure em javascript?').canAnswer], [true, true]);
  assert.equal(s('oi, tudo bem?').gate, true);
  for (const t of ['implementa o login com google nas telas de auth e atualiza os testes', 'revisa a arquitetura do módulo de pagamentos']) {
    assert.equal(s(t).gate, false, t);
  }
  assert.equal(s('Somente leitura. Abra src/labels.js e diga o valor de RELEASE_MARKER. Não altere arquivos.').direct, true);
  assert.equal(s('x'.repeat(gate.MAX_CHARS + 1)).canAnswer, false);
  assert.equal(s('o que é um closure?', { images: 1 }).gate, false);
  assert.equal(s('e o CORS?', { previousTier: 'construcao' }).gate, false);
  assert.equal(s('/compactar').reason, 'comando');
  assert.equal(s('pergunta qualquer?', { opts: { agentFollowUp: true } }).reason, 'pedido interno');
  assert.equal(s('pergunta qualquer?', { opts: { isVerifyFix: true } }).gate, false);
  assert.equal(s('   ').reason, 'vazio');
});

test('porta: no modo "todas as IAs" ela também escolhe o orquestrador, só entre as IAs oferecidas', () => {
  const eng = ['claude', 'gpt', 'gemini'];
  const p = gate.gatePrompt('resume o README', [], eng);
  assert.ok(p.includes('"orquestrador":"claude|gpt|gemini"'));
  assert.doesNotMatch(gate.gatePrompt('oi', [], []), /orquestrador/);
  assert.equal(gate.parseGate({ rota: 'subir', orquestrador: 'Gemini' }, eng).engine, 'gemini');
  assert.equal(gate.parseGate({ rota: 'orquestrar', orquestrador: 'gpt' }, ['claude']).engine, null);
  assert.equal(gate.parseGate({ rota: 'orquestrar', orquestrador: 'claude' }).engine, null);
  assert.equal(gate.parseGate({ rota: 'responder', resposta: 'oi', orquestrador: 'claude' }, eng).engine, null);
  assert.equal(gate.parseGate({ rota: 'lixo', orquestrador: 'claude' }, eng).engine, null);
});

test('porta: resposta do modelo vira um caminho seguro; qualquer coisa estranha vai para o orquestrador', () => {
  assert.deepEqual(gate.parseGate({ rota: 'responder', resposta: 'Closure é uma função que lembra o escopo onde nasceu.' }), { route: 'responder', answer: 'Closure é uma função que lembra o escopo onde nasceu.', engine: null });
  assert.deepEqual(gate.parseGate({ rota: 'subir' }), { route: 'subir', answer: '', engine: null });
  assert.deepEqual(gate.parseGate({ rota: 'orquestrar', resposta: 'ignorada' }), { route: 'orquestrar', answer: '', engine: null });
  // "responder" sem texto não deixa o usuário sem resposta: sobe para o orquestrador
  assert.deepEqual(gate.parseGate({ rota: 'responder', resposta: '  ' }), { route: 'subir', answer: '', engine: null });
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
  assert.match(p, /Na dúvida, escolha "orquestrar"/);
  assert.match(p, /escolher tecnologia ou arquitetura/);
  let asked = '';
  const r = await gate.runGate(async (prompt) => ((asked = prompt), { rota: 'responder', resposta: 'Hook é ...' }), {}, 'oi', []);
  assert.equal(r.route, 'responder');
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
