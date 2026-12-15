'use strict';
// Banco SQLite de um worktree: arquivos, trechos, símbolos, busca textual (FTS5) e vetores.
// Cada worktree tem o próprio arquivo, então resultados da árvore principal e de um worktree não se
// misturam. Vetores ficam por hash do trecho: trecho igual (arquivo renomeado, trecho que não mudou)
// reaproveita o vetor sem gerar embedding de novo.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { splitWords } = require('./chunker');

const SCHEMA = 3;
const MIN_SIMILARITY = 0.75;
// arquivos que raramente respondem a um pedido: ganham vetor depois do resto (a busca por texto já os cobre)
const LOW_VALUE_SQL = `CASE WHEN lower(c.path) GLOB '*changelog*' OR lower(c.path) GLOB '*history.md' OR lower(c.path) GLOB '*changes.md'
  OR c.path GLOB '*fixtures/*' OR c.path GLOB '*__snapshots__/*' OR c.path GLOB '*testdata/*'
  OR lower(c.path) GLOB '*.csv' OR lower(c.path) GLOB '*.tsv' OR lower(c.path) GLOB '*.svg' OR lower(c.path) GLOB '*.snap'
  OR lower(c.path) GLOB '*.lock' OR lower(c.path) GLOB '*.ndjson' THEN 1 ELSE 0 END`;

function loadSqlite() {
  try {
    return require('node:sqlite');
  } catch (error) {
    const e = new Error(`SQLite embutido indisponível neste runtime (Node ${process.versions.node})`);
    e.code = 'INDEX_NO_SQLITE';
    e.cause = error;
    throw e;
  }
}

function dbFile(dir, worktree) {
  const key = process.platform === 'win32' ? worktree.toLowerCase() : worktree;
  return path.join(dir, 'indexes', crypto.createHash('sha256').update(key).digest('hex').slice(0, 20) + '.sqlite');
}

function removeDb(file) {
  for (const f of [file, file + '-wal', file + '-shm', file + '-journal']) fs.rmSync(f, { force: true });
}

const STOP = new Set(('a o os as um uma uns umas de do da dos das em no na nos nas por para pra com sem que qual quais como onde quando ' +
  'e ou se ao aos é ser foi esta este isso esse essa isto aqui ali lá me te nos meu minha nosso nossa seu sua ele ela eles elas ' +
  'the of to in on at for with and or is are be it this that from by as an what how where which who why does do').split(/\s+/));

function queryTerms(query) {
  const words = String(query || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];
  return [...new Set(words.filter(w => w.length > 1 && !STOP.has(w)))].slice(0, 16);
}

