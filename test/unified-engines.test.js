'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const { buildCodexArgs, codexMcpArgs, eventUpdates, CodexEngine, blocksToText, findRollout, rolloutInfo } = require('../engines/codex');
const { buildClaudeArgs } = require('../engines/claude');
const { GeminiEngine } = require('../engines/gemini');
const { createEngine, normalizeMcp, toClaudeMcpConfig, toAcpMcpServers, instanceOptions, toEvent, EngineRunner } = require('../engines/index');
const { UnifiedEngine, classify, forcedEngine, encodeResume, decodeResume, modelsFromChoices, routingText } = require('../engines/unified');
const { quotaOf, pickFallback, quotaStatus } = require('../limits');
const { unifiedChoice, parseClaudeUsage, parseGptRateLimits } = require('../providers');
const { orchestratorPrompt } = require('../orchestrator/prompt');

const DASH_RE = /[\u2013\u2014]/;

test('Claude usage lê 5h e semana com tempo decorrido, horário e percentual restante', () => {
  const parsed = parseClaudeUsage([
    'Current session: 5% used · 2h 4m of 5h · resets Dec 9, 5:50pm (America/Sao_Paulo)',
    'Current week (all models): 95% used · day 6 of 7 · resets Dec 10, 3pm (America/Sao_Paulo)',
    '- **Current week (Sonnet only):** 84,5% remaining · resets Dec 10, 3pm',
    'Current week (Opus only): —',
  ].join('\n'));
  assert.deepEqual(parsed.map(({ key, utilization, resets }) => [key, utilization, resets]), [
    ['five_hour', 0.05, 'Dec 9, 5:50pm (America/Sao_Paulo)'],
    ['seven_day', 0.95, 'Dec 10, 3pm (America/Sao_Paulo)'],
    ['seven_day_sonnet', 0.155, 'Dec 10, 3pm'],
  ]);
});
const SERVERS = [
  { name: 'apotheosys', command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\ext\\mcp\\apotheosys-server.mjs'], env: { APO_CWD: 'C:\\proj', APO_ACCESS: 'auto' } },
  { name: 'apotheosys-ide', command: 'node', args: ['ide.mjs'], env: [{ name: 'APO_IDE_URL', value: 'http://127.0.0.1:9' }, { name: 'APO_IDE_TOKEN', value: 'tok-fake' }] },
];

function silent() {}

function fakeInstanceFactory(log) {
  return (opts) => {
    const inst = {
      opts,
      sessionId: opts.resume || null,
      started: 0,
      cancelled: 0,
      disposed: 0,
      exited: false,
      script: null,
      async start() {
        inst.started++;
      },
      async prompt(blocks) {
        log.push({ opts, blocks });
        if (inst.script) return inst.script(inst, blocks);
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'olá ' } });
        opts.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 't1', name: 'Read', kind: 'read', status: 'pending' });
        opts.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mundo' } });
        inst.sessionId = inst.sessionId || 'sess-1';
        return { stopReason: 'end_turn', usage: { input: 1, output: 2 } };
      },
      cancel() {
        inst.cancelled++;
      },
      async setAutonomy(a) {
        opts.autonomy = a;
      },
      async setModel() {},
      dispose() {
        inst.disposed++;
        opts.onExit('fechado');
      },
    };
    return inst;
  };
}

function fakeMember(id, behavior) {
  const m = {
    id,
    sessionId: null,
    calls: [],
    async run(req) {
      m.calls.push(req);
      const out = await behavior(req, m);
      if (out && out.sessionId) m.sessionId = out.sessionId;
      return out;
    },
    dispose() {
      m.disposed = true;
    },
  };
  return m;
}

function answer(id, text) {
  return async (req) => {
    req.onEvent({ engine: id, type: 'text', text, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, engine: id } });
    return { engine: id, text, stopReason: 'end_turn', usage: { input: 1, output: 1 }, sessionId: `${id}-s` };
  };
}

function limitErr(id, msg) {
  return async () => {
    const e = new Error(msg || 'You have hit your usage limit');
    e.limit = true;
    e.engine = id;
    throw e;
  };
}

