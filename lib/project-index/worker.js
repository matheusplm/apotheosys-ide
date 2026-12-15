'use strict';
// Worker do índice: um processo por perfil da IDE, compartilhado pelas janelas desse perfil.
// Fala só por pipe local (Windows) ou socket Unix na pasta de dados, sem porta de rede, e exige o
// token gravado em worker.json, que só o usuário lê. Sai sozinho quando a última janela desconecta.
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { PROTOCOL, MARKER, ensureDataDir, infoFile, endpoint, samePath } = require('./paths');
const { Embedder } = require('./embedder');
const { WorktreeIndex } = require('./indexer');
const { gitInfo } = require('./files');
const { loadSqlite } = require('./store');

const IDLE_EXIT_MS = Number(process.env.APOTHEOSYS_INDEX_IDLE_EXIT_MS) || 20000;
const FIRST_CLIENT_MS = 60000;
const RECONCILE_EVERY_MS = 5 * 60 * 1000;
const CHANGE_DEBOUNCE_MS = 2000;
const MAX_LOG = 1024 * 1024;
// enquanto o usuário usa a IDE, os vetores andam devagar (pausa longa entre lotes de ~2 s de CPU)
const ACTIVE_MS = 20000;
const REST_IDLE_MS = 15;
const REST_ACTIVE_MS = Number(process.env.APOTHEOSYS_INDEX_REST_ACTIVE_MS) || 2500;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const dataDir = path.resolve(arg('--data'));
const runtime = arg('--runtime') ? path.resolve(arg('--runtime')) : null;
const version = arg('--version', '0');
ensureDataDir(dataDir);
const logFile = path.join(dataDir, 'worker.log');

