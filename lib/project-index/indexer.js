'use strict';
// Índice de um worktree: reconcilia o banco com os arquivos rastreados (edição, renome, exclusão,
// troca de branch e eventos perdidos do watcher dão no mesmo caminho), gera vetores só para trechos
// novos e responde buscas combinando texto, símbolos, caminho e semântica.
const crypto = require('node:crypto');
const { IndexStore, dbFile, queryTerms } = require('./store');
const { gitInfo, trackedFiles, statInside, readText, globToRegExp } = require('./files');
const { chunkText } = require('./chunker');

const yieldNow = () => new Promise(resolve => setImmediate(resolve));
const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const SNIPPET_LINES = 8;
const SNIPPET_CHARS = 420;
const SEMANTIC_MIN_COVERAGE = 0.9;

class WorktreeIndex {
  constructor({ root, dataDir, embedder, log = () => {}, exclude = [] }) {
    this.root = root;
    this.dataDir = dataDir;
    this.embedder = embedder;
    this.log = log;
    this.patterns = exclude.map(globToRegExp);
    this.state = 'abrindo';
    this.error = null;
    this.progress = { done: 0, total: 0 };
    this.head = '';
    this.lastReconcile = 0;
    this.dirty = true;
    // arquivos que pedem vetor antes dos outros: abertos no editor e achados em buscas recentes
    this.hot = new Map();
    this.hotGeneration = 0;
  }

  prioritize(paths) {
    const list = (paths || []).filter(p => typeof p === 'string' && p && !p.startsWith('..') && !p.includes('\\')).slice(0, 50);
    if (!list.length) return;
    // o pedido mais recente vem antes; dentro dele, o primeiro da lista é o mais importante
    const stamp = (this.hotSeq = (this.hotSeq || 0) + 1000);
    list.forEach((p, i) => { this.hot.delete(p); this.hot.set(p, stamp - i); });
    while (this.hot.size > 200) this.hot.delete(this.hot.keys().next().value);
    this.hotGeneration++;
  }

  priority() {
    return [...this.hot.entries()].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  }

  async open() {
    const info = await gitInfo(this.root);
    this.worktree = info.worktree;
    this.project = info.project;
    this.head = info.head;
    this.store = new IndexStore(dbFile(this.dataDir, this.worktree), { project: this.project, worktree: this.worktree });
    return this;
  }

  setExclude(exclude) {
    const next = (exclude || []).map(globToRegExp);
    if (next.map(String).join('|') !== this.patterns.map(String).join('|')) {
      this.patterns = next;
      this.dirty = true;
    }
  }

  // compara a lista rastreada com o banco; só lê arquivo cujo tamanho ou data mudou
  async reconcile(signal) {
    this.state = 'indexando';
    const started = Date.now();
    const info = await gitInfo(this.worktree).catch(() => null);
    if (info) this.head = info.head;
    const tracked = await trackedFiles(this.worktree, this.patterns);
    const known = this.store.files();
    const wanted = new Set(tracked);
    this.progress = { done: 0, total: tracked.length };
    let changed = 0;
    for (const rel of known.keys()) {
      if (signal?.aborted) return this.stop();
      if (!wanted.has(rel)) {
        this.store.removeFile(rel);
        changed++;
      }
    }
    for (const rel of tracked) {
      if (signal?.aborted) return this.stop();
      this.progress.done++;
      const st = await statInside(this.worktree, rel, this.patterns);
      const before = known.get(rel);
      if (!st) {
        if (before) { this.store.removeFile(rel); changed++; }
        continue;
      }
      if (before && before.size === st.size && before.mtime === st.mtime) continue;
      let text;
      try { text = await readText(st.abs); } catch { text = null; }
      if (text === null) {
        if (before) { this.store.removeFile(rel); changed++; }
        continue;
      }
      const hash = crypto.createHash('sha1').update(text).digest('hex');
      if (before && before.hash === hash) {
        this.store.touch(rel, st.size, st.mtime);
        continue;
      }
      this.store.replaceFile(rel, { size: st.size, mtime: st.mtime, hash }, chunkText(text));
      changed++;
      if (changed % 20 === 0) await yieldNow();
    }
    this.lastReconcile = Date.now();
    this.dirty = false;
    this.state = 'pronto';
    this.log(`${this.worktree}: ${tracked.length} arquivos conferidos, ${changed} atualizados em ${Date.now() - started} ms`);
    return changed;
  }

  stop() {
    this.state = 'interrompido';
    return 0;
  }

  // vetores em lotes pequenos, na ordem de prioridade, com pausa entre eles para não disputar CPU
  // com a IDE (rest pode ser uma função: pausa maior enquanto o usuário digita). Lotes já gravados
  // ficam no banco, então uma interrupção retoma de onde parou.
  async embedPending(signal, { batch = 8, window = 32, rest = 15, shouldYield = () => false, onBatch = null } = {}) {
    if (!this.embedder?.available()) return 0;
    let total = 0;
    let queue = [];
    let seen = -1;
    for (;;) {
      if (signal?.aborted) break;
      // janela de candidatos relida quando acaba ou quando a prioridade muda (arquivo aberto, busca)
      if (!queue.length || seen !== this.hotGeneration) {
        seen = this.hotGeneration;
        queue = this.store.pendingVectors(this.embedder.model, window, this.priority());
        // tamanhos parecidos no mesmo lote (menos preenchimento no modelo), sem passar na frente da prioridade
        for (let i = 0; i < queue.length; i += batch * 2) {
          const part = queue.slice(i, i + batch * 2).sort((a, b) => (a.pri - b.pri) || (a.low - b.low) || (a.text.length - b.text.length));
          queue.splice(i, part.length, ...part);
        }
      }
      const pending = queue.splice(0, batch);
      if (!pending.length) break;
      this.state = 'gerando vetores';
      const vectors = await this.embedder.embed(pending.map(p => p.text), 'passage');
      if (signal?.aborted) break;
      this.store.saveVectors(this.embedder.model, pending.map((p, i) => ({ hash: p.hash, vec: vectors[i] })));
      total += pending.length;
      await onBatch?.(pending, total);
      await pause(typeof rest === 'function' ? rest() : rest);
      if (shouldYield()) break;
    }
    if (total) this.store.pruneVectors(this.embedder.model);
    if (this.state === 'gerando vetores') this.state = 'pronto';
    return total;
  }

