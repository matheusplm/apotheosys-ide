#!/usr/bin/env node
// Mede o índice interno num repositório e compara a recuperação com a busca textual simples
// (arquivos ordenados pelos termos do pedido que contêm, como um grep feito por um agente).
// Precisa de node:sqlite: rode com o runtime da IDE (ELECTRON_RUN_AS_NODE=1 <Apotheosys> ...).
//
//   node scripts/index-bench.mjs --questions <perguntas.json> [--unrelated <sem-relacao.json>]
//     [--repo <pasta>] [--data <pasta>] [--runtime <index-runtime>] [--no-vectors]
//     [--hot a.js,b.js] [--checkpoints 0.1,0.25,0.5] [--throttle-seconds 30]
//
// perguntas.json: [{ "q": "onde a porta decide responder direto?", "file": "gate.js" }, ...]
// sem-relacao.json: [{ "q": "configura o Stripe no checkout" }, ...] (pedidos sem nada no projeto)
//
// Mede: texto pronto, recuperação só com texto e ao longo da geração dos vetores (tempo até os
// primeiros resultados úteis), tempo até os arquivos prioritários terem vetor, CPU e memória,
// ritmo dos vetores com a IDE ociosa e em uso, e se a nota do turno some quando nada tem relação.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const { WorktreeIndex } = require('../lib/project-index/indexer.js');
const { Embedder } = require('../lib/project-index/embedder.js');
const { trackedFiles, statInside, readText } = require('../lib/project-index/files.js');
const { queryTerms } = require('../lib/project-index/store.js');
const { formatContextNote, relevantHits, RELEVANCE } = require('../lib/project-index/manager.js');

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
};
const repo = path.resolve(arg('--repo', ROOT));
const questions = JSON.parse(fs.readFileSync(arg('--questions'), 'utf8'));
const unrelated = arg('--unrelated') ? JSON.parse(fs.readFileSync(arg('--unrelated'), 'utf8')) : [];
const data = path.resolve(arg('--data', fs.mkdtempSync(path.join(os.tmpdir(), 'apo-bench-'))));
const runtime = path.resolve(arg('--runtime', path.join(ROOT, 'index-runtime')));
const vectors = !process.argv.includes('--no-vectors');
const hot = (arg('--hot', '') || '').split(',').map(s => s.trim()).filter(Boolean);
const checkpoints = (arg('--checkpoints', '0.1,0.25,0.5') || '').split(',').map(Number).filter(n => n > 0 && n < 1).sort();
const throttleSeconds = Number(arg('--throttle-seconds', '0')) || 0;
const REST_IDLE_MS = 15;
const REST_ACTIVE_MS = 2500;

let peak = 0;
const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 100);
const mb = (n) => (n / 1048576).toFixed(1);
const dirSize = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, e) => sum + (e.isDirectory() ? dirSize(path.join(dir, e.name)) : fs.statSync(path.join(dir, e.name)).size), 0);
const cpuShare = (cpu, ms) => Number((((cpu.user + cpu.system) / 1000) / ms).toFixed(2));

const rank = (list, file) => {
  const i = list.indexOf(file);
  return i < 0 ? null : i + 1;
};
const score = (rows, key) => {
  const at = (k) => rows.filter(r => r[key] && r[key] <= k).length;
  const mrr = rows.reduce((s, r) => s + (r[key] ? 1 / r[key] : 0), 0) / rows.length;
  return { top1: at(1), top3: at(3), top6: at(6), mrr: Number(mrr.toFixed(3)) };
};

const embedder = vectors ? new Embedder(runtime, { log: () => {} }) : null;
const index = await new WorktreeIndex({ root: repo, dataDir: data, embedder, log: () => {} }).open();
const started = Date.now();
let t = Date.now();
const changed = await index.reconcile();
const textMs = Date.now() - t;

// recuperação num momento da indexação: posição do arquivo esperado e latência
async function evaluate() {
  const rows = [];
  const latencies = [];
  for (const { q, file } of questions) {
    const t0 = Date.now();
    const result = await index.search(q, { limit: 6 });
    latencies.push(Date.now() - t0);
    rows.push({ q, file, index: rank([...new Set(result.results.map(r => r.path))], file), result });
  }
  return { rows, latencies, ...score(rows, 'index') };
}