test('codex: monta args com sandbox, modelo, esforço, cwd, MCP em TOML e resume antes do stdin', () => {
  const { args, env, sandbox } = buildCodexArgs({ model: 'gpt-6-codex', effort: 'high', mode: 'auto', autonomy: 'auto', cwd: 'C:\\proj', mcpServers: normalizeMcp(SERVERS), resume: 'thread-9' });
  assert.equal(sandbox, 'workspace-write');
  assert.deepEqual(args.slice(0, 3), ['exec', '--json', '--skip-git-repo-check']);
  assert.ok(args.includes('-s') && args[args.indexOf('-s') + 1] === 'workspace-write');
  assert.equal(args[args.indexOf('-m') + 1], 'gpt-6-codex');
  assert.ok(args.includes('model_reasoning_effort="high"'));
  assert.equal(args[args.indexOf('-C') + 1], 'C:\\proj');
  assert.ok(args.includes('mcp_servers.apotheosys.command="C:\\\\Program Files\\\\nodejs\\\\node.exe"'));
  assert.ok(args.includes('mcp_servers.apotheosys.args=["C:\\\\ext\\\\mcp\\\\apotheosys-server.mjs"]'));
  assert.ok(args.some((a) => a.startsWith('mcp_servers.apotheosys.env=') && a.includes('"APO_CWD" = "C:\\\\proj"')));
  assert.ok(args.includes('mcp_servers.apotheosys-ide.env_vars=["APO_IDE_TOKEN"]'));
  assert.equal(args.some((a) => a.includes('tok-fake')), false);
  assert.equal(env.APO_IDE_TOKEN, 'tok-fake');
  assert.ok(args.indexOf('approval_policy="on-request"') > args.indexOf('resume'));
  assert.ok(args.includes('approvals_reviewer="auto_review"'));
  assert.equal(args.at(-1), '-');
});

test('codex: planejar e ask ficam só leitura, full libera tudo, valores perigosos são recusados', () => {
  assert.equal(buildCodexArgs({ mode: 'full', autonomy: 'planejar' }).sandbox, 'read-only');
  assert.equal(buildCodexArgs({ mode: 'ask', autonomy: 'auto' }).sandbox, 'read-only');
  const full = buildCodexArgs({ mode: 'full', autonomy: 'auto' });
  assert.ok(full.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  assert.equal(full.args.includes('-s'), false);
  assert.throws(() => buildCodexArgs({ model: '--evil' }), /inválido/);
  assert.throws(() => buildCodexArgs({ effort: 'turbo' }), /Esforço/);
  assert.deepEqual(codexMcpArgs([{ name: 'nome ruim', command: 'x' }]).args, []);
});

test('codex: converte eventos JSONL em atualizações no formato do chat', () => {
  const cmd = eventUpdates({ type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'npm test', status: 'in_progress' } });
  assert.equal(cmd[0].sessionUpdate, 'tool_call');
  assert.equal(cmd[0].kind, 'execute');
  const done = eventUpdates({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'npm test', exit_code: 1, aggregated_output: 'falhou' } });
  assert.equal(done[0].status, 'failed');
  assert.equal(done[0].rawOutput.output, 'falhou');
  const msg = eventUpdates({ type: 'item.completed', item: { id: 'i2', type: 'agent_message', text: 'pronto' } });
  assert.deepEqual(msg[0], { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pronto' } });
  const mcp = eventUpdates({ type: 'item.started', item: { id: 'i3', type: 'mcp_tool_call', server: 'claude', tool: 'ask_claude', arguments: { prompt: 'revise' } } });
  assert.equal(mcp[0].kind, 'claude');
  assert.equal(mcp[0].name, 'mcp__claude__ask_claude');
  const plan = eventUpdates({ type: 'item.updated', item: { id: 'i4', type: 'todo_list', items: [{ text: 'a', completed: true }, { text: 'b', completed: false }] } });
  assert.deepEqual(plan[0].entries.map((e) => e.status), ['completed', 'pending']);
  assert.equal(blocksToText([{ type: 'text', text: 'oi' }, { type: 'resource_link', name: 'a.js' }]), 'oi\n\n[Arquivo aberto no editor: a.js]');
});

test('codex: guarda thread_id, uso e falha do turno sem rodar o CLI', () => {
  const updates = [];
  const eng = new CodexEngine({ exe: 'codex', log: silent, onUpdate: (u) => updates.push(u), onExit: silent, autonomy: 'auto' });
  const turn = {};
  eng.handle(turn, { type: 'thread.started', thread_id: 'th-1' });
  eng.handle(turn, { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5, cached_input_tokens: 4 } });
  eng.handle(turn, { type: 'turn.failed', error: { message: "You've hit your usage limit" } });
  assert.equal(eng.sessionId, 'th-1');
  assert.equal(turn.usage.input_tokens, 10);
  assert.match(turn.failure, /usage limit/);
  // o contexto (usage_update) sai no fim do processo, lido do rollout; não no turn.completed
  assert.equal(updates.length, 0);
  assert.equal(eng.kind, 'gpt');
});