  status() {
    const model = this.embedder?.available() ? this.embedder.model : null;
    const counts = this.store ? this.store.counts(model) : { files: 0, chunks: 0, hashes: 0, vectors: 0 };
    return {
      root: this.root, worktree: this.worktree, project: this.project, state: this.state, error: this.error,
      progress: this.progress, head: this.head, lastReconcile: this.lastReconcile,
      semantic: !!model, ...counts,
    };
  }

  async search(query, { limit = 6 } = {}) {
    const started = Date.now();
    const lists = [];
    lists.push({ name: 'símbolo', weight: 1.6, ids: this.store.symbolSearch(query) });
    lists.push({ name: 'caminho', weight: 0.8, ids: this.store.pathSearch(query) });
    lists.push({ name: 'texto', weight: 1.0, ids: this.store.textSearch(query) });
    let semantic = false;
    const similarity = new Map();
    // modelo ainda não carregado: esta busca sai só com texto e o carregamento segue em segundo plano.
    // Com poucos trechos vetorizados, a lista semântica favorece só os que já têm vetor e piora a
    // ordem (medido: MRR 0,65 só com texto, 0,46 com metade dos vetores): espera chegar perto do fim.
    const coverage = this.embedder?.available() ? this.store.vectorCoverage(this.embedder.model) : 0;
    if (this.embedder?.available() && !this.embedder.ready()) this.embedder.load().catch(() => {});
    else if (this.embedder?.available() && coverage >= SEMANTIC_MIN_COVERAGE) {
      try {
        const [vec] = await this.embedder.embed([query], 'query');
        const scored = this.store.vectorSearch(this.embedder.model, vec);
        for (const { id, score } of scored) similarity.set(id, score);
        lists.push({ name: 'semântica', weight: 1.0, ids: scored.map(x => x.id) });
        semantic = true;
      } catch (error) {
        this.log(`busca semântica indisponível: ${error.message}`);
      }
    }
    // fusão por posição (RRF): cada lista contribui pelo lugar do trecho nela
    const score = new Map();
    const via = new Map();
    for (const { name, weight, ids } of lists) {
      ids.forEach((id, rank) => {
        score.set(id, (score.get(id) || 0) + weight / (60 + rank));
        via.set(id, [...(via.get(id) || []), name]);
      });
    }
    const ranked = [...score.keys()].sort((a, b) => score.get(b) - score.get(a));
    const rows = this.store.chunks(ranked.slice(0, limit * 4));
    const perFile = new Map();
    const terms = queryTerms(query);
    const results = [];
    for (const row of rows) {
      const n = perFile.get(row.path) || 0;
      if (n >= 2) continue;
      perFile.set(row.path, n + 1);
      const matched = termsIn(row.text, terms);
      results.push({
        ...snippet(row, terms), score: Number(score.get(row.id).toFixed(5)), via: via.get(row.id),
        similarity: similarity.get(row.id) || 0, matched, terms: terms.length, coverage: terms.length ? Number((matched / terms.length).toFixed(3)) : 0,
      });
      if (results.length >= limit) break;
    }
    return {
      project: this.project, worktree: this.worktree, head: this.head, state: this.state, semantic, vectorCoverage: Number(coverage.toFixed(3)),
      ms: Date.now() - started, results,
    };
  }

  close() {
    this.store?.close();
  }
}

// quantos termos do pedido aparecem no trecho (prefixo de 5 letras cobre flexões: decide/decisão não, decidir/decide sim)
function termsIn(text, terms) {
  const plain = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  return terms.filter(t => plain.includes(t.length > 5 ? t.slice(0, 5) : t)).length;
}

// recorte curto em volta do primeiro termo achado, com as linhas exatas do recorte
function snippet(row, terms) {
  const lines = row.text.split('\n');
  const plain = lines.map(l => l.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase());
  let hit = plain.findIndex(l => terms.some(t => l.includes(t)));
  if (hit < 0) hit = 0;
  const from = Math.max(0, Math.min(hit - 2, lines.length - SNIPPET_LINES));
  let text = lines.slice(from, from + SNIPPET_LINES).join('\n');
  if (text.length > SNIPPET_CHARS) text = text.slice(0, SNIPPET_CHARS) + '…';
  const shown = text.split('\n').length;
  return { path: row.path, startLine: row.start_line + from, endLine: row.start_line + from + shown - 1, chunkStart: row.start_line, chunkEnd: row.end_line, text };
}

module.exports = { WorktreeIndex, snippet, termsIn };
