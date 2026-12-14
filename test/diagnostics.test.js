'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildDiagnostics, redactAll, asksForTurnLog, recentTurnDiagnostics } = require('../diagnostics');

test('log de um turno anterior usa os registros do chat e oculta segredos', () => {
  for (const prompt of ['me de um log do que aconteceu para dar erro', 'me mostra o log do erro anterior', 'Mostre o log desse agente']) {
    assert.equal(asksForTurnLog(prompt), true, prompt);
  }
  for (const prompt of ['me de o log do build', 'me mostra o log do terminal', 'analise este log', 'me mostra o log desse agente no arquivo erro.log']) {
    assert.equal(asksForTurnLog(prompt), false, prompt);
  }
  const events = [
    { type: 'user', at: 1797196657000 },
    { type: 'note', text: 'O agente ficou 10 minutos sem atualização. A conclusão de Pesquisador não foi confirmada.' },
    { type: 'turnEnd', stopReason: 'error', engine: 'agy', errorMessage: 'Falha ao ler C:\\Users\\mathe\\log.txt, TOKEN=exemplo123' },
    { type: 'user' }, { type: 'turnEnd', stopReason: 'end_turn', engine: 'agy' },
    { type: 'user' },
  ];
  const output = recentTurnDiagnostics(events);
  assert.match(output, /Antigravity/);
  assert.match(output, /Pesquisador/);
  assert.match(output, /TOKEN=\[segredo\]/);
  assert.doesNotMatch(output, /mathe|exemplo123/);
  assert.equal(recentTurnDiagnostics([{ type: 'user' }, { type: 'turnEnd', stopReason: 'end_turn' }]), '');
  const gateOnly = recentTurnDiagnostics([
    { type: 'user' },
    { type: 'update', update: { sessionUpdate: 'gate_status', state: 'failed', reason: 'O modelo respondeu fora do formato da revisão.' } },
    { type: 'turnEnd', stopReason: 'end_turn', engine: 'agy' },
  ]);
  assert.match(gateOnly, /Porta de entrada\. O modelo respondeu fora do formato/);
  const failedAgent = recentTurnDiagnostics([
    { type: 'user' },
    { type: 'update', update: { sessionUpdate: 'tool_call_update', status: 'failed', agentStats: { workerStarted: false, failureReason: 'A pasta do worktree não existe.' } } },
    { type: 'turnEnd', stopReason: 'end_turn', engine: 'claude' },
  ]);
  assert.match(failedAgent, /falhou antes de iniciar\. A pasta do worktree não existe/);
});

const NOW = Date.UTC(2026, 10, 27, 12, 30, 0);

function baseDeps(extra) {
  return {
    ext: {
      version: '2.3.0',
      vscodeVersion: '1.100.0',
      platform: 'win32',
      arch: 'x64',
      node: 'v22.14.0',
    },
    exes: {
      claude: 'C:\\Users\\fulano\\bin\\claude.exe',
      agy: 'C:\\Users\\fulano\\AppData\\Local\\agy\\bin\\agy.exe',
      codex: '/usr/local/bin/codex',
    },
    run: async (exe, args) => {
      assert.deepEqual(args, ['--version']);
      if (String(exe).includes('claude')) return { code: 0, out: 'claude 1.0.32\n', err: '' };
      if (String(exe).includes('agy')) return { code: 0, out: '1.9.0\n', err: '' };
      return { code: 0, out: 'codex 0.14.0\n', err: '' };
    },
    providers: [
      {
        id: 'claude',
        name: 'Claude',
        status: 'conectado',
        enabled: true,
        limits: [
          { label: 'Janela de 5h', utilization: 0.42, exhausted: false, until: '15:30' },
          { label: 'Semana', utilization: 0.98, exhausted: true, until: Date.UTC(2026, 10, 30, 0, 0, 0) },
        ],
      },
      {
        id: 'gpt',
        name: 'GPT',
        status: 'desconectado',
        enabled: false,
        limits: [],
      },
    ],
    settings: {
      'apotheosys.access.level': 'auto',
      'apotheosys.limits.threshold': 0.95,
      'apotheosys.path': 'C:\\Users\\fulano\\agy.exe',
      'editor.fontSize': 14,
      'git.enabled': true,
    },
    agyProbe: {
      version: '1.9.0',
      ok: true,
      problems: [],
      at: NOW - 60000,
    },
    sessions: [
      {
        id: '2026-11-27-aaaa',
        title: 'Refatorar diagnóstico',
        updated: NOW - 1000,
        turns: 3,
        spend: { tokens: 12500, turns: 3, byEngine: { claude: { tokens: 8000, turns: 2 }, gemini: { tokens: 4500, turns: 1 } } },
      },
    ],
    log: '[info] iniciado\n[warn] erro temporário de rede\n[info] pronto\n',
    now: NOW,
    ...(extra || {}),
  };
}

