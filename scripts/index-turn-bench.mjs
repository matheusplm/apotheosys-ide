#!/usr/bin/env node
// Mede o efeito da nota automática do índice no turno inteiro: a mesma tarefa de leitura, com o
// mesmo modelo e as mesmas ferramentas (Read, Grep, Glob), com e sem os trechos do índice no pedido.
// Compara tokens de entrada e saída, leituras e buscas, tempo até a resposta e acerto (arquivo
// citado e pontos esperados). Inclui pedidos sem nada no projeto, que devem sair sem nota.
// Gasta cota de verdade. Precisa de node:sqlite: rode com o runtime da IDE.
//
//   ELECTRON_RUN_AS_NODE=1 <Apotheosys> scripts/index-turn-bench.mjs --tasks test/bench/turno-tarefas.json
//     [--data <pasta do índice>] [--runtime <index-runtime>] [--model sonnet] [--repeat 1] [--out r.json]
//
// tarefas: [{ "q": "...", "files": ["gate.js"], "keywords": ["regex"], "unrelated": false }]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const { WorktreeIndex } = require('../lib/project-index/indexer.js');
const { Embedder } = require('../lib/project-index/embedder.js');
const { formatContextNote, relevantHits, worthSearching } = require('../lib/project-index/manager.js');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const repo = path.resolve(arg('--repo', ROOT));
const tasks = JSON.parse(fs.readFileSync(arg('--tasks'), 'utf8'));
const data = path.resolve(arg('--data', fs.mkdtempSync(path.join(os.tmpdir(), 'apo-turno-'))));
const runtime = path.resolve(arg('--runtime', path.join(ROOT, 'index-runtime')));
const model = arg('--model', 'sonnet');
const repeat = Number(arg('--repeat', '1')) || 1;
const out = arg('--out', null);
const claudeExe = process.env.APO_CLAUDE_EXE || path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');

// índice do repositório (reaproveita o banco da pasta indicada; gera vetores que faltarem)
const embedder = new Embedder(runtime, { log: () => {} });
const index = await new WorktreeIndex({ root: repo, dataDir: data, embedder, log: () => {} }).open();
await index.reconcile();
const pending = embedder.available() ? index.store.pendingCount(embedder.model) : 0;
if (pending) {
  console.error(`gerando ${pending} vetores que faltam no índice...`);
  await index.embedPending();
}
await embedder.load().catch(() => {});

// a mesma decisão do manager: só pedidos com termos suficientes e só trechos com relação clara
async function noteFor(q) {
  if (!worthSearching(q)) return null;
  const result = await index.search(q, { limit: 6 });
  return formatContextNote(relevantHits(result, undefined, q))?.text || null;
}

function runClaude(prompt) {
  return new Promise((resolve) => {
    const args = ['-p', '--model', model, '--output-format', 'stream-json', '--verbose', '--tools', 'Read,Grep,Glob',
      '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'];
    const started = Date.now();
    const child = spawn(claudeExe, args, { cwd: repo, windowsHide: true, env: process.env });
    let buffer = '';
    const tools = {};
    const reads = new Set();
    let result = null;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'assistant') {
          for (const part of ev.message?.content || []) {
            if (part.type !== 'tool_use') continue;
            tools[part.name] = (tools[part.name] || 0) + 1;
            if (part.name === 'Read' && part.input?.file_path) reads.add(path.relative(repo, path.resolve(repo, part.input.file_path)).split(path.sep).join('/'));
          }
        }
        if (ev.type === 'result') result = ev;
      }
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, err: err.slice(-500), ms: Date.now() - started, tools, reads: [...reads], result }));
    child.stdin.end(prompt);
  });
}

function grade(task, text) {
  const answer = String(text || '');
  const files = task.files.filter(f => answer.includes(f) || answer.includes(path.basename(f))).length;
  const keywords = task.keywords.filter(k => new RegExp(k, 'i').test(answer)).length;
  const total = task.files.length + task.keywords.length;
  return { acerto: total ? Number(((files + keywords) / total).toFixed(2)) : 1, arquivos: `${files}/${task.files.length}`, pontos: `${keywords}/${task.keywords.length}` };
}

const INSTRUCTION = 'Responda em português, de forma direta, citando arquivo e linha do código que sustenta a resposta. Só leia e busque: não altere nada.';
const rows = [];
let order = 0;
for (let rep = 0; rep < repeat; rep++) {
  for (const task of tasks) {
    const note = await noteFor(task.q);
    // alterna quem vai primeiro, para o cache do prompt não favorecer sempre o mesmo lado
    const arms = (order++ % 2 === 0) ? ['com nota', 'sem nota'] : ['sem nota', 'com nota'];
    for (const arm of arms) {
      const withNote = arm === 'com nota';
      const prompt = [withNote && note ? note : null, task.q, INSTRUCTION].filter(Boolean).join('\n\n');
      const r = await runClaude(prompt);
      const usage = r.result?.usage || {};
      const row = {
        tarefa: task.q, lado: arm, rodada: rep + 1, nota_enviada: withNote ? !!note : false, nota_caracteres: withNote && note ? note.length : 0,
        ok: r.code === 0 && r.result?.subtype === 'success',
        ms: r.result?.duration_ms ?? r.ms,
        turnos: r.result?.num_turns ?? null,
        entrada: (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0),
        entrada_nova: (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0),
        saida: usage.output_tokens || 0,
        custo_usd: r.result?.total_cost_usd ?? null,
        ferramentas: r.tools,
        leituras: r.reads.length,
        buscas: (r.tools.Grep || 0) + (r.tools.Glob || 0),
        ...grade(task, r.result?.result),
        resposta: String(r.result?.result || r.err).slice(0, 1200),
      };
      rows.push(row);
      console.error(`${row.ok ? 'ok' : 'FALHOU'} ${arm.padEnd(8)} ${row.ms} ms, ${row.entrada} entrada, ${row.saida} saída, ${row.leituras} leituras, ${row.buscas} buscas, acerto ${row.acerto}: ${task.q.slice(0, 70)}`);
    }
  }
}
index.close();

const side = (arm) => {
  const mine = rows.filter(r => r.lado === arm && r.ok);
  const sum = (k) => mine.reduce((s, r) => s + (r[k] || 0), 0);
  const med = (k) => { const v = mine.map(r => r[k]).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
  return {
    execucoes: mine.length, acerto_medio: Number((sum('acerto') / (mine.length || 1)).toFixed(2)),
    entrada_total: sum('entrada'), entrada_nova_total: sum('entrada_nova'), saida_total: sum('saida'),
    leituras_total: sum('leituras'), buscas_total: sum('buscas'), turnos_total: sum('turnos'),
    tempo_mediana_ms: med('ms'), tempo_total_s: Math.round(sum('ms') / 1000), custo_usd: Number(sum('custo_usd').toFixed(4)),
  };
};
const report = {
  data: new Date().toISOString(), modelo: model, repositorio: repo, repeticoes: repeat,
  resumo: { 'com nota': side('com nota'), 'sem nota': side('sem nota') },
  execucoes: rows,
};
if (out) fs.writeFileSync(out, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.resumo, null, 2));
