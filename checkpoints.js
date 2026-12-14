'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const proc = require('./lib/proc');

const MAX_CHECKPOINTS = 15;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BEFORE_FILES = 40;
const NON_GIT_MAX_DEPTH = 3;
const NON_GIT_MAX_FILES = 600;
const NON_GIT_BUDGET_BYTES = 16 * 1024 * 1024;
const REVIEW_SNAPSHOT_BYTES = 16 * 1024 * 1024;
const REVIEW_PREVIEW_BYTES = 6 * 1024 * 1024;

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  'coverage',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
]);

function newId() {
  return `cp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function canonicalCwd(cwd) {
  const resolved = path.resolve(String(cwd));
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function wsHash(cwd) {
  const norm = canonicalCwd(cwd).replace(/[\\/]+$/, '').toLowerCase();
  return sha256(Buffer.from(norm, 'utf8')).slice(0, 12);
}

function readFileBuffer(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { existed: false, buf: null, skipped: false };
  }
  if (!st.isFile()) return { existed: false, buf: null, skipped: true };
  if (st.size > MAX_FILE_BYTES) return { existed: true, buf: null, skipped: true, size: st.size, mtimeMs: st.mtimeMs };
  try {
    const buf = fs.readFileSync(file);
    return { existed: true, buf, skipped: false, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { existed: true, buf: null, skipped: true };
  }
}

function statFileMeta(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { existed: false, skipped: false, size: 0, mtimeMs: 0 };
  }
  if (!st.isFile()) return { existed: false, skipped: true, size: 0, mtimeMs: 0 };
  if (st.size > MAX_FILE_BYTES) return { existed: true, skipped: true, size: st.size, mtimeMs: st.mtimeMs };
  return { existed: true, skipped: false, size: st.size, mtimeMs: st.mtimeMs };
}

function readGitBlob(cwd, rel) {
  return new Promise((resolve) => {
    let child;
    let done = false;
    const chunks = [];
    let total = 0;
    let tooBig = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    try {
      child = proc.guardStreams(proc.spawnSafe('git', ['show', `HEAD:${rel}`], { cwd, group: true }));
    } catch {
      return resolve({ ok: false, buf: null, tooBig: false });
    }
    const timer = setTimeout(() => {
      proc.killTree(child);
      finish({ ok: false, buf: null, tooBig: false });
    }, 5000);
    child.stdout.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_FILE_BYTES) {
        tooBig = true;
        proc.killTree(child);
        return;
      }
      chunks.push(chunk);
    });
    child.on('error', () => finish({ ok: false, buf: null, tooBig: false }));
    child.on('close', (code) => {
      if (tooBig) return finish({ ok: false, buf: null, tooBig: true });
      if (code !== 0) return finish({ ok: false, buf: null, tooBig: false });
      finish({ ok: true, buf: Buffer.concat(chunks), tooBig: false });
    });
    child.stdin.end();
  });
}

function isInsideRoot(root, rel) {
  const base = path.resolve(root);
  const full = path.resolve(base, rel);
  const diff = path.relative(base, full);
  return !!diff && !diff.startsWith('..') && !path.isAbsolute(diff);
}

function reviewWorkspacePath(root, rel) {
  if (!isInsideRoot(root, rel)) return null;
  try {
    const realRoot = fs.realpathSync.native(root);
    const file = fs.realpathSync.native(path.resolve(root, rel));
    return isInsideRoot(realRoot, path.relative(realRoot, file)) && fs.statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

function reviewRead(file, limit = REVIEW_PREVIEW_BYTES) {
  if (!file) return { state: 'unavailable' };
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { state: 'unavailable' };
    if (st.size > limit) return { state: 'tooLarge', size: st.size };
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(st.size);
      let total = 0;
      while (total < buf.length) {
        const read = fs.readSync(fd, buf, total, buf.length - total, total);
        if (!read) break;
        total += read;
      }
      return { state: 'available', size: total, buf: buf.subarray(0, total) };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { state: 'unavailable' };
  }
}

function reviewBlob(dir, blob) {
  if (typeof blob !== 'string' || !/^[\w-]+$/.test(blob)) return { state: 'unavailable' };
  return reviewRead(path.join(dir, 'blobs', blob));
}

function parsePorcelainZ(out) {
  const entries = [];
  if (!out) return entries;
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i];
    if (!item || item.length < 4) continue;
    const status = item.slice(0, 2);
    const file = item.slice(3).replace(/\\/g, '/');
    let orig = null;
    if ((status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C') && i + 1 < parts.length) {
      orig = parts[++i].replace(/\\/g, '/');
    }
    entries.push({ status, path: file, orig });
  }
  return entries;
}

function scanPlainFiles(root) {
  const files = [];
  let truncated = false;
  const walk = (dir, depth) => {
    if (truncated) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (truncated) return;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || e.name.startsWith('.')) continue;
        if (depth < NON_GIT_MAX_DEPTH) walk(path.join(dir, e.name), depth + 1);
      } else if (e.isFile()) {
        if (files.length >= NON_GIT_MAX_FILES) {
          truncated = true;
          return;
        }
        const full = path.join(dir, e.name);
        const rel = path.relative(root, full).replace(/\\/g, '/');
        files.push({ rel, full });
      }
    }
  };
  walk(root, 0);
  return { files, truncated };
}

function countChangedLines(beforeBuf, afterBuf) {
  const tally = new Map();
  for (const l of beforeBuf.toString('utf8').split(/\r?\n/)) tally.set(l, (tally.get(l) || 0) + 1);
  let added = 0;
  for (const l of afterBuf.toString('utf8').split(/\r?\n/)) {
    const n = tally.get(l) || 0;
    if (n > 0) tally.set(l, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of tally.values()) removed += n;
  return Math.max(added, removed);
}

const TRIVIAL_MAX_LINES = 10;

function isTrivialChange(changes) {
  if (!Array.isArray(changes) || changes.length !== 1) return false;
  const c = changes[0];
  return !!c && c.action === 'modified' && typeof c.lines === 'number' && c.lines <= TRIVIAL_MAX_LINES;
}

function writeAtomicJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

class CheckpointStore {
  constructor(storageDir) {
    this.dir = path.join(storageDir, 'checkpoints');
    this.pending = new Map();
  }

  wsDir(cwd) {
    return path.join(this.dir, wsHash(cwd));
  }

  cpDir(id, cwd) {
    return cwd ? path.join(this.wsDir(cwd), id) : path.join(this.dir, id);
  }

  findCpDir(id, cwd) {
    const pend = this.pending.get(id);
    if (pend && pend.dir && fs.existsSync(pend.dir)) return pend.dir;
    if (cwd) {
      const scoped = this.cpDir(id, cwd);
      if (fs.existsSync(path.join(scoped, 'meta.json')) || fs.existsSync(scoped)) return scoped;
    }
    const legacy = path.join(this.dir, id);
    if (fs.existsSync(path.join(legacy, 'meta.json'))) return legacy;
    let subs = [];
    try {
      subs = fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {}
    for (const sub of subs) {
      const cand = path.join(this.dir, sub, id);
      if (fs.existsSync(path.join(cand, 'meta.json'))) return cand;
    }
    return this.cpDir(id, cwd);
  }

  writeBlob(cpDirPath, buf) {
    const blobsDir = path.join(cpDirPath, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    const name = `${sha256(buf).slice(0, 16)}_${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(path.join(blobsDir, name), buf);
    return name;
  }

  async isGitRepo(cwd) {
    const r = await proc.run('git', ['rev-parse', '--is-inside-work-tree'], { cwd, timeoutMs: 3000 });
    return r.code === 0 && r.out.trim() === 'true';
  }

  async gitStatus(cwd) {
    const r = await proc.run('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall', '-z'], { cwd, timeoutMs: 5000 });
    if (r.code !== 0) return [];
    return parsePorcelainZ(r.out);
  }

  async capture(cwd, meta) {
    const root = path.resolve(String(cwd));
    const id = newId();
    const created = Date.now();
    const isGit = await this.isGitRepo(root);
    const cpDirPath = this.cpDir(id, root);
    fs.mkdirSync(cpDirPath, { recursive: true });

    const beforeHash = {};
    const dirtyBefore = {};
    const untrackedBefore = [];
    const treeBefore = {};
    const noted = {};
    let truncated = false;
    let hasOverLimit = false;

    if (isGit) {
      const entries = await this.gitStatus(root);
      let capturedCount = 0;
      for (const e of entries) {
        if (e.status === '??') untrackedBefore.push(e.path);
        if (!isInsideRoot(root, e.path)) continue;
        const abs = path.join(root, e.path);
        const info = readFileBuffer(abs);
        if (info.skipped) {
          dirtyBefore[e.path] = { existed: info.existed, skipped: true, size: info.size, mtimeMs: info.mtimeMs };
          continue;
        }
        if (!info.existed) {
          dirtyBefore[e.path] = { existed: false, hash: null, blob: null };
        } else {
          const hash = sha256(info.buf);
          let blob = null;
          if (capturedCount < MAX_BEFORE_FILES) {
            blob = this.writeBlob(cpDirPath, info.buf);
            capturedCount++;
          } else {
            hasOverLimit = true;
          }
          beforeHash[e.path] = hash;
          dirtyBefore[e.path] = { existed: true, hash, blob, overLimit: !blob };
        }
      }
    } else {
      // sem git, lista só metadados baratos; blobs são copiados sob demanda em noteFile
      const scan = scanPlainFiles(root);
      truncated = scan.truncated;
      for (const f of scan.files) {
        const info = statFileMeta(f.full);
        if (info.skipped || !info.existed) {
          treeBefore[f.rel] = { existed: info.existed, skipped: true, size: info.size, mtimeMs: info.mtimeMs };
          continue;
        }
        treeBefore[f.rel] = { existed: true, size: info.size, mtimeMs: info.mtimeMs };
      }
    }

    const record = {
      id,
      cwd: root,
      isGit,
      created,
      truncated,
      meta: meta || {},
      finalized: false,
      beforeHash,
      dirtyBefore,
      untrackedBefore,
      treeBefore,
      noted,
      changes: [],
    };
    this.pending.set(id, { ...record, dir: cpDirPath, usedBytes: 0, hasOverLimit });
    writeAtomicJson(path.join(cpDirPath, 'meta.json'), record);
    // a poda fica só no finalize: o checkpoint novo é sempre o mais recente e não seria podado aqui
    return { id, cwd: root, isGit, created, meta: record.meta };
  }

  noteFile(checkpointId, cwd, absPath) {
    if (!checkpointId || !absPath) return false;
    const pend = this.pending.get(checkpointId);
    if (!pend || pend.finalized) return false;
    // no modo git, HEAD e dirtyBefore do capture já cobrem o "antes";
    // só salva sob demanda se algum arquivo pré-existente estourou MAX_BEFORE_FILES (ex.: >40 não rastreados)
    if (pend.isGit && !pend.hasOverLimit) return false;

    const pendRoot = path.resolve(String(pend.cwd));
    const root = cwd ? path.resolve(String(cwd)) : pendRoot;
    const normRoot = canonicalCwd(root).replace(/[\\/]+$/, '').toLowerCase();
    const normPend = canonicalCwd(pendRoot).replace(/[\\/]+$/, '').toLowerCase();
    if (normRoot !== normPend) return false;

    const full = path.resolve(root, String(absPath));
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (!isInsideRoot(root, rel)) return false;

    // bloqueia escape por symlink apontando para fora do cwd
    const canonRoot = canonicalCwd(root);
    try {
      const realFull = fs.realpathSync.native(full);
      const realRel = path.relative(canonRoot, realFull).replace(/\\/g, '/');
      if (!isInsideRoot(canonRoot, realRel)) return false;
    } catch {
      // arquivo ainda não existe: a checagem léxica em isInsideRoot já bastou
    }

    if (pend.isGit) {
      const prev = pend.dirtyBefore && pend.dirtyBefore[rel];
      if (!prev || !prev.overLimit || prev.blob || prev.skipped || !prev.existed) return false;
      const info = readFileBuffer(full);
      if (info.skipped || !info.existed) return false;
      prev.blob = this.writeBlob(pend.dir, info.buf);
      prev.hash = sha256(info.buf);
      prev.overLimit = false;
      return true;
    }

    if (!pend.noted) pend.noted = {};
    if (Object.prototype.hasOwnProperty.call(pend.noted, rel)) return false;

    const info = readFileBuffer(full);
    if (info.skipped) {
      // ignora diretórios ou entradas que não são arquivo regular
      if (!info.existed) return false;
      pend.noted[rel] = { existed: true, skipped: true };
      return true;
    }
    if (!info.existed) {
      const existedAtCapture =
        pend.treeBefore &&
        Object.prototype.hasOwnProperty.call(pend.treeBefore, rel) &&
        pend.treeBefore[rel] &&
        pend.treeBefore[rel].existed;
      if (existedAtCapture) {
        // existia no capture mas sumiu antes do noteFile: registra sem blob para não apagar no undo
        pend.noted[rel] = { existed: true, hash: null, blob: null };
      } else {
        pend.noted[rel] = { existed: false, hash: null, blob: null };
      }
      return true;
    }

    const hash = sha256(info.buf);
    let blob = null;
    if ((pend.usedBytes || 0) + info.buf.length <= NON_GIT_BUDGET_BYTES) {
      blob = this.writeBlob(pend.dir, info.buf);
      pend.usedBytes = (pend.usedBytes || 0) + info.buf.length;
    }
    pend.noted[rel] = { existed: true, hash, blob, size: info.size, mtimeMs: info.mtimeMs };
    return true;
  }

  // grava no disco o "antes" anotado até agora: se a IDE cair no meio do turno, o finalize feito na
  // retomada (a partir do meta.json) ainda sabe o que restaurar
  persistPending(id) {
    const pend = this.pending.get(id);
    if (!pend || !pend.dir) return;
    const { dir, usedBytes, hasOverLimit, ...record } = pend;
    try {
      writeAtomicJson(path.join(dir, 'meta.json'), record);
    } catch {}
  }

  discardPending(id, cwd) {
    const pend = this.pending.get(id);
    const cpDirPath = (pend && pend.dir) || this.findCpDir(id, cwd);
    this.pending.delete(id);
    const meta = readJsonSafe(path.join(cpDirPath, 'meta.json'));
    if (meta && meta.finalized) return false;
    try {
      fs.rmSync(cpDirPath, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  async finalize(checkpointId, cwd) {
    try {
      const pend = this.pending.get(checkpointId);
      const cpDirPath = (pend && pend.dir) || this.findCpDir(checkpointId, cwd);
      const rec = pend || readJsonSafe(path.join(cpDirPath, 'meta.json'));
      if (!rec) return { ok: false, error: 'checkpoint não encontrado' };
      const root = path.resolve(String(cwd || rec.cwd));
      const changes = [];
      const reviewOnly = [];
      const keepBlobs = new Set();
      const addReviewOnly = (rel, existed, existsNow) => {
        if (!existed && !existsNow) return;
        reviewOnly.push({ path: rel, existed, action: !existsNow ? 'deleted' : existed ? 'modified' : 'created', canUndo: false });
      };
      const metadataChanged = (before, after) => !!before?.existed !== after.existed ||
        (after.existed && typeof before?.size === 'number' && (before.size !== after.size || before.mtimeMs !== after.mtimeMs));

      if (rec.isGit) {
        const afterEntries = await this.gitStatus(root);
        const afterMap = new Map();
        const renamedFrom = new Map();
        for (const e of afterEntries) {
          afterMap.set(e.path, e);
          if (e.orig && (e.status[0] === 'R' || e.status[1] === 'R')) {
            renamedFrom.set(e.orig, e);
          }
        }
        const untrackedBeforeSet = new Set(rec.untrackedBefore || []);
        const allPaths = new Set([...Object.keys(rec.dirtyBefore || {}), ...afterMap.keys(), ...renamedFrom.keys()]);

        for (const rel of allPaths) {
          if (!isInsideRoot(root, rel)) continue;
          const abs = path.join(root, rel);
          const nowInfo = readFileBuffer(abs);
          const before = rec.dirtyBefore && rec.dirtyBefore[rel];
          if (before?.skipped || nowInfo.skipped) {
            const entry = afterMap.get(rel);
            if (before ? metadataChanged(before, nowInfo) : !!entry) {
              const existed = before?.existed ?? (entry?.status !== '??' && !entry?.status.includes('A') && !entry?.orig);
              addReviewOnly(rel, existed, nowInfo.existed);
            }
            continue;
          }
          const nowHash = nowInfo.existed ? sha256(nowInfo.buf) : null;

          if (before) {
            const changed = before.existed !== nowInfo.existed || before.hash !== nowHash;
            if (!changed) continue;
            if (before.existed && !before.blob) {
              addReviewOnly(rel, true, nowInfo.existed);
              continue;
            }
            if (before.blob) keepBlobs.add(before.blob);
            changes.push({
              path: rel,
              existed: !!before.existed,
              blob: before.blob || null,
              action: !nowInfo.existed ? 'deleted' : before.existed ? 'modified' : 'created',
            });
            continue;
          }

          if (untrackedBeforeSet.has(rel)) continue;
          const entry = afterMap.get(rel);
          const fromRename = renamedFrom.get(rel);
          if (!entry && !fromRename) continue;
          if (entry && entry.status === '??') {
            if (nowInfo.existed) changes.push({ path: rel, existed: false, blob: null, action: 'created' });
            continue;
          }

          const headRes = await readGitBlob(root, rel);
          if (headRes.tooBig) {
            addReviewOnly(rel, true, nowInfo.existed);
            continue;
          }
          if (!headRes.ok) {
            if (nowInfo.existed) changes.push({ path: rel, existed: false, blob: null, action: 'created' });
            continue;
          }
          if (nowInfo.existed && sha256(headRes.buf) === nowHash) continue;
          const blob = this.writeBlob(cpDirPath, headRes.buf);
          keepBlobs.add(blob);
          changes.push({
            path: rel,
            existed: true,
            blob,
            action: !nowInfo.existed ? 'deleted' : 'modified',
          });
        }
      } else {
        const afterScan = scanPlainFiles(root);
        const afterSet = new Set(afterScan.files.map((f) => f.rel));
        const notedMap = rec.noted || {};
        const treeBefore = rec.treeBefore || {};
        const legacyBefore = rec.dirtyBefore || {};
        const allPaths = new Set([
          ...Object.keys(treeBefore),
          ...Object.keys(notedMap),
          ...Object.keys(legacyBefore),
          ...afterSet,
        ]);

        for (const rel of allPaths) {
          if (!isInsideRoot(root, rel)) continue;
          const abs = path.join(root, rel);
          const beforeMeta = Object.prototype.hasOwnProperty.call(treeBefore, rel) ? treeBefore[rel] : null;
          const nowMeta = statFileMeta(abs);
          const before = (Object.prototype.hasOwnProperty.call(notedMap, rel) && notedMap[rel]) ||
            (Object.prototype.hasOwnProperty.call(legacyBefore, rel) && legacyBefore[rel]) || beforeMeta;
          if (before?.skipped || (nowMeta.skipped && nowMeta.existed)) {
            if (!before && rec.truncated && nowMeta.mtimeMs < rec.created - 1000) continue;
            if (metadataChanged(before?.skipped && beforeMeta ? beforeMeta : before, nowMeta)) {
              addReviewOnly(rel, !!before?.existed, nowMeta.existed);
            }
            continue;
          }

          // 1) arquivo registrado sob demanda via noteFile
          if (Object.prototype.hasOwnProperty.call(notedMap, rel)) {
            const before = notedMap[rel];
            if (before.skipped) continue;
            const nowInfo = readFileBuffer(abs);
            if (nowInfo.skipped && !nowInfo.existed) continue;
            const nowHash = nowInfo.existed && !nowInfo.skipped ? sha256(nowInfo.buf) : null;
            if (!nowInfo.skipped && before.existed === nowInfo.existed && before.hash === nowHash) continue;
            if (before.blob) keepBlobs.add(before.blob);
            changes.push({
              path: rel,
              existed: !!before.existed,
              blob: before.blob || null,
              action: !nowInfo.existed ? 'deleted' : before.existed ? 'modified' : 'created',
            });
            continue;
          }

          // 2) compatibilidade com checkpoint pendente no formato antigo (dirtyBefore)
          if (Object.prototype.hasOwnProperty.call(legacyBefore, rel)) {
            const before = legacyBefore[rel];
            if (before.skipped) continue;
            const nowInfo = readFileBuffer(abs);
            if (nowInfo.skipped) continue;
            const nowHash = nowInfo.existed ? sha256(nowInfo.buf) : null;
            if (before.existed === nowInfo.existed && before.hash === nowHash) continue;
            if (before.blob) keepBlobs.add(before.blob);
            changes.push({
              path: rel,
              existed: !!before.existed,
              blob: before.blob || null,
              action: !nowInfo.existed ? 'deleted' : before.existed ? 'modified' : 'created',
            });
            continue;
          }

          // 3) detecção barata por mtime e tamanho para arquivos sem noteFile
          if (!beforeMeta) {
            if (!nowMeta.existed || nowMeta.skipped) continue;
            if (rec.truncated && nowMeta.mtimeMs < rec.created - 1000) continue;
            changes.push({ path: rel, existed: false, blob: null, action: 'created' });
            continue;
          }
          if (beforeMeta.skipped) continue;
          if (!nowMeta.existed) {
            if (nowMeta.skipped) continue;
            changes.push({ path: rel, existed: true, blob: null, action: 'deleted' });
            continue;
          }
          if (nowMeta.size === beforeMeta.size && nowMeta.mtimeMs === beforeMeta.mtimeMs) continue;
          // alterado sem "antes" registrado: aparece nas mudanças, mas sem blob para restaurar
          changes.push({ path: rel, existed: true, blob: null, action: 'modified' });
        }
      }

      // turno sem alteração não vira checkpoint: não há o que desfazer, e guardá-lo empurrava
      // checkpoints úteis para fora do limite de MAX_CHECKPOINTS
      if (!changes.length && !reviewOnly.length) {
        try {
          fs.rmSync(cpDirPath, { recursive: true, force: true });
        } catch {}
        return { ok: true, id: rec.id, changedCount: 0, changes: [] };
      }

      const blobsDir = path.join(cpDirPath, 'blobs');
      let reviewBytes = REVIEW_SNAPSHOT_BYTES;
      for (const c of [...changes, ...reviewOnly]) {
        if (c.action === 'deleted') continue;
        try {
          const after = reviewRead(reviewWorkspacePath(root, c.path), MAX_FILE_BYTES);
          c.afterSize = after.size ?? null;
          if (after.state !== 'available') continue;
          if (c.action === 'modified' && c.blob) {
            const before = reviewBlob(cpDirPath, c.blob);
            if (before.buf && !before.buf.includes(0) && !after.buf.includes(0)) c.lines = countChangedLines(before.buf, after.buf);
          }
          if (after.size <= reviewBytes) {
            c.afterBlob = this.writeBlob(cpDirPath, after.buf);
            keepBlobs.add(c.afterBlob);
            reviewBytes -= after.size;
          }
        } catch {}
      }
      try {
        for (const f of fs.readdirSync(blobsDir)) {
          if (!keepBlobs.has(f)) {
            try {
              fs.unlinkSync(path.join(blobsDir, f));
            } catch {}
          }
        }
      } catch {}

      const finalRecord = {
        id: rec.id,
        cwd: root,
        isGit: rec.isGit,
        created: rec.created,
        finalized: true,
        finalizedAt: Date.now(),
        meta: rec.meta || {},
        changes,
        reviewOnly,
      };
      writeAtomicJson(path.join(cpDirPath, 'meta.json'), finalRecord);
      this.prune(root);
      return {
        ok: true,
        id: rec.id,
        changedCount: changes.length,
        changes: changes.map((c) => ({ path: c.path, action: c.action, lines: typeof c.lines === 'number' ? c.lines : null })),
        reviewOnly: reviewOnly.map(({ path, action, canUndo }) => ({ path, action, canUndo })),
      };
    } finally {
      this.pending.delete(checkpointId);
    }
  }

  // Conteúdo de um arquivo antes do turno (para o diff). null: o arquivo não existia.
  original(checkpointId, cwd, rel) {
    const cpDirPath = this.findCpDir(checkpointId, cwd);
    const rec = readJsonSafe(path.join(cpDirPath, 'meta.json'));
    const item = rec && (rec.changes || []).find((c) => c && c.path === rel);
    if (!item) return { ok: false, error: 'arquivo não está neste checkpoint' };
    if (!item.existed) return { ok: true, existed: false, buf: Buffer.alloc(0) };
    const blobFile = item.blob ? path.join(cpDirPath, 'blobs', item.blob) : null;
    if (!blobFile || !fs.existsSync(blobFile)) return { ok: false, error: 'conteúdo original indisponível' };
    return { ok: true, existed: true, buf: fs.readFileSync(blobFile) };
  }

  review(checkpointId, cwd, rel) {
    if (typeof checkpointId !== 'string' || !/^cp_[a-z0-9]+_[a-f0-9]+$/.test(checkpointId)) return { ok: false, error: 'Identificador de turno inválido.' };
    const dir = this.findCpDir(checkpointId, cwd);
    const rec = readJsonSafe(path.join(dir, 'meta.json'));
    if (!rec?.finalized || rec.id !== checkpointId || !rec.cwd) return { ok: false, error: 'O histórico de arquivos deste turno não está disponível.' };
    const files = [...(rec.changes || []), ...(rec.reviewOnly || [])].filter(item => item?.path && isInsideRoot(rec.cwd, item.path));
    if (rel === undefined) return {
      ok: true,
      files: files.map(item => {
        const { path: file, action, lines, afterSize, afterBlob, blob } = item;
        let size = null;
        if (action !== 'deleted' && Number.isFinite(afterSize)) size = afterSize;
        else {
          const saved = action === 'deleted' ? blob : afterBlob;
          const source = typeof saved === 'string' && /^[\w-]+$/.test(saved) ? path.join(dir, 'blobs', saved)
            : action !== 'deleted' ? reviewWorkspacePath(rec.cwd, file) : null;
          try { if (source) size = fs.statSync(source).size; }
          catch {}
        }
        return { path: file, action, lines, size };
      }),
      finalizedAt: rec.finalizedAt || rec.created,
    };
    const item = files.find(file => file.path === rel);
    if (!item) return { ok: false, error: 'O arquivo não faz parte deste turno.' };
    const current = reviewWorkspacePath(rec.cwd, rel);
    const before = item.existed ? reviewBlob(dir, item.blob) : { state: 'absent' };
    const after = item.action === 'deleted' ? { state: 'absent' }
      : item.afterBlob ? reviewBlob(dir, item.afterBlob)
      : { ...reviewRead(current), current: true };
    return { ok: true, before, after, current };
  }

  async undo(checkpointId, cwd, onlyPaths) {
    const only = Array.isArray(onlyPaths) && onlyPaths.length ? new Set(onlyPaths) : null;
    const cpDirPath = this.findCpDir(checkpointId, cwd);
    const rec = readJsonSafe(path.join(cpDirPath, 'meta.json'));
    if (!rec) return { ok: false, restored: [], removed: [], errors: ['checkpoint não encontrado'] };
    const root = path.resolve(String(cwd || rec.cwd));
    const blobsDir = path.join(cpDirPath, 'blobs');
    const restored = [];
    const removed = [];
    const errors = [];

    for (const item of rec.changes || []) {
      if (only && !(item && only.has(item.path))) continue;
      if (item && (rec.undoneFiles || []).includes(item.path)) continue;
      if (!item || !item.path || !isInsideRoot(root, item.path)) {
        errors.push(`caminho inválido: ${item && item.path}`);
        continue;
      }
      const abs = path.join(root, item.path);
      try {
        if (!item.existed) {
          if (fs.existsSync(abs)) {
            fs.unlinkSync(abs);
            removed.push(item.path);
          }
          let parent = path.dirname(abs);
          while (parent !== root && parent.startsWith(root)) {
            try {
              if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
              else break;
            } catch {
              break;
            }
            parent = path.dirname(parent);
          }
        } else {
          const blobFile = item.blob ? path.join(blobsDir, item.blob) : null;
          if (!blobFile || !fs.existsSync(blobFile)) {
            errors.push(`${item.path}: conteúdo original indisponível`);
            continue;
          }
          const buf = fs.readFileSync(blobFile);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, buf);
          restored.push(item.path);
        }
      } catch (e) {
        errors.push(`${item.path}: ${e.message}`);
      }
    }

    if (!errors.length) {
      rec.undoneFiles = [...new Set([...(rec.undoneFiles || []), ...restored, ...removed, ...(only ? [...only] : [])])];
      if (!only || (rec.changes || []).every((c) => rec.undoneFiles.includes(c.path))) rec.undoneAt = Date.now();
      try {
        writeAtomicJson(path.join(cpDirPath, 'meta.json'), rec);
      } catch {}
    }

    return { ok: errors.length === 0, restored, removed, errors };
  }

  list(cwd) {
    const want = cwd ? canonicalCwd(cwd).toLowerCase() : null;
    const seen = new Set();
    const items = [];
    const collectDir = (baseDir) => {
      let dirs = [];
      try {
        dirs = fs.readdirSync(baseDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        return;
      }
      for (const id of dirs) {
        const rec = readJsonSafe(path.join(baseDir, id, 'meta.json'));
        if (!rec || !rec.id || seen.has(rec.id)) continue;
        if (want && canonicalCwd(rec.cwd || '').toLowerCase() !== want) continue;
        seen.add(rec.id);
        items.push({
          id: rec.id,
          cwd: rec.cwd,
          created: rec.created,
          finalized: !!rec.finalized,
          undoneAt: rec.undoneAt || null,
          meta: rec.meta || {},
          changedCount: Array.isArray(rec.changes) ? rec.changes.length : 0,
          reviewCount: Array.isArray(rec.reviewOnly) ? rec.reviewOnly.length : 0,
        });
      }
    };

    if (cwd) {
      collectDir(this.wsDir(cwd));
      collectDir(this.dir);
    } else {
      let top = [];
      try {
        top = fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
      } catch {
        return [];
      }
      for (const name of top) {
        const full = path.join(this.dir, name);
        if (fs.existsSync(path.join(full, 'meta.json'))) {
          const rec = readJsonSafe(path.join(full, 'meta.json'));
          if (rec && rec.id && !seen.has(rec.id)) {
            seen.add(rec.id);
            items.push({
              id: rec.id,
              cwd: rec.cwd,
              created: rec.created,
              finalized: !!rec.finalized,
              undoneAt: rec.undoneAt || null,
              meta: rec.meta || {},
              changedCount: Array.isArray(rec.changes) ? rec.changes.length : 0,
              reviewCount: Array.isArray(rec.reviewOnly) ? rec.reviewOnly.length : 0,
            });
          }
        } else {
          collectDir(full);
        }
      }
    }
    return items.sort((a, b) => (b.created || 0) - (a.created || 0));
  }

  // o id já carrega a hora de criação (cp_<base36>_<hex>): ordena sem abrir cada meta.json
  createdOf(baseDir, id) {
    const m = /^cp_([0-9a-z]+)_[0-9a-f]+$/.exec(id);
    if (m) {
      const ts = parseInt(m[1], 36);
      if (Number.isFinite(ts) && ts > 0) return ts;
    }
    const rec = readJsonSafe(path.join(baseDir, id, 'meta.json'));
    if (rec && rec.created) return rec.created;
    try {
      return fs.statSync(path.join(baseDir, id)).mtimeMs;
    } catch {
      return 0;
    }
  }

  pruneIds(baseDir, ids) {
    if (ids.length <= MAX_CHECKPOINTS) return;
    const scored = ids.map((id) => ({ id, ts: this.createdOf(baseDir, id) })).sort((a, b) => b.ts - a.ts);
    for (const old of scored.slice(MAX_CHECKPOINTS)) {
      // checkpoint de turno ainda em andamento nunca é podado
      if (this.pending.has(old.id)) continue;
      try {
        fs.rmSync(path.join(baseDir, old.id), { recursive: true, force: true });
      } catch {}
    }
  }

  pruneDir(baseDir) {
    let dirs = [];
    try {
      dirs = fs.readdirSync(baseDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return;
    }
    this.pruneIds(baseDir, dirs);
  }

  prune(cwd) {
    if (cwd) {
      this.pruneDir(this.wsDir(cwd));
      return;
    }
    let subs = [];
    try {
      subs = fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return;
    }
    const legacy = [];
    for (const name of subs) {
      const full = path.join(this.dir, name);
      if (fs.existsSync(path.join(full, 'meta.json'))) legacy.push(name);
      else this.pruneDir(full);
    }
    this.pruneIds(this.dir, legacy);
  }
}

module.exports = { CheckpointStore, countChangedLines, isTrivialChange };