test('codex: modelo e contexto do turno vêm do rollout da thread', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-codex-'));
  try {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const dir = path.join(home, 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    fs.mkdirSync(dir, { recursive: true });
    const lines = [
      { type: 'session_meta', payload: { id: 'th-9' } },
      { type: 'turn_context', payload: { model: 'gpt-6.2-astra', effort: 'high' } },
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 900, output_tokens: 100, total_tokens: 1000 }, model_context_window: 400000 } } },
      { type: 'turn_context', payload: { model: 'gpt-6.2-sol', effort: 'low' } },
      { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 41000, output_tokens: 500, total_tokens: 41500 }, model_context_window: 272000 } } },
    ];
    fs.writeFileSync(path.join(dir, 'rollout-2026-12-04T10-00-00-th-9.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const file = findRollout('th-9', { CODEX_HOME: home });
    assert.ok(file && file.endsWith('th-9.jsonl'));
    assert.deepEqual(rolloutInfo(file), { model: 'gpt-6.2-sol', effort: 'low', context: 41500, window: 272000, totals: null });
    assert.equal(findRollout('../x', { CODEX_HOME: home }), null);
    const eng = new CodexEngine({ exe: 'codex', log: silent, onUpdate: silent, onExit: silent, env: { CODEX_HOME: home } });
    eng.sessionId = 'th-9';
    assert.equal(eng.turnInfo().model, 'gpt-6.2-sol');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('gpt: lê as janelas do account/rateLimits/read do Codex', () => {
  const now = Math.floor(Date.now() / 1000);
  const u = parseGptRateLimits({
    ordinaryUsageAllowed: true,
    rateLimits: { limitId: 'codex', primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: now + 3600 }, secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: now + 86400 }, planType: 'plus' },
    rateLimitsByLimitId: {
      codex: { limitId: 'codex', primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: now + 3600 }, secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: now + 86400 }, planType: 'plus' },
      astra: { limitId: 'astra', limitName: 'GPT-6.2-Astra', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: now + 600 }, secondary: null },
    },
  });
  assert.equal(u.ok, true);
  assert.equal(u.plan, 'Plus');
  assert.deepEqual(u.windows.map((w) => [w.key, w.utilization]), [['five_hour', 0.42], ['seven_day', 0.09]]);
  assert.equal(u.buckets[0].name, 'GPT-6.2-Astra');
  // o balde de um modelo só (100%) não trava o GPT inteiro
  assert.equal(quotaStatus('gpt', { subUsage: { gpt: u }, threshold: 0.99 }).exhausted, false);
  assert.equal(quotaStatus('gpt', { subUsage: { gpt: { ...u, blocked: true } }, threshold: 0.99 }).exhausted, true);
  assert.equal(parseGptRateLimits({}).ok, false);
  assert.equal(parseGptRateLimits({ rateLimits: { primary: { usedPercent: null } } }).ok, false);
});

test('claude: monta args de streaming com MCP em arquivo, resume e esforço', () => {
  const args = buildClaudeArgs({ model: 'opus', effort: 'high', resume: 'abc', autonomy: 'auto', systemPrompt: 'sp', tools: ['Read'], allowedTools: ['mcp__apotheosys'], addDirs: [os.tmpdir()] }, '/tmp/apo-mcp-x.json');
  assert.ok(args.includes('stream-json'));
  assert.equal(args[args.indexOf('--model') + 1], 'opus');
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(args[args.indexOf('--mcp-config') + 1], '/tmp/apo-mcp-x.json');
  assert.equal(args[args.indexOf('--resume') + 1], 'abc');
  assert.equal(args[args.indexOf('--effort') + 1], 'high');
  assert.equal(args[args.indexOf('--add-dir') + 1], os.tmpdir());
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__apotheosys');
  assert.throws(() => buildClaudeArgs({}), /model/);
  assert.throws(() => buildClaudeArgs({ model: 'opus', resume: '-x' }), /resume/);
});

test('contrato: converte MCP para Claude, ACP (agy) e instancia cada CLI com o formato certo', () => {
  const list = normalizeMcp(SERVERS);
  assert.deepEqual(list[1].env, { APO_IDE_URL: 'http://127.0.0.1:9', APO_IDE_TOKEN: 'tok-fake' });
  const cfg = toClaudeMcpConfig(list);
  assert.equal(cfg.mcpServers['apotheosys-ide'].type, 'stdio');
  assert.deepEqual(normalizeMcp(cfg).map((s) => s.name), ['apotheosys', 'apotheosys-ide']);
  const acp = toAcpMcpServers(list);
  assert.deepEqual(acp[0].env[0], { name: 'APO_CWD', value: 'C:\\proj' });

  const claude = instanceOptions('claude', { mcpServers: SERVERS, web: true }, {}, {});
  assert.equal(claude.model, 'sonnet');
  assert.deepEqual(claude.allowedTools, ['mcp__apotheosys', 'mcp__apotheosys-ide']);
  assert.ok(claude.tools.includes('WebFetch'));
  const agy = instanceOptions('agy', { mcpServers: SERVERS, model: 'gemini-4-pro', effort: 'high', systemPrompt: 'regras' }, {}, {});
  assert.equal(agy.model, 'gemini-4-pro-high');
  const g = new GeminiEngine({ ...agy, cwd: 'C:\\proj', log: silent });
  const params = g.sessionParams();
  assert.equal(params.mcpServers.length, 2);
  assert.equal(params._meta.antigravity.systemPrompt.append, 'regras');
  assert.deepEqual(g.args, ['acp']);
  const codex = instanceOptions('codex', { mcpServers: SERVERS, permissionMode: 'edits' }, {}, {});
  assert.equal(codex.mode, 'edits');
  assert.equal(codex.mcpServers.length, 2);
});

