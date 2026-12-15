'use strict';
// Porta de entrada: um modelo barato lê o pedido antes do orquestrador.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gate = require('../gate');
const { projectContext } = require('../lib/gate-context');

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
  assert.deepEqual(gate.parseGate({ rota: 'responder', resposta: ' 2 ' }), { route: 'responder', answer: '2', engine: null });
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

test('porta: pesquisa explícita e informação localizável seguem para investigação', async () => {
  assert.equal(gate.requestsDiscovery('pesquisa aí!'), true);
  assert.equal(gate.requestsDiscovery('não precisa pesquisar na internet'), false);
  const ask = async () => ({ rota: 'perguntar', resposta: 'Onde está o simulador? Informe o caminho do projeto ou o comando para iniciar.' });
  const research = await gate.runGate(ask, {}, 'pesquisa aí!', []);
  assert.equal(research.route, 'orquestrar');
  assert.match(research.reason, /pesquisa/);
  assert.equal(research.answer, '');
  const project = await gate.runGate(ask, {}, 'use o simulador que já construí', [], [], 1000, undefined, { hasWorkspace: true });
  assert.equal(project.route, 'orquestrar');
  assert.match(project.reason, /procurar no projeto/);
  assert.equal((await gate.runGate(async () => ({ rota: 'perguntar', resposta: 'Qual opção você quer aprovar?' }), {},
    'publique conforme a escolha', [], [], 1000, undefined, { hasWorkspace: true })).route, 'perguntar');
});

test('porta: começa com as mensagens recentes e busca a referência antes de reescrever', async () => {
  const recent = [
    { role: 'assistant', text: 'Assunto distante sem relação com o pedido.' },
    { role: 'user', text: 'A IA desenvolveu o mobile-preview para o Ponto de Volta.' },
    { role: 'assistant', text: 'O simulador web está na pasta mobile-preview.' },
    { role: 'user', text: 'Segue com o app Android.' },
    { role: 'assistant', text: 'Os recursos de tela foram revisados.' },
    { role: 'user', text: 'Use aquele simulador do Ponto de Volta.' },
    { role: 'assistant', text: 'Vou conferir o ambiente.' },
  ];
  const prompts = [];
  const lookups = [];
  const result = await gate.runGate(async (prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) {
      assert.match(prompt, /Use aquele simulador do Ponto de Volta/);
      assert.doesNotMatch(prompt, /A IA desenvolveu o mobile-preview/);
      return { rota: 'buscar_contexto', consulta: 'Ponto de Volta simulador mobile-preview' };
    }
    assert.match(prompt, /A IA desenvolveu o mobile-preview/);
    assert.match(prompt, /Pastas encontradas para conferir/);
    return { rota: 'melhorar', prompt: 'Localize o simulador web mobile-preview desenvolvido para o Ponto de Volta e informe como iniciá-lo.' };
  }, {}, 'pesquisa aí', recent, [], 1000, undefined, {
    lookupProjects: async () => ['Pastas encontradas para conferir: Ponto de Volta/front/mobile-preview'],
    onContext: (lookupsDone) => lookups.push(lookupsDone),
  });
  assert.equal(prompts.length, 2);
  assert.deepEqual(lookups, [1]);
  assert.equal(result.route, 'melhorar');
  assert.match(result.prompt, /Localize o simulador web mobile-preview/);
});

test('porta: lookup de projeto nomeado respeita a raiz liberada e encontra o mobile-preview', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-gate-projects-'));
  const workspace = path.join(root, 'Jogo');
  const project = path.join(root, 'Ponto de Volta');
  const preview = path.join(project, 'front', 'mobile-preview');
  fs.mkdirSync(workspace);
  fs.mkdirSync(preview, { recursive: true });
  assert.deepEqual(await projectContext('simulador do Ponto de Volta', { workspace, projects: [project] }), []);
  const found = await projectContext('simulador do Ponto de Volta', { workspace, projects: [project], directories: [project] });
  assert.equal(found.length, 1);
  assert.ok(found[0].includes(path.join('front', 'mobile-preview')));
});