const progress = [];
const snap = async (label) => {
  const e = await evaluate();
  const st = index.status();
  progress.push({ etapa: label, segundos: Number(((Date.now() - started) / 1000).toFixed(1)), vetores: st.vectors, de: st.hashes, top1: e.top1, top3: e.top3, mrr: e.mrr });
  return e;
};
await snap('só texto');

let embedded = 0;
let vectorMs = 0;
let vectorCpu = null;
let loadMs = null;
let hotReadyS = null;
const throttle = { ociosa: null, em_uso: null };
if (vectors && embedder.available()) {
  t = Date.now();
  await embedder.load();
  loadMs = Date.now() - t;
  if (hot.length) index.prioritize(hot);
  const total = index.store.pendingCount(embedder.model);
  const marks = checkpoints.map(f => Math.ceil(total * f));
  const hotPending = () => (hot.length ? index.store.db.prepare(`SELECT COUNT(DISTINCT c.hash) AS n FROM chunks c LEFT JOIN vectors v ON v.hash = c.hash AND v.model = ?
    WHERE v.hash IS NULL AND c.path IN (SELECT value FROM json_each(?))`).get(embedder.model, JSON.stringify(hot)).n : 0);
  // janelas de ritmo: primeiro com a IDE ociosa, depois como se o usuário estivesse digitando
  const windows = throttleSeconds ? [
    { key: 'ociosa', until: throttleSeconds * 1000, rest: REST_IDLE_MS },
    { key: 'em_uso', until: throttleSeconds * 2000, rest: REST_ACTIVE_MS },
  ] : [];
  const vStart = Date.now();
  const cpu0 = process.cpuUsage();
  let win = null;
  const openWindow = (w) => ({ ...w, t: Date.now(), cpu: process.cpuUsage(), n: 0 });
  const closeWindow = () => {
    if (!win) return;
    const ms = Date.now() - win.t;
    throttle[win.key] = { segundos: Number((ms / 1000).toFixed(1)), trechos_por_s: Number((win.n / (ms / 1000)).toFixed(2)), cpu_nucleos: cpuShare(process.cpuUsage(win.cpu), ms) };
    win = null;
  };
  if (windows.length) win = openWindow(windows[0]);
  let pausedMs = 0;
  embedded = await index.embedPending(null, {
    rest: () => {
      const elapsed = Date.now() - vStart;
      if (win && elapsed >= win.until) {
        const next = windows[windows.findIndex(w => w.key === win.key) + 1];
        closeWindow();
        if (next && elapsed < next.until) win = openWindow(next);
      }
      return win ? win.rest : REST_IDLE_MS;
    },
    onBatch: async (items, done) => {
      if (win) win.n += items.length;
      if (hot.length && hotReadyS === null && hotPending() === 0) hotReadyS = Number(((Date.now() - started) / 1000).toFixed(1));
      while (marks.length && done >= marks[0]) {
        marks.shift();
        const p0 = Date.now();
        await snap(`${Math.round((done / total) * 100)}% dos vetores`);
        pausedMs += Date.now() - p0;
      }
    },
  });
  closeWindow();
  vectorMs = Date.now() - vStart - pausedMs;
  vectorCpu = cpuShare(process.cpuUsage(cpu0), Date.now() - vStart);
}
const final = await snap('vetores completos');

// pequeno diff: uma linha nova num arquivo rastreado, depois desfeita
const probe = (await trackedFiles(repo)).find(f => /\.(js|ts|py|md)$/.test(f));
let updateMs = null;
if (probe) {
  const file = path.join(repo, ...probe.split('/'));
  const original = fs.readFileSync(file);
  try {
    fs.appendFileSync(file, '\n// apotheosysbenchmarcador\n');
    t = Date.now();
    await index.reconcile();
    if (vectors) await index.embedPending();
    updateMs = Date.now() - t;
  } finally {
    fs.writeFileSync(file, original);
    await index.reconcile();
    if (vectors) await index.embedPending();
  }
}