test('contrato: createEngine resolve apelidos e recusa engine desconhecido', () => {
  assert.equal(createEngine('gpt').id, 'codex');
  assert.equal(createEngine('gemini').id, 'agy');
  assert.equal(createEngine('claude').quota, 'claude');
  assert.ok(createEngine('unified', { available: ['claude'] }) instanceof UnifiedEngine);
  assert.throws(() => createEngine('xyz'), /desconhecido/);
  assert.equal(toEvent({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'a' } }, 'claude').engine, 'claude');
});

test('Antigravity recua para o modo padrão quando o Linux recusa o modo automático', async () => {
  const calls = [];
  const updates = [];
  const engine = new GeminiEngine({ log: silent, onUpdate: u => updates.push(u) });
  engine.sessionId = 'agy-test';
  engine.conn = { async request(method, params) {
    calls.push([method, params.value]);
    if (params.value === 'auto') throw new Error('Auto mode is not available: it needs the OS terminal sandbox');
    return { stopReason: 'end_turn' };
  } };
  await engine.setAutonomy('perguntar', 'auto');
  const result = await engine.prompt([{ type: 'text', text: 'continue a tarefa' }]);
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(calls, [['session/set_config_option', 'auto'], ['session/set_config_option', 'default'], ['session/prompt', undefined]]);
  assert.equal(updates[0]?.sessionUpdate, 'engine_notice');
  assert.match(updates[0].text, /modo padrão/);
});

test('Antigravity não rebaixa uma solicitação de planejamento nem segue se ambos os modos falham', async () => {
  const engine = new GeminiEngine({ log: silent });
  const modes = [];
  engine.setConfig = async (_id, mode) => {
    modes.push(mode);
    throw new Error('Auto mode is not available: it needs the OS terminal sandbox');
  };
  await assert.rejects(engine.setAutonomy('planejar', 'plan'), /Não consegui aplicar/);
  assert.deepEqual(modes, ['plan']);
  await assert.rejects(engine.setAutonomy('auto', 'auto'), /modo padrão falhou/);
  assert.deepEqual(modes, ['plan', 'auto', 'default']);
});

test('contrato: run emite eventos com engine, reaproveita a sessão e reabre com resume quando muda a config', async () => {
  const log = [];
  const factory = fakeInstanceFactory(log);
  const runner = new EngineRunner('agy', { factory });
  const events = [];
  const r1 = await runner.run({ prompt: 'oi', cwd: 'C:\\p', model: 'gemini-a', onEvent: (e) => events.push(e), context: '[contexto]' });
  assert.equal(r1.text, 'olá mundo');
  assert.equal(r1.sessionId, 'sess-1');
  assert.equal(r1.engine, 'agy');
  assert.ok(events.every((e) => e.engine === 'agy'));
  assert.deepEqual(events.map((e) => e.type), ['text', 'tool', 'text', 'done']);
  assert.equal(events[1].update.engine, 'agy');
  assert.equal(log[0].blocks[0].text, '[contexto]');
  await runner.run({ prompt: 'de novo', cwd: 'C:\\p', model: 'gemini-a' });
  assert.equal(log[0].opts, log[1].opts);
  // trocar de modelo usa session/set_model com o processo vivo, sem reabrir a sessão
  await runner.run({ prompt: 'outro modelo', cwd: 'C:\\p', model: 'gemini-b' });
  assert.equal(log[1].opts, log[2].opts);
  assert.equal(runner.lastModel, 'gemini-b');
});

