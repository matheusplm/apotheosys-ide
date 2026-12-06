'use strict';
// Porta de entrada: um modelo barato lê o pedido antes do orquestrador.
const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('../gate');

test('porta: só pedido simples passa por ela; trabalho, imagem, comando e tarefa em andamento vão direto', () => {
  const s = (text, extra) => gate.shouldGate({ text, ...(extra || {}) });
  assert.equal(s('o que é um closure em javascript?').gate, true);
  assert.equal(s('oi, tudo bem?').gate, true);
  // construção e arquitetura: orquestrador direto, sem gastar a consulta
  assert.equal(s('implementa o login com google nas telas de auth e atualiza os testes').gate, false);
  assert.equal(s('revisa a arquitetura do módulo de pagamentos').gate, false);
  // continuação de tarefa não volta para a porta (ela responderia sem o contexto)
  assert.equal(s('e o CORS?', { previousTier: 'construcao' }).gate, false);
  assert.equal(s('o que é um closure?', { images: 1 }).reason, 'com imagem');
  assert.equal(s('/compactar').reason, 'comando');
  assert.equal(s('pergunta qualquer?', { opts: { agentFollowUp: true } }).reason, 'pedido interno');
  assert.equal(s('pergunta qualquer?', { hasNote: true }).gate, false);
  assert.equal(s('x'.repeat(gate.MAX_CHARS + 1)).reason, 'pedido longo');
  assert.equal(s('   ').reason, 'vazio');
});

test('porta: resposta do modelo vira um caminho seguro; qualquer coisa estranha vai para o orquestrador', () => {
  assert.deepEqual(gate.parseGate({ rota: 'responder', resposta: 'Closure é uma função que lembra o escopo onde nasceu.' }), { route: 'responder', answer: 'Closure é uma função que lembra o escopo onde nasceu.' });
  assert.deepEqual(gate.parseGate({ rota: 'subir' }), { route: 'subir', answer: '' });
  assert.deepEqual(gate.parseGate({ rota: 'orquestrar', resposta: 'ignorada' }), { route: 'orquestrar', answer: '' });
  // "responder" sem texto não deixa o usuário sem resposta: sobe para o orquestrador
  assert.deepEqual(gate.parseGate({ rota: 'responder', resposta: '  ' }), { route: 'subir', answer: '' });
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