// busca textual de referência
const files = await trackedFiles(repo);
const texts = new Map();
for (const rel of files) {
  const st = await statInside(repo, rel);
  if (!st) continue;
  const text = await readText(st.abs).catch(() => null);
  if (text) texts.set(rel, text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase());
}
function grepRank(q) {
  const terms = queryTerms(q).filter(w => w.length >= 3);
  return [...texts].map(([rel, text]) => {
    let hits = 0;
    let count = 0;
    for (const term of terms) {
      const n = text.split(term).length - 1;
      if (n) { hits++; count += n; }
    }
    return { rel, hits, count };
  }).filter(x => x.hits).sort((a, b) => b.hits - a.hits || b.count - a.count).map(x => x.rel);
}
for (const row of final.rows) row.grep = rank(grepRank(row.q), row.file);

// nota do turno: com o filtro de relevância, o arquivo certo continua? e o pedido sem relação fica sem nota?
const brief = (hit) => ({ path: hit.path, via: hit.via, similaridade: hit.similarity, termos: `${hit.matched}/${hit.terms}` });
const unrelatedRows = [];
for (const { q } of unrelated) unrelatedRows.push({ q, result: await index.search(q, { limit: 6 }) });
function noteStats(limits) {
  let kept = 0;
  let chars = 0;
  for (const row of final.rows) {
    const filtered = relevantHits(row.result, limits);
    if (filtered.results.some(h => h.path === row.file)) kept++;
    chars += formatContextNote(filtered)?.text.length || 0;
  }
  const silent = unrelatedRows.filter(row => !formatContextNote(relevantHits(row.result, limits))).length;
  return { arquivo_certo_na_nota: kept, de: final.rows.length, sem_relacao_sem_nota: silent, de_sem_relacao: unrelatedRows.length, contexto_medio: Math.round(chars / final.rows.length) };
}
const grid = [];
for (const strong of [0.6, 0.67, 0.75, 0.85, 1.01]) {
  for (const coverage of [0.34, 0.4, 0.5, 0.6]) grid.push({ strong, coverage, ...noteStats({ ...RELEVANCE, strong, coverage }) });
}
clearInterval(sampler);

const st = index.status();
const latencies = [...final.latencies].sort((a, b) => a - b);
const report = {
  repositorio: repo,
  arquivos: st.files,
  trechos: st.chunks,
  vetores: st.vectors,
  indice_mb: Number(mb(dirSize(path.join(data, 'indexes')))),
  runtime_mb: fs.existsSync(runtime) ? Number(mb(dirSize(runtime))) : null,
  texto_pronto_ms: textMs,
  arquivos_atualizados: changed,
  carga_do_modelo_ms: loadMs,
  vetores_gerados: embedded,
  vetores_ms: vectorMs,
  vetores_por_s: vectorMs ? Number((embedded / (vectorMs / 1000)).toFixed(2)) : null,
  cpu_nucleos_durante_vetores: vectorCpu,
  prioritarios: hot.length ? { arquivos: hot, prontos_em_s: hotReadyS } : null,
  ritmo: throttleSeconds ? throttle : null,
  pico_ram_mb: Number(mb(peak)),
  atualizacao_pequeno_diff_ms: updateMs,
  busca_ms: { mediana: latencies[Math.floor(latencies.length / 2)], max: latencies.at(-1) },
  evolucao: progress,
  indice: score(final.rows, 'index'),
  busca_textual: score(final.rows, 'grep'),
  nota: { filtro_atual: { ...RELEVANCE, ...noteStats(RELEVANCE) }, sem_filtro: noteStats({ strong: 0, strongMatched: 0, coverage: 0, matched: 0 }), grade: grid },
  perguntas: final.rows.map(r => ({ q: r.q, file: r.file, index: r.index, grep: r.grep, top: r.result.results.slice(0, 3).map(brief) })),
  sem_relacao: unrelatedRows.map(r => ({ q: r.q, top: r.result.results.slice(0, 3).map(brief), nota: !!formatContextNote(relevantHits(r.result)) })),
};
index.close();
console.log(JSON.stringify(report, null, 2));