test('contrato: erro de limite vira err.limit e o sinal de abortar cancela o turno', async () => {
  const log = [];
  const factory = fakeInstanceFactory(log);
  const runner = new EngineRunner('claude', { factory });
  await runner.ensure({ cwd: 'x' });
  runner.live.script = async () => {
    throw new Error('Claude: usage limit reached');
  };
  const events = [];
  await assert.rejects(runner.run({ prompt: 'a', cwd: 'x', onEvent: (e) => events.push(e) }), (e) => e.limit === true && e.engine === 'claude');
  assert.equal(events.pop().type, 'error');

  runner.live.script = async (inst) => {
    inst.opts.onUpdate({ sessionUpdate: 'rate_limits', status: 'rejected', windows: {} });
    throw new Error('O Claude encerrou (código 1)');
  };
  await assert.rejects(runner.run({ prompt: 'a', cwd: 'x' }), (e) => e.limit === true);

  const ctrl = new AbortController();
  runner.live.script = (inst) =>
    new Promise((resolve) => {
      ctrl.signal.addEventListener('abort', () => resolve({ stopReason: 'cancelled' }));
      setTimeout(() => ctrl.abort(), 5);
    });
  const res = await runner.run({ prompt: 'a', cwd: 'x', signal: ctrl.signal });
  assert.equal(res.stopReason, 'cancelled');
  assert.equal(runner.live.cancelled, 1);
});

test('roteador: classifica camadas e respeita @menção', () => {
  assert.equal(classify('onde fica a função de login?').tier, 'rapido');
  assert.equal(classify('implemente o cadastro com validação').tier, 'construcao');
  assert.equal(classify('faça a revisão final do diff e diga os riscos de segurança').tier, 'critico');
  assert.equal(classify('oi').tier, 'rapido');
  assert.equal(forcedEngine('@gpt corrija isso'), 'codex');
  assert.equal(forcedEngine('sem menção'), null);
  assert.equal(routingText([{ type: 'text', text: '[Apotheosys: nota]' }, { type: 'text', text: 'pedido real' }]), 'pedido real');
});

test('roteador: escolhe o engine da camada entre os conectados e com limite', async () => {
  const members = { claude: fakeMember('claude', answer('claude', 'c')), codex: fakeMember('codex', answer('codex', 'x')), agy: fakeMember('agy', answer('agy', 'g')) };
  let exhausted = new Set();
  const u = new UnifiedEngine({ members, available: ['claude', 'gpt', 'gemini'], statusOf: (id) => ({ exhausted: exhausted.has(id) }), onUpdate: silent });
  await u.start();
  assert.equal((await u.run({ prompt: 'resuma o README' })).engine, 'agy');
  // salto de 2 níveis (rápida -> crítica) troca de IA
  const crit = await u.run({ prompt: 'decisão de arquitetura: monolito ou serviços?' });
  assert.equal(crit.engine, 'claude');
  assert.equal(members.claude.calls[0].model, 'opus');
  // mudança de 1 nível com cota sobrando: segue com a mesma IA da conversa
  assert.equal((await u.run({ prompt: 'refatore o módulo de pagamentos' })).engine, 'claude');
  assert.equal(members.claude.calls[1].model, 'sonnet');
  exhausted = new Set(['claude']);
  assert.equal((await u.run({ prompt: 'implemente a busca' })).engine, 'codex');
  assert.equal((await u.run({ prompt: '@gemini implemente a busca' })).engine, 'agy');
  await u.setModel('codex');
  assert.equal((await u.run({ prompt: 'resuma' })).engine, 'codex');
});

test('failover: limite em um engine passa para o próximo, avisa e evita o engine travado', async () => {
  const updates = [];
  const limits = [];
  const members = { claude: fakeMember('claude', limitErr('claude')), codex: fakeMember('codex', answer('codex', 'feito pelo codex')), agy: fakeMember('agy', answer('agy', 'g')) };
  const u = new UnifiedEngine({ members, available: ['claude', 'codex', 'agy'], onUpdate: (x) => updates.push(x), onLimit: (id, quota) => limits.push([id, quota]) });
  const r = await u.run({ prompt: 'corrija o bug do login' });
  assert.equal(r.engine, 'codex');
  assert.deepEqual(r.tried.map((t) => t.engine), ['claude']);
  assert.deepEqual(limits, [['claude', 'claude']]);
  const sel = updates.filter((x) => x.sessionUpdate === 'engine_selected');
  assert.deepEqual(sel.map((x) => x.engine), ['claude', 'codex']);
  assert.equal(sel[1].failoverFrom, 'claude');
  assert.equal(sel[1].failoverReason, 'limite de uso');
  assert.ok(updates.filter((x) => x.sessionUpdate === 'agent_message_chunk').every((x) => x.engine === 'codex'));
  await u.run({ prompt: 'corrija outro bug' });
  assert.equal(members.claude.calls.length, 1);
});