function sectionOf(report, heading) {
  const marker = `## ${heading}\n`;
  const start = report.indexOf(marker);
  assert.ok(start >= 0, `seção "${heading}" não encontrada`);
  const rest = report.slice(start + marker.length);
  const next = rest.search(/\n## /);
  return next >= 0 ? rest.slice(0, next) : rest;
}

test('relatório contém todas as seções esperadas e filtra só apotheosys.*', async () => {
  const md = await buildDiagnostics(baseDeps());

  for (const heading of [
    'Versões',
    'IAs',
    'Configurações',
    'Conferência do agy',
    'Conversas recentes',
    'Últimos erros',
    'Log',
  ]) {
    assert.ok(md.includes(`## ${heading}`), `faltou seção ${heading}`);
  }

  assert.match(md, /2026-11-27T12:30:00\.000Z/);
  assert.match(md, /2\.3\.0/);
  assert.match(md, /1\.100\.0/);
  assert.match(md, /win32 \(x64\)/);
  assert.match(md, /v22\.14\.0/);
  assert.match(md, /claude 1\.0\.32/);

  const ias = sectionOf(md, 'IAs');
  assert.match(ias, /Claude/);
  assert.match(ias, /ligada/);
  assert.match(ias, /42%/);
  assert.match(ias, /98%/);
  assert.match(ias, /esgotada/);
  assert.match(ias, /desligada/);

  const cfg = sectionOf(md, 'Configurações');
  assert.match(cfg, /apotheosys\.access\.level/);
  assert.match(cfg, /apotheosys\.limits\.threshold/);
  assert.doesNotMatch(cfg, /editor\.fontSize/);
  assert.doesNotMatch(cfg, /git\.enabled/);

  const probe = sectionOf(md, 'Conferência do agy');
  assert.match(probe, /1\.9\.0/);
  assert.match(probe, /Resultado: ok/);

  const conv = sectionOf(md, 'Conversas recentes');
  assert.match(conv, /Refatorar diagnóstico/);
  assert.match(conv, /12500 tokens/);
  assert.match(conv, /claude: 8000 tokens/);
  assert.match(conv, /gemini: 4500 tokens/);
});

test('exe null vira "não encontrado"', async () => {
  const md = await buildDiagnostics(
    baseDeps({
      exes: { claude: null, agy: null, codex: '/usr/bin/codex' },
      agyProbe: null,
    })
  );
  const vers = sectionOf(md, 'Versões');
  assert.match(vers, /`claude`: não encontrado/);
  assert.match(vers, /`agy`: não encontrado/);
  assert.match(vers, /`codex`: codex 0\.14\.0/);
  assert.match(sectionOf(md, 'Conferência do agy'), /Nenhuma conferência registrada/);
});

test('run que lança erro ou devolve código diferente de zero não derruba o relatório', async () => {
  const md = await buildDiagnostics(
    baseDeps({
      run: async (exe) => {
        if (String(exe).includes('claude')) throw new Error('falha ao executar claude');
        if (String(exe).includes('agy')) return { code: 1, out: '', err: 'permissão negada' };
        return { code: 0, out: 'codex 0.14.0', err: '' };
      },
    })
  );
  const vers = sectionOf(md, 'Versões');
  assert.match(vers, /`claude`: erro \(falha ao executar claude\)/);
  assert.match(vers, /`agy`: erro \(código 1: permissão negada\)/);
  assert.match(vers, /`codex`: codex 0\.14\.0/);
});

test('segredos, caminhos do usuário e e-mails somem do texto final', async () => {
  const secrets = [
    'sk-proj-1234567890abcdef1234567890',
    'ghp_1234567890abcdef1234567890abcdef1234',
    'xoxb-1234567890-abcdef123456',
    'AIzaSyD9876543210abcdefghijklmnop',
    'tok_secreto_bearer_999999',
    'chave-super-secreta-openai',
    'minhaSenhaSecreta99',
    'segredoJsonValor42',
    'fulano.silva@empresa.com.br',
    'maria@exemplo.org',
    'C:\\Users\\fulano\\',
    '/home/ciclano/',
    '/Users/beltrana/',
  ];

  const dirtyLog = [
    'erro ao chamar API com sk-proj-1234567890abcdef1234567890',
    'token github ghp_1234567890abcdef1234567890abcdef1234',
    'slack xoxb-1234567890-abcdef123456',
    'google AIzaSyD9876543210abcdefghijklmnop',
    'Authorization: Bearer tok_secreto_bearer_999999',
    'OPENAI_API_KEY=chave-super-secreta-openai',
    'DB_PASSWORD=minhaSenhaSecreta99',
    '{"CLIENT_SECRET": "segredoJsonValor42"}',
    'conta fulano.silva@empresa.com.br falhou em C:\\Users\\fulano\\projetos\\app',
    'também em /home/ciclano/.config e /Users/beltrana/docs',
  ].join('\n');

  const md = await buildDiagnostics(
    baseDeps({
      sessions: [
        {
          id: 's1',
          title: 'Login de maria@exemplo.org',
          updated: NOW,
          turns: 1,
          spend: { tokens: 500, turns: 1, byEngine: {} },
        },
      ],
      log: dirtyLog,
    })
  );

  for (const s of secrets) {
    assert.equal(md.includes(s), false, `segredo vazou no relatório: ${s}`);
  }
  assert.match(md, /\[segredo\]/);
  assert.match(md, /<email>/);
  assert.match(md, /~\\projetos\\app/);
  assert.match(md, /~\/\.config/);
  assert.match(md, /~\/docs/);
  assert.match(md, /~\\bin\\claude\.exe/);
});

test('redactAll trata formatos extras sem corromper texto comum', () => {
  const sample = [
    'Bearer curto1234==',
    'MY_KEY=abc123',
    '"apiToken": "valor123"',
    '"customKey": "valor456"',
    'contato: teste@dominio.com',
    'c:/users/joao/proj/a.js',
    'tokens: 4200 e codex@0.12.0',
  ].join('\n');

  const cleaned = redactAll(sample);
  assert.equal(cleaned.includes('curto1234=='), false);
  assert.equal(cleaned.includes('abc123'), false);
  assert.equal(cleaned.includes('valor123'), false);
  assert.equal(cleaned.includes('valor456'), false);
  assert.equal(cleaned.includes('teste@dominio.com'), false);
  assert.equal(cleaned.includes('joao'), false);
  assert.match(cleaned, /Bearer \[segredo\]/);
  assert.match(cleaned, /MY_KEY=\[segredo\]/);
  assert.match(cleaned, /"apiToken": "?\[segredo\]"?/);
  assert.match(cleaned, /"customKey": "\[segredo\]"/);
  assert.match(cleaned, /<email>/);
  assert.match(cleaned, /~\/proj\/a\.js/);
  assert.match(cleaned, /tokens: 4200/);
  assert.match(cleaned, /codex@0\.12\.0/);
});

test('log longo é cortado nas últimas 300 linhas', async () => {
  const lines = Array.from({ length: 500 }, (_, i) => `registro-${String(i + 1).padStart(4, '0')}`);
  const md = await buildDiagnostics(baseDeps({ log: lines.join('\n') }));
  const logSec = sectionOf(md, 'Log');

  assert.match(logSec, /últimas 300 de 500/);
  assert.equal(logSec.includes('registro-0001'), false);
  assert.equal(logSec.includes('registro-0200'), false);
  assert.equal(logSec.includes('registro-0201'), true);
  assert.equal(logSec.includes('registro-0500'), true);

  const match = logSec.match(/```text\n([\s\S]*?)\n```/);
  assert.ok(match, 'bloco de log não encontrado');
  assert.equal(match[1].split('\n').length, 300);
});

test('últimos erros pegam as linhas certas e limitam às últimas 40', async () => {
  const sampleLog = [
    'info: tudo certo 1',
    'falha ao abrir arquivo',
    'erro ao conectar no bridge',
    'TypeError: undefined is not a function',
    'request failed with status 500',
    'Unhandled exception in worker',
    'atingiu o limite da janela',
    'RATE_LIMIT exceeded',
    'HTTP 429 Too Many Requests',
    'Gemini sem cota no momento',
    'info: tudo certo 2',
  ].join('\n');

  const md = await buildDiagnostics(baseDeps({ log: sampleLog }));
  const errSec = sectionOf(md, 'Últimos erros');
  const block = errSec.match(/```text\n([\s\S]*?)\n```/);
  assert.ok(block, 'bloco de erros não encontrado');
  const errLines = block[1].split('\n');
  assert.equal(errLines.length, 9);
  assert.equal(errSec.includes('tudo certo'), false);

  // mais de 40 erros: fica só com os últimos 40
  const manyErrors = Array.from({ length: 55 }, (_, i) => `erro numero ${i + 1}`).join('\n');
  const mdMany = await buildDiagnostics(baseDeps({ log: manyErrors }));
  const manySec = sectionOf(mdMany, 'Últimos erros');
  const manyBlock = manySec.match(/```text\n([\s\S]*?)\n```/);
  assert.ok(manyBlock);
  const manyLines = manyBlock[1].split('\n');
  assert.equal(manyLines.length, 40);
  assert.equal(manyLines[0], 'erro numero 16');
  assert.equal(manyLines[39], 'erro numero 55');
});

test('conversas recentes limitam a 10 mais recentes e deps vazio não quebra', async () => {
  const sessions = Array.from({ length: 15 }, (_, i) => ({
    id: `s-${i + 1}`,
    title: `Conversa ${i + 1}`,
    updated: NOW + i * 1000,
    turns: i + 1,
    spend: { tokens: (i + 1) * 100, turns: i + 1, byEngine: {} },
  }));
  const md = await buildDiagnostics(baseDeps({ sessions }));
  const conv = sectionOf(md, 'Conversas recentes');
  const items = conv.split('\n').filter((l) => l.startsWith('- '));
  assert.equal(items.length, 10);
  assert.match(items[0], /Conversa 15/);
  assert.match(items[9], /Conversa 6/);
  assert.equal(conv.includes('Conversa 5'), false);

  const empty = await buildDiagnostics({});
  assert.match(empty, /## Versões/);
  assert.match(empty, /## Log/);
});