// nomes exatos citados no pedido: `entre crases`, camelCase, snake_case, rotas e caminhos
function exactNames(query) {
  const q = String(query || '');
  const out = new Set();
  for (const m of q.matchAll(/`([^`]{2,80})`/g)) out.add(m[1].trim());
  for (const m of q.matchAll(/[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g)) {
    const w = m[0];
    if (/[a-z][A-Z]|_|\$|\./.test(w) || /^[A-Z][a-z]+[A-Z]/.test(w)) out.add(w.split('.').at(-1));
  }
  for (const m of q.matchAll(/\/[\w\-/:{}.]+/g)) out.add(m[0]);
  return [...out].filter(Boolean).slice(0, 8);
}

class IndexStore {
  constructor(file, { project, worktree }) {
    const { DatabaseSync } = loadSqlite();
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = this.openChecked(DatabaseSync, { project, worktree });
    this.generation = 0;
    this.matrix = null;
  }

  openChecked(DatabaseSync, identity) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let db;
      try {
        db = new DatabaseSync(this.file);
        db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=OFF;');
        db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)');
        const schema = db.prepare("SELECT value FROM meta WHERE key='schema'").get()?.value;
        const fresh = schema === undefined;
        if (!fresh && Number(schema) !== SCHEMA) throw Object.assign(new Error('formato antigo'), { rebuild: true });
        if (fresh) this.create(db, identity);
        else db.prepare('SELECT 1 FROM chunks_fts LIMIT 1').get();
        return db;
      } catch (error) {
        try { db?.close(); } catch { /* já fechado */ }
        // formato antigo ou banco corrompido: o índice é reconstruível, recomeça do zero
        if (attempt === 0) { removeDb(this.file); continue; }
        throw error;
      }
    }
    throw new Error('não consegui abrir o índice');
  }

  create(db, { project, worktree }) {
    db.exec(`
      CREATE TABLE files(path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime INTEGER NOT NULL, hash TEXT NOT NULL, chunks INTEGER NOT NULL, indexed_at INTEGER NOT NULL);
      CREATE TABLE chunks(id INTEGER PRIMARY KEY, path TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, hash TEXT NOT NULL, text TEXT NOT NULL, symbols TEXT NOT NULL);
      CREATE INDEX chunks_path ON chunks(path);
      CREATE INDEX chunks_hash ON chunks(hash);
      CREATE TABLE symbols(lname TEXT NOT NULL, name TEXT NOT NULL, chunk_id INTEGER NOT NULL);
      CREATE INDEX symbols_lname ON symbols(lname);
      CREATE INDEX symbols_chunk ON symbols(chunk_id);
      CREATE TABLE vectors(hash TEXT NOT NULL, model TEXT NOT NULL, vec BLOB NOT NULL, PRIMARY KEY(hash, model));
      CREATE VIRTUAL TABLE chunks_fts USING fts5(text, symbols, path, content='chunks', content_rowid='id', tokenize="unicode61 remove_diacritics 2");
      CREATE TRIGGER chunks_ai AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts(rowid, text, symbols, path) VALUES (new.id, new.text, new.symbols, new.path);
      END;
      CREATE TRIGGER chunks_ad AFTER DELETE ON chunks BEGIN
        INSERT INTO chunks_fts(chunks_fts, rowid, text, symbols, path) VALUES ('delete', old.id, old.text, old.symbols, old.path);
        DELETE FROM symbols WHERE chunk_id = old.id;
      END;
    `);
    const put = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
    put.run('schema', String(SCHEMA));
    put.run('project', project);
    put.run('worktree', worktree);
    put.run('created_at', String(Date.now()));
  }

  meta(key) {
    return this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
  }

  setMeta(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, String(value));
  }

  files() {
    const map = new Map();
    for (const row of this.db.prepare('SELECT path, size, mtime, hash FROM files').iterate()) map.set(row.path, row);
    return map;
  }

  touch(rel, size, mtime) {
    this.db.prepare('UPDATE files SET size = ?, mtime = ? WHERE path = ?').run(size, mtime, rel);
  }

  // troca os trechos de um arquivo numa transação: interrupção no meio deixa o estado anterior válido
  replaceFile(rel, { size, mtime, hash }, chunks) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM chunks WHERE path = ?').run(rel);
      const insert = db.prepare('INSERT INTO chunks(path, start_line, end_line, hash, text, symbols) VALUES (?, ?, ?, ?, ?, ?)');
      const symbol = db.prepare('INSERT INTO symbols(lname, name, chunk_id) VALUES (?, ?, ?)');
      for (const c of chunks) {
        const searchable = [...c.symbols, ...c.symbols.flatMap(splitWords)].join(' ');
        const { lastInsertRowid } = insert.run(rel, c.start, c.end, c.hash, c.text, searchable);
        for (const name of c.symbols) symbol.run(name.toLowerCase(), name, Number(lastInsertRowid));
      }
      db.prepare('INSERT OR REPLACE INTO files(path, size, mtime, hash, chunks, indexed_at) VALUES (?, ?, ?, ?, ?, ?)').run(rel, size, mtime, hash, chunks.length, Date.now());
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    this.generation++;
  }

  removeFile(rel) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('DELETE FROM chunks WHERE path = ?').run(rel);
      db.prepare('DELETE FROM files WHERE path = ?').run(rel);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    this.generation++;
  }

  // trechos sem vetor, na ordem em que vale gerar: arquivos prioritários (abertos, achados em buscas)
  // na ordem dada, depois os de mais valor (código antes de histórico e dados), os alterados por último primeiro
  pendingVectors(model, limit = 8, priority = []) {
    return this.db.prepare(`WITH hot(path, pos) AS (SELECT value, CAST(key AS INTEGER) FROM json_each(?))
      SELECT c.hash AS hash, MIN(c.text) AS text, MIN(c.path) AS path, MIN(COALESCE(h.pos, 1000000)) AS pri,
        MIN(${LOW_VALUE_SQL}) AS low, MAX(f.mtime) AS mtime
      FROM chunks c JOIN files f ON f.path = c.path
      LEFT JOIN hot h ON h.path = c.path
      LEFT JOIN vectors v ON v.hash = c.hash AND v.model = ?
      WHERE v.hash IS NULL GROUP BY c.hash ORDER BY pri, low, mtime DESC LIMIT ?`).all(JSON.stringify(priority.slice(0, 200)), model, limit);
  }

  // fração dos trechos distintos que já têm vetor deste modelo (guardada até o banco mudar)
  vectorCoverage(model) {
    if (this.coverage?.generation === this.generation && this.coverage.model === model) return this.coverage.value;
    const { hashes, vectors } = this.counts(model);
    const value = hashes ? vectors / hashes : 0;
    this.coverage = { generation: this.generation, model, value };
    return value;
  }

  pendingCount(model) {
    return this.db.prepare('SELECT COUNT(DISTINCT c.hash) AS n FROM chunks c LEFT JOIN vectors v ON v.hash = c.hash AND v.model = ? WHERE v.hash IS NULL').get(model).n;
  }

  saveVectors(model, items) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const put = db.prepare('INSERT OR REPLACE INTO vectors(hash, model, vec) VALUES (?, ?, ?)');
      for (const { hash, vec } of items) put.run(hash, model, new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    this.generation++;
  }

  // vetores de trechos que saíram do índice e de outros modelos
  pruneVectors(model) {
    this.db.prepare('DELETE FROM vectors WHERE model <> ? OR hash NOT IN (SELECT hash FROM chunks)').run(model);
  }

  counts(model) {
    const files = this.db.prepare('SELECT COUNT(*) AS n FROM files').get().n;
    const chunks = this.db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n;
    const hashes = this.db.prepare('SELECT COUNT(DISTINCT hash) AS n FROM chunks').get().n;
    const vectors = model ? this.db.prepare('SELECT COUNT(*) AS n FROM vectors v WHERE v.model = ? AND EXISTS (SELECT 1 FROM chunks c WHERE c.hash = v.hash)').get(model).n : 0;
    return { files, chunks, hashes, vectors };
  }

  textSearch(query, limit = 30) {
    const terms = queryTerms(query);
    if (!terms.length) return [];
    const match = terms.map(t => `"${t.replace(/"/g, '')}"${t.length >= 4 ? '*' : ''}`).join(' OR ');
    try {
      return this.db.prepare(`SELECT rowid AS id, bm25(chunks_fts, 1.0, 2.5, 1.5) AS rank FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?`).all(match, limit).map(r => r.id);
    } catch {
      return [];
    }
  }

  symbolSearch(query, limit = 20) {
    const names = exactNames(query);
    if (!names.length) return [];
    const stmt = this.db.prepare('SELECT DISTINCT chunk_id AS id FROM symbols WHERE lname = ? LIMIT ?');
    const ids = [];
    for (const name of names) for (const r of stmt.all(name.toLowerCase(), limit)) if (!ids.includes(r.id)) ids.push(r.id);
    // nome citado que não é declarado em lugar nenhum: procura o texto literal
    if (!ids.length) {
      const like = this.db.prepare("SELECT id FROM chunks WHERE text LIKE ? ESCAPE '\\' LIMIT ?");
      for (const name of names) {
        if (name.length < 4) continue;
        for (const r of like.all('%' + name.replace(/[\\%_]/g, m => '\\' + m) + '%', limit)) if (!ids.includes(r.id)) ids.push(r.id);
      }
    }
    return ids.slice(0, limit);
  }

  pathSearch(query, limit = 10) {
    const parts = String(query || '').match(/[\w.-]+\.[a-z0-9]{1,6}\b|[\w-]+\/[\w./-]+/gi) || [];
    if (!parts.length) return [];
    const stmt = this.db.prepare("SELECT id FROM chunks WHERE path LIKE ? ESCAPE '\\' ORDER BY start_line LIMIT ?");
    const ids = [];
    for (const part of parts.slice(0, 4)) for (const r of stmt.all('%' + part.replace(/[\\%_]/g, m => '\\' + m) + '%', 3)) if (!ids.includes(r.id)) ids.push(r.id);
    return ids.slice(0, limit);
  }

  // busca vetorial exata: produto escalar contra todos os vetores (todos normalizados).
  // Devolve { id, score } em ordem de semelhança, acima do corte mínimo.
  vectorSearch(model, queryVec, limit = 30) {
    if (!queryVec) return [];
    if (!this.matrix || this.matrix.generation !== this.generation || this.matrix.model !== model) {
      const rows = this.db.prepare('SELECT c.id AS id, v.vec AS vec FROM chunks c JOIN vectors v ON v.hash = c.hash AND v.model = ?').all(model);
      const dim = queryVec.length;
      const data = new Float32Array(rows.length * dim);
      const ids = new Array(rows.length);
      rows.forEach((row, i) => {
        ids[i] = row.id;
        const bytes = row.vec;
        data.set(new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), i * dim);
      });
      this.matrix = { generation: this.generation, model, ids, data, dim };
    }
    const { ids, data, dim } = this.matrix;
    if (dim !== queryVec.length || !ids.length) return [];
    const scores = new Float32Array(ids.length);
    for (let i = 0; i < ids.length; i++) {
      let s = 0;
      const base = i * dim;
      for (let k = 0; k < dim; k++) s += data[base + k] * queryVec[k];
      scores[i] = s;
    }
    const order = [...scores.keys()].sort((a, b) => scores[b] - scores[a]).slice(0, limit);
    return order.filter(i => scores[i] > MIN_SIMILARITY).map(i => ({ id: ids[i], score: Number(scores[i].toFixed(4)) }));
  }

  chunks(ids) {
    if (!ids.length) return [];
    const stmt = this.db.prepare('SELECT id, path, start_line, end_line, text FROM chunks WHERE id = ?');
    return ids.map(id => stmt.get(id)).filter(Boolean);
  }

  close() {
    try { this.db.close(); } catch { /* já fechado */ }
    this.matrix = null;
  }
}

module.exports = { IndexStore, SCHEMA, dbFile, removeDb, queryTerms, exactNames, loadSqlite };