test('failover: com a troca automática desligada, o limite termina o turno sem passar para outra IA', async () => {
  const limits = [];
  let on = false;
  const members = { claude: fakeMember('claude', limitErr('claude')), codex: fakeMember('codex', answer('codex', 'feito pelo codex')) };
  const u = new UnifiedEngine({ members, available: ['claude', 'codex'], autoSwitch: () => on, onLimit: (id, quota) => limits.push([id, quota]) });
  await assert.rejects(u.run({ prompt: 'corrija o bug do login' }), (e) => e.limit === true && e.autoSwitchOff === true && /troca automática está desativada/.test(e.message));
  assert.equal(members.codex.calls.length, 0);
  assert.deepEqual(limits, [['claude', 'claude']]);
  // religada: a próxima IA disponível e permitida assume
  on = true;
  const r = await u.run({ prompt: 'corrija o bug do login' });
  assert.equal(r.engine, 'codex');
});

test('failover: falha comum também troca e repassa o que a IA anterior já tinha dito', async () => {
  const members = {
    claude: fakeMember('claude', async () => {
      const e = new Error('O Claude encerrou (código 1)');
      e.partial = 'comecei a mexer em auth.js';
      throw e;
    }),
    codex: fakeMember('codex', answer('codex', 'terminei')),
  };
  const u = new UnifiedEngine({ members, available: ['claude', 'codex'] });
  const r = await u.run({ prompt: 'implemente o logout' });
  assert.equal(r.engine, 'codex');
  assert.match(members.codex.calls[0].context, /parou no meio/);
  assert.match(members.codex.calls[0].context, /comecei a mexer em auth\.js/);
});

test('failover: recusa de uma ferramenta seguida de falha encerra sem reencaminhar o turno', async () => {
  const updates = [];
  const command = 'head -30; cat web/.env; sed -n 1,40p web/vite.config.ts';
  const denial = `Permission to use Bash with command ${command} has been denied.`;
  const members = {
    claude: fakeMember('claude', async (req) => {
      req.onEvent({ type: 'tool', update: { sessionUpdate: 'tool_call_update', status: 'failed', rawOutput: { output: denial } } });
      throw new Error('O Claude encerrou (código 1)');
    }),
    codex: fakeMember('codex', answer('codex', 'verificações restantes concluídas')),
  };
  const u = new UnifiedEngine({ members, available: ['claude', 'codex'], onUpdate: (update) => updates.push(update) });
  await assert.rejects(u.run({ prompt: 'Verifique a configuração do projeto' }), err => {
    assert.equal(err.tried[0].reason, 'permissão negada');
    assert.match(err.message, /leitura de um \.env/);
    assert.doesNotMatch(err.message, /cat web\/\.env/);
    return true;
  });
  assert.equal(members.codex.calls.length, 0);
  assert.equal(updates.some(x => x.failoverFrom), false);
});

test('failover: permissão negada que encerra o turno fica com o provedor original', async () => {
  const updates = [];
  const members = {
    claude: fakeMember('claude', async () => {
      throw new Error('Claude: File is in a directory that is denied by your permission settings.');
    }),
    codex: fakeMember('codex', answer('codex', 'continuei')),
  };
  const u = new UnifiedEngine({ members, available: ['claude', 'codex'], onUpdate: (update) => updates.push(update) });
  await assert.rejects(u.run({ prompt: 'Verifique a configuração do projeto' }), { message: /bloqueada por permissão/ });
  assert.equal(members.codex.calls.length, 0);
  assert.equal(updates.some(x => x.failoverFrom), false);
});

test('failover: após falha da única reserva não chama o terceiro provedor', async () => {
  const updates = [];
  const fail = async () => { throw new Error('O processo encerrou (código 1)'); };
  const members = { claude: fakeMember('claude', fail), agyc: fakeMember('agyc', fail), agy: fakeMember('agy', answer('agy', 'não deve rodar')) };
  const u = new UnifiedEngine({ members, available: Object.keys(members), balance: false, onUpdate: update => updates.push(update) });
  await assert.rejects(u.run({ prompt: 'Implemente a configuração do projeto' }), err => {
    assert.deepEqual(err.tried.map(t => t.engine), ['claude', 'agyc']);
    assert.equal(err.allExhausted, false);
    return true;
  });
  assert.equal(members.agy.calls.length, 0);
  assert.equal(updates.filter(x => x.failoverFrom).length, 1);
  assert.equal(u.unavailableReason('claude'), 'falha');
});

test('failover: após falha de um processo do Antigravity usa reserva de outro provedor', async () => {
  const members = {
    agyc: fakeMember('agyc', async () => { throw new Error('ACP desconectado'); }),
    agy: fakeMember('agy', answer('agy', 'não deve rodar')),
    codex: fakeMember('codex', answer('codex', 'continuei')),
  };
  const u = new UnifiedEngine({ members, model: 'agyc', available: ['agyc', 'agy', 'codex'], balance: false });
  assert.equal((await u.run({ prompt: 'Resuma este projeto' })).engine, 'codex');
  assert.equal(members.agy.calls.length, 0);
});

