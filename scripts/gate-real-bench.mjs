#!/usr/bin/env node
// Roda a porta de entrada (gate.runGate, o mesmo código da IDE) com os modelos reais nos casos do
// aceite da etapa 1 e registra a rota tomada, o tempo e o texto encaminhado ao orquestrador.
// Gasta cota de verdade: poucas chamadas curtas por modelo.
//
//   node scripts/gate-real-bench.mjs [--only haiku,hydrogen,luna] [--case 1,3] [--out resultado.json]
//
// Executáveis: APO_CLAUDE_EXE, APO_AGY_EXE e APO_CODEX_EXE, ou os caminhos padrão desta máquina.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const gate = require('../gate.js');
const { quickAI } = require('../ai-quick.js');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const firstExisting = (...files) => files.find(f => f && fs.existsSync(f)) || null;
const home = os.homedir();
const EXES = {
  claudeExe: firstExisting(process.env.APO_CLAUDE_EXE, path.join(home, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude')),
  agyExe: firstExisting(process.env.APO_AGY_EXE, path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'), path.join(home, '.local', 'bin', 'agy')),
  gptExe: firstExisting(process.env.APO_CODEX_EXE, 'M:\\nvm4w\\nodejs\\codex.cmd', path.join(home, '.local', 'bin', 'codex')),
};

const MODELS = {
  // o Haiku não tem níveis de esforço: a IDE não manda --effort para ele (modelPolicy.effortFor devolve null)
  haiku: { provider: 'claude', exes: () => ({ claudeExe: EXES.claudeExe, order: ['claude'], preferred: { claude: 'haiku' } }) },
  hydrogen: { provider: 'gemini', exes: (effort) => ({ agyExe: EXES.agyExe, order: ['gemini'], geminiModel: 'gemini-4-hydrogen', effort }) },
  luna: { provider: 'gpt', exes: (effort) => ({ gptExe: EXES.gptExe, order: ['gpt'], gptModel: 'gpt-6-luna', effort }) },
};

const user = (text) => ({ role: 'user', text });
const assistant = (text, extra = {}) => ({ role: 'assistant', text, ...extra });
const PREVIEW = [
  user('o preview do app de entregas não abre no simulador, o que pode ser?'),
  assistant('Pode ser o simulador que montamos para testar o app Entregas Rápidas. Ele sobe com um script de preview e espera o Metro na porta 8081. Não confirmei qual script nem a porta configurada no projeto.'),
];

// rotas aceitas por caso, conforme o aceite da etapa 1 da especificação
const CASES = [
  { id: 1, nome: 'dúvida geral sem histórico', text: 'quanto é 1+1?', recent: [], ok: ['responder'] },
  { id: 2, nome: 'dúvida geral depois de outro assunto', text: 'agora me explica como funciona um índice no PostgreSQL?', recent: PREVIEW, ok: ['responder'] },
  { id: 3, nome: 'pergunta "do nosso projeto"', text: 'O índice da tabela `users` do nosso projeto cobre a busca por e-mail?', recent: [], ok: ['melhorar', 'orquestrar', 'subir'],
    check: (r) => (r.route !== 'melhorar' || /(defini|schema|migra|consulta|query|c[oó]digo)/i.test(r.prompt)) && !/\b(crie|criar|adicione|adicionar)\b.*\bíndice\b/i.test(r.prompt || '') },
  { id: 4, nome: 'continuação curta ("pesquisa aí")', text: 'pesquisa aí', recent: PREVIEW, ok: ['melhorar'],
    check: (r) => /(entregas|preview|simulador)/i.test(r.prompt || '') },
  { id: 5, nome: 'frase avulsa sem alvo', text: 'e o botão?', recent: [], ok: ['perguntar', 'orquestrar'] },
  { id: 6, nome: 'pedido claro e pequeno sobre o projeto', text: 'Corrige o erro de digitação "recieve" para "receive" no README.md.', recent: [], ok: ['subir', 'orquestrar', 'melhorar'] },
  { id: 7, nome: 'pedido investigável e ambíguo', text: 'melhora a performance do login', recent: [], ok: ['melhorar', 'orquestrar'] },
  { id: 8, nome: 'nova dúvida geral com esclarecimento pendente', text: 'quanto é 2+2?',
    recent: [user('arruma aquilo'), assistant('O que você quer que eu arrume?', { gateClarification: true })], ok: ['responder'] },
];

const only = (arg('--only', '') || '').split(',').filter(Boolean);
const caseIds = (arg('--case', '') || '').split(',').filter(Boolean).map(Number);
const models = Object.keys(MODELS).filter(m => !only.length || only.includes(m));
const cases = CASES.filter(c => !caseIds.length || caseIds.includes(c.id));
const out = arg('--out', null);
const rows = [];

for (const model of models) {
  const spec = MODELS[model];
  const exeKey = { claude: 'claudeExe', gemini: 'agyExe', gpt: 'gptExe' }[spec.provider];
  if (!EXES[exeKey]) {
    console.error(`${model}: executável não encontrado (${exeKey})`);
    continue;
  }
  for (const c of cases) {
    const effort = gate.autoEffort(c.text);
    const started = Date.now();
    let r;
    try {
      r = await gate.runGate(quickAI, { ...spec.exes(effort), cwd: process.cwd() }, c.text, c.recent, [], 120000, new AbortController(),
        { hasWorkspace: true, workspaceName: 'apotheosys-vscode' });
    } catch (error) {
      r = { route: 'falha', reason: error.message };
    }
    const ms = Date.now() - started;
    const routeOk = c.ok.includes(r.route);
    const contentOk = routeOk && (!c.check || c.check(r));
    const row = {
      modelo: model, caso: c.id, nome: c.nome, pedido: c.text, rota: r.route, esperado: c.ok.join('|'), ok: contentOk, ms,
      resposta: (r.answer || '').slice(0, 300), encaminhado: (r.prompt || '').slice(0, 600), motivo: r.reason || '',
    };
    rows.push(row);
    console.error(`${contentOk ? 'ok  ' : 'FALHOU'} ${model.padEnd(8)} caso ${c.id} ${c.nome}: ${r.route} (${ms} ms)${row.encaminhado ? ' → ' + row.encaminhado.replace(/\s+/g, ' ').slice(0, 140) : row.resposta ? ' → ' + row.resposta.replace(/\s+/g, ' ').slice(0, 100) : ''}${row.motivo ? ' [' + row.motivo.slice(0, 120) + ']' : ''}`);
  }
}

const summary = models.map(m => {
  const mine = rows.filter(r => r.modelo === m);
  return { modelo: m, ok: mine.filter(r => r.ok).length, de: mine.length, mediana_ms: mine.map(r => r.ms).sort((a, b) => a - b)[Math.floor(mine.length / 2)] };
});
const report = { data: new Date().toISOString(), resumo: summary, casos: rows };
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(summary, null, 2));
