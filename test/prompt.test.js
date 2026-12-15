'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { orchestratorPrompt } = require('../orchestrator/prompt');
const { bridgeProviders } = require('../lib/delegation');
const { kindOf } = require('../engines/claude');
const { tagBridge } = require('../engines/gemini');

const DASH_RE = /[\u2013\u2014]/;

test('Codex recebe instruções de agentes nativos, escopos independentes, espera e modelo por parte', () => {
  const prompt = orchestratorPrompt({ cwd: '/repo', lead: 'gpt', helpers: {}, access: { level: 'auto' } });
  assert.match(prompt, /Agentes GPT nativos/);
  assert.match(prompt, /spawn_agent/);
  assert.match(prompt, /arquivos distintos/);
  assert.match(prompt, /fork_turns="none"/);
  assert.match(prompt, /aguarde os resultados/);
  assert.match(prompt, /Não abra agentes.*alteração pequena/);
});

test('Claude via Antigravity recebe o formato MCP e só as pontes registradas para a sessão', () => {
  const options = { cwd: '/repo', lead: 'unified', member: 'agyc', helpers: { claude: true, gemini: true, gpt: false } };
  assert.deepEqual(bridgeProviders('gemini', options.helpers), ['claude']);
  const available = orchestratorPrompt(options);
  assert.match(available, /`call_mcp_tool` com `ServerName` = "claude", `ToolName` = "ask_claude" e os parâmetros em `Arguments`/);
  assert.doesNotMatch(available, /ask_gpt|ask_gemini/);
  const unavailable = orchestratorPrompt({ ...options, helpers: { ...options.helpers, claude: false } });
  assert.doesNotMatch(unavailable, /ask_claude/);
});

test('a chamada MCP do Antigravity aparece como delegação para a IA indicada', () => {
  const args = { prompt: 'Revise o seletor de níveis.', model: 'haiku' };
  const update = { name: 'call_mcp_tool', rawInput: { ServerName: 'claude', ToolName: 'ask_claude', Arguments: args } };
  tagBridge(update);
  assert.equal(update.name, 'ask_claude');
  assert.equal(update.kind, 'claude');
  assert.equal(update.title, args.prompt);
  assert.deepEqual(update.rawInput, args);
  const unrelated = { name: 'call_mcp_tool', rawInput: { ServerName: 'external', ToolName: 'ask_claude', Arguments: args } };
  tagBridge(unrelated);
  assert.equal(unrelated.name, 'call_mcp_tool');
  assert.equal(unrelated.kind, undefined);
  const descriptor = { name: 'read_file', kind: 'claude', rawInput: { Path: 'mcp/claude/ask_claude.json' } };
  tagBridge(descriptor);
  assert.equal(descriptor.kind, 'read');
  assert.equal(descriptor.title, descriptor.rawInput.Path);
});

test('trava ativa anuncia a ponte para a própria IA no lugar do lançador nativo', () => {
  const modelPolicy = { gpt: { enabled: true } };
  const helpers = { gpt: true };
  assert.deepEqual(bridgeProviders('gpt', helpers, modelPolicy), ['gpt']);
  const prompt = orchestratorPrompt({ cwd: '/repo', lead: 'gpt', helpers, modelPolicy });
  assert.match(prompt, /`mcp__gpt__ask_gpt`/);
  assert.doesNotMatch(prompt, /spawn_agent/);
});

test('uma única IA disponível também pode conduzir a árvore gerenciada', () => {
  const helpers = { gemini: true };
  assert.deepEqual(bridgeProviders('gemini', helpers), ['gemini']);
  const prompt = orchestratorPrompt({ cwd: '/repo', lead: 'gemini', helpers });
  assert.match(prompt, /ServerName.*"gemini".*ToolName.*"ask_gemini"/);
  assert.match(prompt, /frentes com 2 ou 3 entradas/);
  assert.equal(kindOf('mcp__claude__ask_claude'), 'claude');
  assert.deepEqual(bridgeProviders('gemini', {}), []);
});