test('retomada por cota usa apenas a reserva escolhida mesmo com menção a outra IA no pedido original', async () => {
  const members = {
    agy: fakeMember('agy', answer('agy', 'não deve rodar')),
    claude: fakeMember('claude', async () => { throw new Error('Claude encerrou'); }),
    codex: fakeMember('codex', answer('codex', 'não deve rodar')),
  };
  const u = new UnifiedEngine({ members, available: Object.keys(members) });
  await assert.rejects(u.prompt([{ type: 'text', text: '@gemini corrija a fase' }], { onlyEngine: 'claude' }), /Claude encerrou/);
  assert.equal(members.claude.calls.length, 1);
  assert.equal(members.agy.calls.length, 0);
  assert.equal(members.codex.calls.length, 0);
});

test('failover: todos no limite gera erro claro; sem IA conectada o start falha', async () => {
  const members = { claude: fakeMember('claude', limitErr('claude')), codex: fakeMember('codex', limitErr('codex')) };
  const u = new UnifiedEngine({ members, available: ['claude', 'codex'] });
  await assert.rejects(u.run({ prompt: 'implemente x' }), (e) => e.allExhausted === true && /limite/.test(e.message));
  await assert.rejects(u.run({ prompt: 'implemente y' }), (e) => e.allExhausted === true);
  await assert.rejects(new UnifiedEngine({ available: [] }).start(), /Nenhuma IA/);
});

test('contexto compartilhado: cada engine recebe só o que os outros fizeram desde a última vez', async () => {
  const members = { claude: fakeMember('claude', answer('claude', 'resposta do claude')), agy: fakeMember('agy', answer('agy', 'resumo do agy')) };
  const u = new UnifiedEngine({ members, available: ['claude', 'agy'], systemPrompt: (id) => `sp-${id}` });
  await u.run({ prompt: 'implemente o cache' });
  assert.equal(members.claude.calls[0].context, null);
  assert.equal(members.claude.calls[0].systemPrompt, 'sp-claude');
  await u.run({ prompt: '@gemini resuma o que mudou' });
  const ctx = members.agy.calls[0].context;
  assert.match(ctx, /Usuário: implemente o cache/);
  assert.match(ctx, /Claude: resposta do claude/);
  await u.run({ prompt: '@claude implemente a invalidação' });
  const back = members.claude.calls[1].context;
  assert.match(back, /Antigravity: resumo do agy/);
  assert.equal(/resposta do claude/.test(back), false);
  assert.equal(DASH_RE.test(ctx + back), false);
});

test('sessão: id composto guarda a sessão de cada engine e volta no resume', async () => {
  const enc = encodeResume({ claude: 'c1', codex: 'x1', bogus: 'z' });
  assert.match(enc, /^unified:/);
  assert.deepEqual(decodeResume(enc), { claude: 'c1', codex: 'x1' });
  assert.deepEqual(decodeResume('outra-coisa'), {});
  const created = [];
  const u = new UnifiedEngine({
    resume: enc,
    available: ['claude'],
    createMember: (id, o) => {
      created.push([id, o.resume]);
      return fakeMember(id, answer(id, 'ok'));
    },
  });
  await u.run({ prompt: 'oi' });
  assert.deepEqual(created, [['claude', 'c1']]);
  assert.deepEqual(decodeResume(u.sessionId), { claude: 'claude-s', codex: 'x1' });
  let exits = 0;
  const v = new UnifiedEngine({ members: { claude: fakeMember('claude', answer('claude', 'a')) }, available: ['claude'], onExit: () => exits++ });
  await v.run({ prompt: 'a' });
  v.dispose();
  v.dispose();
  assert.equal(exits, 1);
  assert.equal(v.members.claude.disposed, true);
});

test('cancelar: abortar o turno unificado não faz failover', async () => {
  let release;
  const members = {
    claude: fakeMember('claude', (req) => new Promise((resolve, reject) => {
      release = () => reject(new Error('interrompido'));
      req.signal.addEventListener('abort', () => release());
    })),
    codex: fakeMember('codex', answer('codex', 'nao deveria')),
  };
  const u = new UnifiedEngine({ members, available: ['claude', 'codex'] });
  const p = u.prompt([{ type: 'text', text: 'implemente algo grande' }]);
  setTimeout(() => u.cancel(), 5);
  const r = await p;
  assert.equal(r.stopReason, 'cancelled');
  assert.equal(members.codex.calls.length, 0);
});