test('porta: esclarecimento pendente permite nova dúvida geral e preserva referências do projeto', async () => {
  const recent = [
    { role: 'user', text: 'Arruma o preview do app.' },
    { role: 'assistant', text: 'Qual app?', gateClarification: true },
  ];
  const answer = async () => ({ rota: 'responder', resposta: 'Resposta direta.' });
  for (const question of ['quanto é 1+1?', 'me explica como funciona um índice no PostgreSQL']) {
    assert.equal((await gate.runGate(answer, {}, question, recent)).route, 'responder');
  }
  for (const followUp of ['foi o do Ponto de Volta', 'onde ele fica?', 'qual índice é usado no nosso projeto?']) {
    assert.notEqual((await gate.runGate(answer, {}, followUp, recent)).route, 'responder');
  }
});

test('porta: aceite da etapa 1 (dúvida geral, pergunta do projeto, continuação e frase avulsa)', async () => {
  // dúvida geral completa: respondida na porta, só com a última troca como contexto
  const recent = [
    { role: 'user', text: 'Mensagem antiga sobre deploy.' },
    { role: 'assistant', text: 'Resposta antiga sobre deploy.' },
    { role: 'user', text: 'valeu' },
    { role: 'assistant', text: 'De nada.' },
  ];
  let asked = '';
  const general = await gate.runGate(async (prompt) => ((asked = prompt), { rota: 'responder', resposta: '1+1 = 2.' }), {}, 'quanto é 1+1?', recent);
  assert.deepEqual(general, { route: 'responder', answer: '1+1 = 2.', engine: null });
  assert.match(asked, /"responder": dúvida geral e autossuficiente/);
  assert.doesNotMatch(asked, /deploy/);
  assert.match(asked, /Usuário: valeu/);
  const postgres = await gate.runGate(async () => ({ rota: 'responder', resposta: 'Um índice B-tree...' }), {}, 'agora me explica como funciona um índice no PostgreSQL?', recent);
  assert.equal(postgres.route, 'responder');

  // pergunta sobre o projeto: nunca respondida de cabeça; a revisão segue para o orquestrador
  const question = 'O índice da tabela `users` do nosso projeto cobre a busca por e-mail?';
  assert.equal(gate.dependsOnProject(question), true);
  const guessed = await gate.runGate(async () => ({ rota: 'responder', resposta: 'Sim.' }), {}, question, []);
  assert.equal(guessed.route, 'orquestrar');
  assert.match(guessed.reason, /depende do projeto/);
  const reviewed = await gate.runGate(async () => ({ rota: 'melhorar', prompt: 'Verifique a definição do índice da tabela `users` e a consulta real de busca por e-mail no projeto. Informe se o índice cobre a consulta, sem alterar nada.' }), {}, question, []);
  assert.equal(reviewed.route, 'melhorar');
  assert.match(gate.gatePrompt(question, []), /"Do nosso projeto" pede evidência local/);

  // com anexo, a porta não responde o que não viu
  const attached = await gate.runGate(async () => ({ rota: 'responder', resposta: 'É um gato.' }), {}, 'o que é isso?', [], [], 1000, undefined, { hasAttachments: true });
  assert.equal(attached.route, 'orquestrar');

  // continuação: começa pelas mensagens recentes e não responde de cabeça
  const work = [
    { role: 'user', text: 'Precisamos descobrir por que o checkout falha no Safari.' },
    { role: 'assistant', text: 'O erro aparece em src/checkout/pay.ts ao chamar o Stripe.' },
  ];
  let continued = '';
  const next = await gate.runGate(async (prompt) => ((continued = prompt), { rota: 'responder', resposta: 'Pesquisei.' }), {}, 'pesquisa aí', work);
  assert.match(continued, /checkout falha no Safari/);
  assert.equal(next.route, 'melhorar');
  assert.match(next.prompt, /pesquisa aí[\s\S]*checkout falha no Safari/);

  // frase avulsa sem alvo: pergunta curta
  const loose = await gate.runGate(async () => ({ rota: 'perguntar', resposta: 'O que você quer arrumar?' }), {}, 'arruma aquilo', []);
  assert.deepEqual(loose, { route: 'perguntar', answer: 'O que você quer arrumar?', engine: null });
  assert.match(gate.gatePrompt('arruma aquilo', []), /pedido avulso e incompleto, sem relação identificável/);
});