function log(message) {
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG) fs.renameSync(logFile, logFile + '.1');
    fs.appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${message}\n`, { mode: 0o600 });
  } catch { /* log é só diagnóstico */ }
}

try { os.setPriority(process.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* sem permissão para mudar prioridade */ }

const embedder = new Embedder(runtime, { log });
const indexes = new Map();
const clients = new Set();
const token = crypto.randomBytes(32).toString('hex');
const address = endpoint(dataDir);
let exitTimer = null;
let lastActivity = 0;
const restMs = () => (Date.now() - lastActivity < ACTIVE_MS ? REST_ACTIVE_MS : REST_IDLE_MS);
let closing = false;
let server = null;

// fila única: uma tarefa de indexação por vez, buscas atendidas entre os passos
const queue = [];
let running = null;

function key(root) {
  return process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
}

function schedule(entry, reason) {
  if (!queue.includes(entry)) queue.push(entry);
  entry.reason = reason;
  pump();
}

async function pump() {
  if (running || closing) return;
  const entry = queue.shift();
  if (!entry) return;
  const controller = new AbortController();
  running = { entry, controller };
  try {
    if (entry.rebuildRequested) {
      entry.rebuildRequested = false;
      const file = entry.index?.store?.file;
      entry.index?.close();
      entry.index = null;
      if (file) require('./store').removeDb(file);
    }
    if (!entry.index) {
      entry.index = await new WorktreeIndex({ root: entry.root, dataDir, embedder, log, exclude: entry.exclude }).open();
    }
    entry.error = null;
    entry.index.error = null;
    await entry.index.reconcile(controller.signal);
    if (!controller.signal.aborted) {
      let yielded = false;
      await entry.index.embedPending(controller.signal, { rest: restMs, shouldYield: () => {
        yielded = queue.length > 0;
        return yielded;
      } });
      if (!controller.signal.aborted && yielded) schedule(entry, 'continuação dos vetores');
    }
  } catch (error) {
    const message = error?.code === 'INDEX_NO_SQLITE' ? error.message : /not a git repository|sem repositório Git/i.test(error?.message || '') ? 'A pasta não é um repositório Git.' : error?.message || String(error);
    entry.error = message;
    if (entry.index) { entry.index.error = message; entry.index.state = 'falhou'; }
    log(`falha em ${entry.root}: ${message}`);
  } finally {
    running = null;
    if (entry.rebuildRequested) schedule(entry, 'reconstrução');
    setImmediate(pump);
  }
}

function entryFor(root, exclude) {
  const k = key(root);
  let entry = indexes.get(k);
  if (!entry) {
    entry = { root: path.resolve(root), exclude: exclude || [], index: null, error: null, timer: null };
    indexes.set(k, entry);
    schedule(entry, 'abertura');
  } else if (exclude && JSON.stringify(exclude) !== JSON.stringify(entry.exclude)) {
    entry.exclude = exclude;
    entry.index?.setExclude(exclude);
    schedule(entry, 'exclusões');
  }
  return entry;
}

function statusOf(entry) {
  if (!entry) return { state: 'fechado' };
  if (!entry.index) return { root: entry.root, state: entry.error ? 'falhou' : 'abrindo', error: entry.error };
  return { ...entry.index.status(), queued: queue.includes(entry) };
}

async function handle(msg) {
  const p = msg.params || {};
  switch (msg.method) {
    case 'open': {
      if (typeof p.root !== 'string' || !path.isAbsolute(p.root)) throw new Error('root precisa ser um caminho absoluto');
      return statusOf(entryFor(p.root, Array.isArray(p.exclude) ? p.exclude.filter(x => typeof x === 'string') : undefined));
    }
    case 'changed': {
      const entry = indexes.get(key(p.root || ''));
      if (!entry) return { state: 'fechado' };
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => schedule(entry, 'mudanças'), CHANGE_DEBOUNCE_MS);
      return { scheduled: true };
    }
    case 'activity': {
      lastActivity = Date.now();
      return { ok: true };
    }
    case 'focus': {
      const entry = indexes.get(key(p.root || ''));
      if (entry?.index && Array.isArray(p.paths)) entry.index.prioritize(p.paths.filter(x => typeof x === 'string'));
      return { ok: !!entry?.index };
    }
    case 'status': {
      if (p.root) return statusOf(indexes.get(key(p.root)));
      return { pid: process.pid, version, protocol: PROTOCOL, semantic: embedder.available(), model: embedder.model, indexes: [...indexes.values()].map(statusOf) };
    }
    case 'search': {
      const entry = indexes.get(key(p.root || '')) || [...indexes.values()].find(e => e.index?.worktree && samePath(e.index.worktree, p.root || ''));
      const index = entry?.index;
      if (!index?.store) return { state: statusOf(entry).state, results: [] };
      if (p.cwd && !samePath(p.cwd, entry.root)) {
        const info = await gitInfo(p.cwd).catch(() => null);
        if (!info || index !== entry.index || !samePath(info.worktree, index.worktree)) return { state: 'fechado', results: [] };
      }
      const limit = Math.max(1, Math.min(20, Number(p.limit) || 6));
      const found = await index.search(String(p.query || '').slice(0, 2000), { limit });
      // arquivos achados em buscas ganham vetor antes dos outros
      index.prioritize([...new Set(found.results.map(r => r.path))]);
      return found;
    }
    case 'rebuild': {
      const entry = indexes.get(key(p.root || ''));
      if (!entry) return { state: 'fechado' };
      entry.rebuildRequested = true;
      entry.error = null;
      if (running?.entry === entry) running.controller.abort();
      else schedule(entry, 'reconstrução');
      return { scheduled: true };
    }
    case 'cancel': {
      if (running && (!p.root || running.entry === indexes.get(key(p.root)))) running.controller.abort();
      return { cancelled: true };
    }
    case 'shutdown':
      setImmediate(() => shutdown('pedido de um cliente'));
      return { closing: true };
    default:
      throw new Error(`método desconhecido: ${msg.method}`);
  }
}

function send(socket, payload) {
  if (!socket.destroyed) socket.write(JSON.stringify(payload) + '\n');
}

function onConnection(socket) {
  let buffer = '';
  let authed = false;
  socket.setEncoding('utf8');
  const kick = setTimeout(() => { if (!authed) socket.destroy(); }, 5000);
  socket.on('data', (chunk) => {
    buffer += chunk;
    if (buffer.length > 4 * 1024 * 1024) return socket.destroy();
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { return socket.destroy(); }
      if (!authed) {
        const given = Buffer.from(String(msg?.params?.token || ''));
        const ok = msg?.method === 'hello' && given.length === token.length && crypto.timingSafeEqual(given, Buffer.from(token));
        if (!ok) return socket.destroy();
        authed = true;
        clearTimeout(kick);
        clients.add(socket);
        clearTimeout(exitTimer);
        send(socket, { id: msg.id, result: { pid: process.pid, protocol: PROTOCOL, version, semantic: embedder.available() } });
        continue;
      }
      Promise.resolve().then(() => handle(msg)).then(
        result => send(socket, { id: msg.id, result }),
        error => send(socket, { id: msg.id, error: error?.message || String(error) })
      );
    }
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    clearTimeout(kick);
    if (clients.delete(socket) && !clients.size) armExit(IDLE_EXIT_MS);
  });
}

function armExit(ms) {
  clearTimeout(exitTimer);
  exitTimer = setTimeout(() => { if (!clients.size) shutdown('nenhuma janela conectada'); }, ms);
}

function shutdown(reason) {
  if (closing) return;
  closing = true;
  log(`encerrando: ${reason}`);
  running?.controller.abort();
  for (const socket of clients) socket.destroy();
  // espera a tarefa em andamento parar no próximo passo; cada arquivo já foi salvo numa transação
  const finish = () => {
    for (const entry of indexes.values()) entry.index?.close();
    embedder.unload().catch(() => {});
    try {
      const info = JSON.parse(fs.readFileSync(infoFile(dataDir), 'utf8'));
      if (info.pid === process.pid) fs.rmSync(infoFile(dataDir), { force: true });
    } catch { /* outro worker já assumiu */ }
    server?.close();
    process.exit(0);
  };
  const started = Date.now();
  const wait = () => (!running || Date.now() - started > 3000 ? finish() : setTimeout(wait, 50));
  wait();
}

function writeInfo() {
  const file = infoFile(dataDir);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, endpoint: address, token, protocol: PROTOCOL, version, startedAt: Date.now() }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function listen(retry = true) {
  server = net.createServer(onConnection);
  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE' && retry && process.platform !== 'win32') {
      // socket velho de um worker que morreu: só apaga se ninguém atende
      const probe = net.connect(address);
      probe.on('connect', () => { probe.destroy(); log('outro worker já atende; saindo'); process.exit(0); });
      probe.on('error', () => { fs.rmSync(address, { force: true }); listen(false); });
      return;
    }
    log(`não consegui abrir o canal local: ${error.code || error.message}`);
    process.exit(error.code === 'EADDRINUSE' ? 0 : 1);
  });
  server.listen(address, () => {
    if (process.platform !== 'win32') try { fs.chmodSync(address, 0o600); } catch { /* sistema sem chmod */ }
    writeInfo();
    log(`worker pronto (${process.versions.node}, semântica ${embedder.available() ? 'ligada' : 'desligada'})`);
    armExit(FIRST_CLIENT_MS);
  });
}

// bancos de worktrees que não existem mais (worktree removido, pasta apagada) saem do cache
function sweepOrphans() {
  let sqlite;
  try { sqlite = loadSqlite(); } catch { return; }
  const dir = path.join(dataDir, 'indexes');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.sqlite')); } catch { return; }
  for (const name of files) {
    const file = path.join(dir, name);
    if ([...indexes.values()].some(e => e.index?.store?.file === file)) continue;
    let worktree = null;
    try {
      const db = new sqlite.DatabaseSync(file, { readOnly: true });
      try { worktree = db.prepare("SELECT value FROM meta WHERE key = 'worktree'").get()?.value || null; } finally { db.close(); }
    } catch { continue; }
    if (worktree && !fs.existsSync(worktree)) {
      require('./store').removeDb(file);
      log(`índice removido: o worktree ${worktree} não existe mais`);
    }
  }
}
// perfis cuja pasta de dados da IDE foi apagada (perfil removido, IDE desinstalada por outro meio):
// a pasta do perfil sai inteira se tiver a marca e nenhum worker vivo
function sweepProfiles() {
  const profiles = path.dirname(dataDir);
  if (path.basename(profiles) !== 'profiles') return;
  let names = [];
  try { names = fs.readdirSync(profiles); } catch { return; }
  for (const name of names) {
    const dir = path.join(profiles, name);
    if (samePath(dir, dataDir) || !fs.existsSync(path.join(dir, MARKER))) continue;
    let info = null;
    try { info = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')); } catch { continue; }
    if (!info?.storage || fs.existsSync(info.storage)) continue;
    let pid = 0;
    try { pid = JSON.parse(fs.readFileSync(infoFile(dir), 'utf8')).pid; } catch { /* sem worker registrado */ }
    if (pid && require('./client').alive(pid)) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      log(`perfil removido: a pasta ${info.storage} não existe mais`);
    } catch (error) {
      log(`não consegui remover o perfil ${name}: ${error.message}`);
    }
  }
}
setTimeout(() => { sweepOrphans(); sweepProfiles(); }, Number(process.env.APOTHEOSYS_INDEX_SWEEP_MS) || 30000).unref();

// reconciliação periódica: cobre eventos que o watcher perdeu
setInterval(() => {
  if (!clients.size) return;
  for (const entry of indexes.values()) {
    if (entry.index && Date.now() - entry.index.lastReconcile > RECONCILE_EVERY_MS) schedule(entry, 'reconciliação periódica');
  }
}, 60000).unref();

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (error) => { log(`erro: ${error?.stack || error}`); shutdown('erro inesperado'); });

try {
  loadSqlite();
} catch (error) {
  log(error.message);
}
listen();