test('modelos por camada saem das escolhas detectadas de cada provedor', () => {
  const m = modelsFromChoices([
    { value: 'gemini:gemini-4-flash', efforts: ['low', 'high'], defaultEffort: 'high' },
    { value: 'gemini:gemini-4-pro', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    { value: 'gpt:gpt-6-mini', efforts: ['low', 'medium'], defaultEffort: 'medium' },
    { value: 'gpt:gpt-6-codex', efforts: ['medium', 'high'], defaultEffort: 'medium' },
  ]);
  assert.deepEqual(m.agy.rapido, { model: 'gemini-4-flash', effort: 'low' });
  assert.equal(m.agy.construcao.model, 'gemini-4-pro');
  assert.equal(m.codex.rapido.model, 'gpt-6-mini');
  assert.equal(m.codex.construcao.model, 'gpt-6-codex');
  assert.equal(m.codex.critico.effort, 'high');

  const h = modelsFromChoices([
    { value: 'gemini:gemini-4-flash', efforts: ['low', 'high'], defaultEffort: 'high' },
    { value: 'gemini:gemini-4-hydrogen', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
  ]);
  assert.equal(h.agy.construcao.model, 'gemini-4-hydrogen');
  assert.equal(h.agy.critico.model, 'gemini-4-hydrogen');
});

test('limites, escolha unificada e prompt multi-IA do modo unificado', () => {
  assert.equal(quotaOf('unified:auto'), 'unified');
  assert.equal(pickFallback('unified:auto', [{ value: 'claude:opus' }], () => ({ exhausted: false })), null);
  assert.equal(quotaStatus('unified', { subUsage: {}, live: {}, forced: {}, threshold: 0.95 }).exhausted, false);
  assert.equal(unifiedChoice([]), null);
  assert.equal(unifiedChoice(['claude', 'gpt']).value, 'unified:auto');
  const p = orchestratorPrompt({ cwd: 'C:/p', lead: 'unified', member: 'codex', helpers: { claude: true, gemini: true } });
  assert.match(p, /## Modo unificado/);
  assert.match(p, /Codex/);
  assert.match(p, /ask_claude/);
  assert.match(p, /ask_gemini/);
  assert.equal(/ask_gpt/.test(p), false);
  assert.equal(DASH_RE.test(p), false);
  const normal = orchestratorPrompt({ cwd: 'C:/p', lead: 'gemini', helpers: { claude: true } });
  assert.equal(/Modo unificado/.test(normal), false);
});

test('Gemini: troca de modelo sem set_model no agy cai no jeito antigo e reabre com o modelo novo', async () => {
  const log = [];
  const base = fakeInstanceFactory(log);
  const factory = (opts) => {
    const inst = base(opts);
    inst.setModel = async () => {
      throw new Error('Method not found');
    };
    return inst;
  };
  const runner = new EngineRunner('agy', { factory });
  await runner.run({ prompt: 'oi', cwd: 'C:\p', model: 'gemini-a' });
  await runner.run({ prompt: 'troca', cwd: 'C:\p', model: 'gemini-b' });
  assert.equal(log.length, 2);
  assert.equal(log[1].opts.model, 'gemini-b');
  assert.equal(runner.lastModel, 'gemini-b');
});

test('roteador explica quando a IA preferida ficou para trás por cota', () => {
  const statusOf = (id) => (id === 'claude' ? { worst: 0.8 } : { worst: 0 });
  const u = new UnifiedEngine({ cwd: 'x', available: ['claude', 'agy'], statusOf });
  const plan = u.plan('implemente a função de exportar no arquivo api.js');
  assert.equal(plan.tier, 'construcao');
  assert.equal(plan.order[0].engine, 'agy');
  assert.match(plan.order[0].why, /Claude com 80% da cota usada/);
  const calm = new UnifiedEngine({ cwd: 'x', available: ['claude', 'agy'], statusOf: () => ({ worst: 0 }) });
  assert.doesNotMatch(calm.plan('implemente a função de exportar no arquivo api.js').order[0].why, /cota/);
});

test('roteador: sem salto de nível segue na mesma IA; chamada de volta dos agentes fica na IA que os lançou (stickTo)', async () => {
  const members = { claude: fakeMember('claude', answer('claude', 'c')), agy: fakeMember('agy', answer('agy', 'g')) };
  const u = new UnifiedEngine({ members, available: ['claude', 'agy'], onUpdate: silent });
  await u.start();
  assert.equal((await u.run({ prompt: 'resuma o README' })).engine, 'agy');
  // mesma tier de novo: não troca
  assert.equal((await u.run({ prompt: 'explique o arquivo utils' })).engine, 'agy');
  // pedido que iria para outra IA, mas a chamada de volta pede a IA que lançou os agentes
  assert.equal((await u.run({ prompt: 'decisão de arquitetura: monolito ou serviços?', stickTo: 'agy' })).engine, 'agy');
  // sem stickTo, o salto de 2 níveis troca
  assert.equal((await u.run({ prompt: 'resuma de novo' })).engine, 'agy');
});