test('orchestratorPrompt varia conforme git, lead, repoMap, routing, verify e access.level', () => {
  const baseRepoSmall = {
    name: 'mini-app',
    sizeTier: 'small',
    approxFiles: 6,
    capped: false,
    isGit: true,
    stack: ['Node'],
    packageManager: 'npm',
    topDirs: ['src'],
    scripts: { test: 'npm test', lint: 'npm run lint' },
  };
  const baseRepoLarge = {
    ...baseRepoSmall,
    name: 'mega-app',
    sizeTier: 'large',
    approxFiles: 250,
    isGit: false,
  };

  const withGit = orchestratorPrompt({
    cwd: 'C:/proj',
    lead: 'gemini',
    helpers: { claude: true, gpt: true },
    repos: { root: true, list: [] },
    repoMap: baseRepoSmall,
    routing: true,
    verify: { enabled: true, maxCycles: 2 },
    access: { level: 'full' },
  });
  assert.match(withGit, /rodam isolados em git worktree/);
  assert.match(withGit, /invoke_subagent/);
  assert.match(withGit, /## Subagentes em segundo plano/);
  assert.match(withGit, /Este projeto é pequeno/);
  assert.match(withGit, /## Como orquestrar/);
  assert.match(withGit, /## Verificar antes de entregar/);
  assert.match(withGit, /test: `npm test`/);
  assert.match(withGit, /git diff/);
  assert.match(withGit, /até 2 ciclos/);
  assert.equal(DASH_RE.test(withGit), false);

  const withoutGit = orchestratorPrompt({
    cwd: 'C:/sem-git',
    lead: 'claude',
    helpers: { gemini: true, gpt: true },
    repos: { root: false, list: [] },
    repoMap: baseRepoLarge,
    routing: true,
    verify: { enabled: true, maxCycles: 2 },
    access: { level: 'ask' },
  });
  assert.match(withoutGit, /Esta pasta NÃO é um repositório git e não tem repositórios dentro/);
  assert.doesNotMatch(withoutGit, /invoke_subagent/);
  assert.doesNotMatch(withoutGit, /## Subagentes em segundo plano/);
  assert.match(withoutGit, /Base média\/grande/);
  assert.match(withoutGit, /`mcp__gemini__ask_gemini`, com cwd = "C:\/sem-git" e mode "plan"\./);
  assert.doesNotMatch(withoutGit, /ask_gemini[^\n]*mode "edit"/);
  assert.doesNotMatch(withoutGit, /Faça uma revisão enxuta do `git diff`/);
  assert.equal(DASH_RE.test(withoutGit), false);

  const gptLeadEdit = orchestratorPrompt({
    cwd: 'C:/proj-gpt',
    lead: 'gpt',
    helpers: { gemini: true, claude: true },
    repos: { root: true, list: [] },
    repoMap: baseRepoLarge,
    routing: false,
    verify: { enabled: false },
    access: { level: 'edits' },
  });
  assert.doesNotMatch(gptLeadEdit, /invoke_subagent/);
  assert.doesNotMatch(gptLeadEdit, /## Subagentes em segundo plano/);
  assert.doesNotMatch(gptLeadEdit, /## Como orquestrar/);
  assert.doesNotMatch(gptLeadEdit, /## Verificar antes de entregar/);
  assert.match(gptLeadEdit, /`mcp__gemini__ask_gemini`, com cwd = "C:\/proj-gpt", usando mode "plan" para leitura e análise ou mode "edit" quando precisar alterar arquivos/);
  assert.equal(DASH_RE.test(gptLeadEdit), false);

  const claudeLeadAuto = orchestratorPrompt({
    cwd: 'C:/proj-auto',
    lead: 'claude',
    helpers: { gemini: true },
    repos: { root: true, list: [] },
    access: { level: 'auto' },
  });
  assert.match(claudeLeadAuto, /ask_gemini[^\n]*mode "edit"/);
  assert.match(claudeLeadAuto, /\(isolation: "worktree"\)/);
  assert.match(claudeLeadAuto, /use frentes para permitir subdivisões/);
  assert.match(claudeLeadAuto, /árvore de agentes na ponte mais adequada/);
  assert.equal(DASH_RE.test(claudeLeadAuto), false);
});

test('orquestrador Claude manda leitura pesada para o Gemini com peso leve; o próprio Gemini não', () => {
  const claudeLead = orchestratorPrompt({ cwd: 'C:\p', lead: 'claude', helpers: { gemini: true }, access: { level: 'edits' } });
  assert.match(claudeLead, /Leitura pesada vai para o Gemini com peso "leve"/);
  assert.match(claudeLead, /nova_conversa/);
  const geminiLead = orchestratorPrompt({ cwd: 'C:\p', lead: 'gemini', helpers: { claude: true }, access: { level: 'edits' } });
  assert.doesNotMatch(geminiLead, /Leitura pesada vai para o Gemini/);
  const noGemini = orchestratorPrompt({ cwd: 'C:\p', lead: 'claude', helpers: {}, access: { level: 'edits' } });
  assert.doesNotMatch(noGemini, /Leitura pesada/);
});

test('prompt traz a economia de contexto e o mapa lista arquivos grandes', () => {
  const p = orchestratorPrompt({ cwd: 'C:\p', lead: 'gemini', helpers: {}, access: { level: 'edits' }, repoMap: { name: 'x', sizeTier: 'large', approxFiles: 300, topDirs: [], scripts: {}, stack: [], isGit: true, bigFiles: [{ rel: 'extension.js', lines: 5000 }] } });
  assert.match(p, /## Economia de contexto/);
  assert.match(p, /Não releia um arquivo/);
  assert.match(p, /Arquivos grandes \(busque o trecho antes, nunca leia inteiro\): extension\.js \(~5000 linhas\)/);
  assert.equal(DASH_RE.test(p), false);
});

test('cada orquestrador recebe as ferramentas de acompanhamento de leitura e edição', () => {
  const gemini = orchestratorPrompt({ cwd: 'C:\\p', lead: 'gemini', helpers: { claude: true }, access: { level: 'edits' } });
  assert.match(gemini, /TAREFA EM SEGUNDO PLANO/);
  assert.match(gemini, /ask_status/);
  const claude = orchestratorPrompt({ cwd: 'C:\\p', lead: 'claude', helpers: { gemini: true, gpt: true }, access: { level: 'edits' } });
  assert.match(claude, /mcp__gemini__ask_status/);
  assert.match(claude, /Enquanto uma edição estiver em andamento, adiante somente partes independentes/);
  assert.match(claude, /passe arquivos com a lista de caminhos relativos exatos/);
  assert.match(claude, /mudança de um contrato e de todos os pontos que o usam como uma frente única/);
  const unifiedAgy = orchestratorPrompt({ cwd: 'C:\\p', lead: 'unified', member: 'agy', helpers: { claude: true, gemini: true }, access: { level: 'edits' } });
  assert.match(unifiedAgy, /ask_status/);
});

test('padrões de fábrica do benchmark: pedido vago pergunta, busca de nome é direta; apagar espera OK, menos no Acesso total', () => {
  for (const level of ['ask', 'auto', 'full']) {
    const p = orchestratorPrompt({ cwd: '/repo', lead: 'claude', helpers: { gemini: true }, access: { level } });
    assert.match(p, /Pedido vago[\s\S]*pergunte[\s\S]*ANTES de criar agentes/);
    assert.match(p, /Investigue antes de pedir esclarecimento/);
    assert.match(p, /Antes de editar[\s\S]*confirmação breve com as opções encontradas/);
    assert.match(p, /Achar onde um nome[\s\S]*sem agente/);
    if (level === 'full') {
      assert.doesNotMatch(p, /espere o OK do usuário/);
      assert.match(p, /inclui apagar[\s\S]*sem esperar resposta/);
    } else assert.match(p, /Apagar pastas[\s\S]*espere o OK do usuário/);
    assert.doesNotMatch(p, /achar onde algo é usado no projeto todo/);
    assert.doesNotMatch(p, DASH_RE);
  }
});

test('índice interno e skills: trechos são pistas, busca sob demanda e pacote enxuto', () => {
  const on = orchestratorPrompt({ cwd: '/repo', lead: 'claude', helpers: { gemini: true }, access: { level: 'auto' }, projectIndex: true, kb: { skills: [{ name: 'a', description: 'b' }] } });
  assert.match(on, /## Índice interno do projeto/);
  assert.match(on, /Abra o arquivo atual antes de editar/);
  assert.match(on, /projeto_buscar/);
  assert.match(on, /skill_search/);
  assert.doesNotMatch(on, /- a: b/);
  assert.match(on, /nunca o histórico, a skill completa, as memórias gerais/);
  const off = orchestratorPrompt({ cwd: '/repo', lead: 'claude', helpers: { gemini: true }, access: { level: 'auto' } });
  assert.doesNotMatch(off, /Índice interno do projeto/);
});

test('pontes: o orquestrador é orientado a dizer o motivo de cada agente', () => {
  const p = orchestratorPrompt({ cwd: '/repo', lead: 'claude', helpers: { gemini: true }, access: { level: 'auto' } });
  assert.match(p, /Preencha sempre motivo/);
});
