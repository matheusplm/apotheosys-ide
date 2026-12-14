'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const frente = (scope) => ({ titulo: scope, escopo: scope, objetivo: 'Verificar referências' });
const reply = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });

async function runTree(frentes, respond, ctx = {}) {
  const { runDelegationTree } = await import('../mcp/lib/delegation-tree.mjs');
  const events = [];
  const result = await runDelegationTree({
    args: { prompt: 'Valide o projeto', frentes }, ctx, rootId: 'test-tree', deadline: Date.now() + 60000,
    onState: (event) => events.push(event),
    runNode(args, worker) {
      assert.equal(args.com_contexto, false);
      assert.equal(args.nova_conversa, true);
      assert.equal(args.escalar, false);
      assert.equal(args.mode, 'plan');
      assert.equal(worker.treeWorker, true);
      worker.onStart();
      return respond(/^Escopo: (.+)$/m.exec(args.prompt)[1], args.prompt);
    },
  });
  return { ...result, events };
}

test('frentes irmãs não podem revisar a mesma área', async () => {
  await assert.rejects(runTree([frente('src'), frente('SRC/ui')], () => assert.fail()), /sem sobreposição/);
});

test('subdivisão inválida vira pendência e a falha de cota local conserva os achados', async () => {
  const attempted = [];
  const state = await runTree([frente('assets'), frente('tools')], (scope) => {
    attempted.push(scope);
    if (scope === 'assets') return reply({ resultado: 'Referências localizadas.', frentes: [frente('assets/b'), frente('lib/l10n')] });
    return { isError: true, content: [{ type: 'text', text: 'Cota esgotada' }], _meta: { apotheosysQuota: { key: 'gpt', resetAt: 100 } } };
  });
  assert.deepEqual(attempted, ['assets', 'tools']);
  assert.equal(state.failed, false);
  assert.equal(state.quota, undefined);
  assert.match(state.report, /Referências localizadas/);
  assert.match(state.report, /escopo menor/);
  assert.match(state.report, /Cota esgotada/);
});

test('a árvore limita a expansão, encaminha o parcial aos filhos e lista todas as frentes', async () => {
  const called = [];
  const state = await runTree([frente('assets'), frente('tools'), frente('lib')], (scope, prompt) => {
    called.push(scope);
    if (scope.includes('/')) assert.match(prompt, /O agente pai já confirmou: Evidência/);
    return reply({
      resultado: `Evidência ${scope}. ${'x'.repeat(440)}`,
      frentes: ['a', 'b', 'c'].map(name => frente(`${scope}/${name}`)),
    });
  });
  assert.equal(called.length, 12);
  assert.match(state.report, /atingiu o limite/);
  assert.ok(state.report.length <= 6000);
  for (const scope of called) assert.ok(state.report.includes(`(${scope})`));
});

test('cancelar a árvore durante o trabalho impede uma próxima onda', async () => {
  const ctx = { cancelled: false };
  const called = [];
  const state = await runTree([frente('assets'), frente('tools')], async (scope) => {
    called.push(scope);
    ctx.cancelled = true;
    return reply({ frentes: [frente(`${scope}/a`), frente(`${scope}/b`)] });
  }, ctx);
  assert.deepEqual(called, ['assets']);
  assert.equal(state.failed, true);
  assert.match(state.report, /cancelada/);
});
