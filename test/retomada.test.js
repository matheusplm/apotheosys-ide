'use strict';
// Fase 2: diário do turno (passos e agentes) para retomar sem recomeçar, e trava de arquivo entre
// agentes irmãos no guarda do Claude Code.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { InflightStore, resumePrompt } = require('../inflight');
const { checkLock } = require('../mcp/hooks/guard');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'apo-retomada-'));

test('diário: passos e agentes vão para o disco e a retomada diz o que não refazer', () => {
  const dir = tmp();
  try {
    const st = new InflightStore(dir);
    st.start('s1', { text: 'refatora o sistema de fases', cwd: dir, engine: 'claude' });
    st.setCheckpoint('s1', 'cp-123');
    st.step('s1', 'read: Read lib/levels.dart');
    st.step('s1', 'read: Read lib/levels.dart'); // repetido seguido não duplica
    st.agent('s1', { id: 'a1', role: 'Explore', task: 'mapear onde as fases são carregadas', engine: 'claude', status: 'running', activity: 'Grep loadLevel' });
    st.agent('s1', { id: 'a1', status: 'done', result: 'Fases carregadas em level_loader.dart:40 e game.dart:12.' });
    st.agent('s1', { id: 'a2', role: 'general-purpose', task: 'migrar fases 1 a 20 para JSON', status: 'running', activity: 'Edit assets/levels/01.json', files: ['assets/levels/01.json'] });
    st.agent('s1', { id: 'a2', activity: 'Edit assets/levels/02.json', files: ['assets/levels/02.json'] });
    st.flushDiary('s1', true);
    // outra "janela" (processo que já morreu) lê o que ficou no disco
    const all = new InflightStore(dir).read();
    const e = all.s1;
    assert.equal(e.cpId, 'cp-123');
    assert.deepEqual(e.steps, ['read: Read lib/levels.dart']);
    assert.equal(e.agents.a1.status, 'done');
    assert.deepEqual(e.agents.a2.files, ['assets/levels/01.json', 'assets/levels/02.json']);
    const p = resumePrompt({ ...e, files: ['assets/levels/01.json', 'assets/levels/02.json'] });
    assert.match(p, /JÁ TERMINARAM[\s\S]*mapear onde as fases[\s\S]*level_loader\.dart:40/);
    assert.match(p, /INTERROMPIDOS[\s\S]*migrar fases 1 a 20[\s\S]*Edit assets\/levels\/01\.json → Edit assets\/levels\/02\.json/);
    assert.match(p, /não releia o projeto do zero/);
    // turno novo na mesma sessão começa com diário limpo
    st.start('s1', { text: 'outra coisa', cwd: dir });
    st.step('s1', 'execute: npm test');
    st.flushDiary('s1', true);
    const again = new InflightStore(dir).read().s1;
    assert.deepEqual(again.steps, ['execute: npm test']);
    assert.deepEqual(again.agents, {});
    st.clear('s1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('trava de arquivo: agente irmão é barrado; o dono e o orquestrador seguem; a trava expira', () => {
  const sess = `teste-trava-${process.pid}-${Date.now()}`;
  const lockFile = path.join(os.tmpdir(), 'apotheosys-guard', `${sess}.locks.json`);
  try {
    const file = path.join(os.tmpdir(), 'projeto', 'lib', 'game.dart');
    const ev = (agent, type) => ({ session_id: sess, agent_id: agent, agent_type: type, tool_name: 'Edit', tool_input: { file_path: file } });
    const t0 = 1_000_000;
    assert.equal(checkLock(ev('A', 'general-purpose'), t0), null);
    assert.equal(checkLock(ev('A', 'general-purpose'), t0 + 1000), null); // o dono continua
    const why = checkLock(ev('B', 'Explore'), t0 + 2000);
    assert.match(why, /Outro agente \(general-purpose\) está editando "game\.dart"/);
    assert.match(why, /no seu resumo final/);
    // orquestrador (sem agent_id) nunca é barrado
    assert.equal(checkLock({ session_id: sess, tool_name: 'Write', tool_input: { file_path: file } }, t0 + 3000), null);
    // outro arquivo está livre
    assert.equal(checkLock({ ...ev('B'), tool_input: { file_path: path.join(os.tmpdir(), 'projeto', 'lib', 'ads.dart') } }, t0 + 3000), null);
    // 5 min sem o dono editar: a trava cai
    assert.equal(checkLock(ev('B', 'Explore'), t0 + 1000 + 5 * 60 * 1000 + 1), null);
  } finally {
    fs.rmSync(lockFile, { force: true });
  }
});

test('orçamento por agente: estoura por passos, dá folga para fechar e depois só deixa responder', () => {
  const { checkBudget, budgetFromArgs } = require('../mcp/hooks/guard');
  const sess = `teste-orc-${process.pid}-${Date.now()}`;
  const dir = path.join(os.tmpdir(), 'apotheosys-guard');
  try {
    const b = budgetFromArgs(['x.js', '--agent-steps', '5', '--agent-ctx', '1000000000', '--agent-min', '60']);
    assert.equal(b.steps, 5);
    const ev = { session_id: sess, agent_id: 'ag1', tool_name: 'Read' };
    const t0 = 2_000_000;
    for (let i = 1; i <= 5; i++) assert.equal(checkBudget(ev, b, t0 + i, 0), null, `passo ${i}`);
    assert.match(checkBudget(ev, b, t0 + 6, 0), /ORÇAMENTO: este agente chegou a 6 passos \(limite 5\)/);
    for (let i = 7; i <= 6 + b.grace; i++) assert.equal(checkBudget(ev, b, t0 + i, 0), null, `folga ${i}`);
    assert.match(checkBudget(ev, b, t0 + 99, 0), /^\[Apotheosys, regra do ambiente[\s\S]*ferramentas estão bloqueadas/);
    // o orquestrador e outro agente não são afetados
    assert.equal(checkBudget({ session_id: sess, tool_name: 'Read' }, b, t0, 0), null);
    assert.equal(checkBudget({ ...ev, agent_id: 'ag2' }, b, t0, 0), null);
    // contexto grande estoura antes dos passos
    assert.match(checkBudget({ ...ev, agent_id: 'ag3' }, { ...b, ctx: 120000 }, t0, 202000), /202k tokens de contexto \(limite 120k\)/);
    // tempo
    const evT = { ...ev, agent_id: 'ag4' };
    assert.equal(checkBudget(evT, b, t0, 0), null);
    assert.match(checkBudget(evT, b, t0 + 61 * 60000, 0), /61 min rodando \(limite 60\)/);
  } finally {
    for (const f of fs.readdirSync(dir)) if (f.startsWith(sess)) fs.rmSync(path.join(dir, f), { force: true });
  }
});

test('orçamento lê o contexto real do agente no transcript dele', () => {
  const { agentContext } = require('../mcp/hooks/guard');
  const dir = tmp();
  try {
    const sub = path.join(dir, 'sess1', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    const line = (r) => JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 2, cache_creation_input_tokens: 500, cache_read_input_tokens: r, output_tokens: 10 } } });
    fs.writeFileSync(path.join(sub, 'agent-abc.jsonl'), [line(50000), line(201588)].join('\n') + '\n');
    assert.equal(agentContext({ transcript_path: path.join(dir, 'sess1.jsonl'), session_id: 'sess1', agent_id: 'abc' }), 2 + 500 + 201588);
    assert.equal(agentContext({ transcript_path: path.join(dir, 'sess1.jsonl'), session_id: 'sess1', agent_id: 'nao-existe' }), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('regra: guarda recusa agente em segundo plano e deixa o de primeiro plano', () => {
  const { checkBackgroundAgent } = require('../mcp/hooks/guard');
  assert.match(checkBackgroundAgent('Agent', { prompt: 'x', run_in_background: true }), /primeiro plano/);
  assert.match(checkBackgroundAgent('Task', { prompt: 'x', run_in_background: true }), /sem run_in_background/);
  assert.equal(checkBackgroundAgent('Agent', { prompt: 'x' }), null);
  assert.equal(checkBackgroundAgent('Bash', { command: 'npm test', run_in_background: true }), null); // comando em segundo plano não é agente
});
