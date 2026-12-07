'use strict';
// Faxina de regras e skills: aponta o que merece revisão.
const test = require('node:test');
const assert = require('node:assert/strict');
const { hygiene } = require('../kb-hygiene');

test('faxina: aponta regra e skill criadas pela IA, skill citada que não existe ou está desligada, e repetidas', () => {
  const rules = [
    { id: 'r1', text: 'Antes de delegar trabalho fora do projeto, use a skill liberar-pasta-fora-do-projeto.', source: 'ia' },
    { id: 'r2', text: 'Siga a skill skill-que-sumiu ao publicar.' },
    { id: 'r3', text: 'Use a skill gemini-design para telas.' },
    { id: 'r4', text: 'Nunca faça commit ou push do repositório sem eu pedir explicitamente.' },
    { id: 'r5', text: 'Nunca faça commit nem push do repositório sem eu pedir.' },
    { id: 'r6', text: 'regra desligada da IA', source: 'ia', enabled: false },
  ];
  const skills = [
    { name: 'liberar-pasta-fora-do-projeto', description: 'libera pasta', author: 'ia', enabled: true },
    { name: 'gemini-design', description: 'design com gemini', author: 'externo', enabled: false },
  ];
  const h = hygiene({ rules, skills });
  assert.match(h.rules.r1.join(), /criada pela IA/);
  assert.match(h.rules.r2.join(), /skill-que-sumiu", que não existe/);
  assert.match(h.rules.r3.join(), /gemini-design", que está desligada/);
  assert.match(h.rules.r5.join(), /parecida com/);
  assert.equal(h.rules.r4, undefined);
  assert.equal(h.rules.r6, undefined, 'regra desligada não entra');
  assert.match(h.skills['liberar-pasta-fora-do-projeto'].join(), /criada pela IA/);
  assert.equal(hygiene({}).count, 0);
});
