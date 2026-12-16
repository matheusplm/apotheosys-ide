'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { turnsOf, buildSpendReport, formatSpendReport } = require('../spend-report');

const DAY = 864e5;
const T0 = Date.UTC(2026, 10, 1);

function session(id, turns, updated) {
  const events = [];
  for (const t of turns) {
    events.push({ type: 'user', text: 'x' });
    if (t.engine) events.push({ type: 'update', update: { sessionUpdate: 'engine_selected', engine: t.engine } });
    (t.reads || []).forEach((p, i) => events.push({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: `${id}-${events.length}-${i}`, kind: 'read', locations: [{ path: p }] } }));
    for (let i = 0; i < (t.edits || 0); i++) events.push({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: `${id}-e${events.length}`, kind: 'edit' } });
    if (t.agent) events.push({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId: `${id}-a${events.length}`, kind: 'agent' } });
    events.push({ type: 'turnEnd', engine: t.turnEngine, at: t.at, usage: { input: 10, cacheRead: t.cache || 0, output: t.out || 0 } });
  }
  return { id, title: `conversa ${id}`, updated: updated || T0, events };
}

test('turnsOf conta ferramentas, agentes e releituras do mesmo arquivo no pedido', () => {
  const s = session('a', [{ at: T0, reads: ['C:\\x\\a.js', 'c:/x/a.js', 'b.js', 'c:/x/a.js'], edits: 2, agent: true, cache: 90, out: 0, engine: 'agy' }]);
  const [t] = turnsOf(s);
  assert.equal(t.tools, 6);
  assert.equal(t.agents, 1);
  assert.equal(t.rereads, 2);
  assert.deepEqual(t.reread, { 'c:/x/a.js': 2 });
  assert.equal(t.tokens, 100);
  assert.equal(t.engine, 'gemini');
});

test('pedido sem hora usa a data da conversa; pedido sem tokens não conta', () => {
  const s = session('b', [{ cache: 0, out: 0 }, { at: 0, cache: 5 }], T0 + 3 * DAY);
  s.events[s.events.length - 1].usage = { input: 0 };
  const turns = turnsOf(session('c', [{ cache: 5 }], T0 + 3 * DAY));
  assert.equal(turns[0].at, T0 + 3 * DAY);
  assert.equal(turns[0].dated, false);
  assert.equal(turnsOf(s).length, 1);
});

test('relatório separa antes e depois da data e aponta melhora', () => {
  const before = Array.from({ length: 6 }, (_, i) => ({ at: T0 + i * 1000, cache: 990, out: 0, reads: ['a', 'a', 'a'], turnEngine: 'claude' }));
  const after = Array.from({ length: 6 }, (_, i) => ({ at: T0 + 2 * DAY + i * 1000, cache: 490, out: 0, reads: ['a'], turnEngine: 'claude' }));
  const r = buildSpendReport([session('s1', before), session('s2', after)], { since: T0 - DAY, splitAt: T0 + DAY, until: T0 + 5 * DAY });
  assert.equal(r.before.turns, 6);
  assert.equal(r.after.turns, 6);
  assert.equal(r.before.meanTokens, 1000);
  assert.equal(r.after.meanTokens, 500);
  assert.equal(r.before.rereadsPerTurn, 2);
  assert.equal(r.after.rereadsPerTurn, 0);
  assert.equal(r.top[0].id, 's1');
  const md = formatSpendReport(r, { claude: 'Claude' });
  assert.match(md, /Tokens por pedido \(média\) \| 1 mil \| 500 \(-50% melhor\)/);
  assert.match(md, /\| Claude \|/);
  assert.doesNotMatch(md, /comparação ainda não é confiável/);
});

test('relatório avisa quando um período tem poucos pedidos e ignora o que está fora do intervalo', () => {
  const r = buildSpendReport([session('s', [{ at: T0, cache: 5 }, { at: T0 - 10 * DAY, cache: 5 }])], { since: T0 - DAY, splitAt: T0 + DAY, until: T0 + 2 * DAY });
  assert.equal(r.before.turns, 1);
  assert.match(formatSpendReport(r), /comparação ainda não é confiável/);
});

test('relatório soma os agentes como o histórico e mantém a atribuição por IA', () => {
  const { addSpend } = require('../sessions');
  const ev = { type: 'turnEnd', engine: 'claude', at: T0, usage: { input: 100 }, agents: { codex: { tokens: 900, cacheRead: 0 } } };
  const s = { id: 'g', events: [{ type: 'user', text: 'x' }, ev] };
  addSpend(s, ev);
  const [t] = turnsOf(s);
  assert.equal(s.spend.tokens, 1000);
  assert.equal(t.tokens, 1000);
  const r = buildSpendReport([s], { since: T0 - DAY, splitAt: T0 + DAY, until: T0 + 2 * DAY });
  assert.equal(r.before.byEngine.claude.tokens, 100);
  assert.equal(r.before.byEngine['codex (agentes)'].tokens, 900);
});

test('pedido com gasto só dos agentes aparece no relatório', () => {
  const ev = { type: 'turnEnd', engine: 'claude', at: T0, usage: null, agents: { agy: { tokens: 900 } } };
  const [t] = turnsOf({ id: 'h', events: [{ type: 'user', text: 'x' }, ev] });
  assert.equal(t.tokens, 900);
  assert.deepEqual(Object.keys(t.agentSpend), ['gemini (agentes)']);
});

test('relatório atribui o consumo ao provedor de cada trecho após uma retomada', () => {
  const s = session('retomada', [{ at: T0, turnEngine: 'claude' }]);
  s.events.at(-1).usage = { input: 100, byEngine: { agy: { tokens: 50 }, gemini: { tokens: 10 }, claude: { tokens: 40 } } };
  const r = buildSpendReport([s], { since: T0 - DAY, splitAt: T0 + DAY, until: T0 + 2 * DAY });
  assert.equal(r.before.tokens, 100);
  assert.deepEqual(r.before.byEngine, { gemini: { tokens: 60, turns: 1 }, claude: { tokens: 40, turns: 1 } });
});
