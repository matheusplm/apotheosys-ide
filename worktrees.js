'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const proc = require('./lib/proc');

const NAME_RE = /^[a-z0-9-]+$/;
const BRANCH_PREFIX = 'apo-wt-';
const WORKTREE_ROOT = path.join(os.tmpdir(), 'apotheosys-wt');

function sanitizeName(raw) {
  const clean = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return NAME_RE.test(clean) ? clean : '';
}

function parseWorktreePorcelain(out) {
  const items = [];
  let cur = null;
  for (const rawLine of String(out || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (cur && cur.dir) items.push(cur);
      cur = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (cur && cur.dir) items.push(cur);
      cur = { dir: line.slice(9).trim(), branch: '', head: '' };
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
    } else if (cur && line.startsWith('HEAD ')) {
      cur.head = line.slice(5).trim();
    }
  }
  if (cur && cur.dir) items.push(cur);
  return items;
}

class WorktreeManager {
  constructor(cwd, opts) {
    this.cwd = path.resolve(String(cwd));
    this.baseDir = (opts && opts.baseDir) || WORKTREE_ROOT;
    this.managed = new Map();
  }

  async ensureGit() {
    const r = await proc.run('git', ['rev-parse', '--is-inside-work-tree'], { cwd: this.cwd, timeoutMs: 3000 });
    return r.code === 0 && r.out.trim() === 'true';
  }

  async headCommit() {
    const r = await proc.run('git', ['rev-parse', '--verify', 'HEAD'], { cwd: this.cwd, timeoutMs: 3000 });
    return r.code === 0 ? r.out.trim() : '';
  }

  async mergeBase(branch) {
    const mb = await proc.run('git', ['merge-base', 'HEAD', branch], { cwd: this.cwd, timeoutMs: 3000 });
    return mb.code === 0 && mb.out.trim() ? mb.out.trim() : 'HEAD';
  }

  async create(name) {
    if (!(await this.ensureGit())) return { ok: false, error: 'a pasta não é um repositório git' };
    const safeName = sanitizeName(name);
    if (!safeName) return { ok: false, error: 'nome de agente inválido' };
    const baseCommit = await this.headCommit();
    if (!baseCommit) return { ok: false, error: 'o repositório ainda não tem commits' };

    const shortId = crypto.randomBytes(3).toString('hex');
    const branch = `${BRANCH_PREFIX}${safeName}-${shortId}`;
    const id = branch;
    const dir = path.join(this.baseDir, branch);

    try {
      fs.mkdirSync(this.baseDir, { recursive: true });
    } catch (e) {
      return { ok: false, error: e.message };
    }

    const res = await proc.run('git', ['worktree', 'add', '-b', branch, dir, baseCommit], { cwd: this.cwd, timeoutMs: 15000 });
    if (res.code !== 0) return { ok: false, error: (res.err || res.out || 'falha ao criar worktree').trim() };

    const info = { id, name: safeName, branch, dir, baseCommit, created: Date.now() };
    this.managed.set(id, info);
    return { ok: true, id, name: safeName, branch, dir };
  }

  async resolveEntry(id) {
    if (this.managed.has(id)) return this.managed.get(id);
    const r = await proc.run('git', ['worktree', 'list', '--porcelain'], { cwd: this.cwd, timeoutMs: 5000 });
    if (r.code !== 0) return null;
    const found = parseWorktreePorcelain(r.out).find((w) => w.branch === id && w.branch.startsWith(BRANCH_PREFIX));
    if (!found) return null;
    const baseCommit = await this.mergeBase(found.branch);
    const rest = found.branch.slice(BRANCH_PREFIX.length);
    const name = rest.replace(/-[a-f0-9]{6}$/, '');
    return { id: found.branch, name, branch: found.branch, dir: found.dir, baseCommit };
  }

  async list() {
    if (!(await this.ensureGit())) return [];
    const r = await proc.run('git', ['worktree', 'list', '--porcelain'], { cwd: this.cwd, timeoutMs: 5000 });
    if (r.code !== 0) return [];
    const active = parseWorktreePorcelain(r.out).filter((w) => w.branch && w.branch.startsWith(BRANCH_PREFIX));
    const out = [];
    for (const w of active) {
      const entry = this.managed.get(w.branch);
      const rest = w.branch.slice(BRANCH_PREFIX.length);
      const name = (entry && entry.name) || rest.replace(/-[a-f0-9]{6}$/, '');
      const base = (entry && entry.baseCommit) || (await this.mergeBase(w.branch));
      let stat = '';
      let filesChanged = 0;
      if (fs.existsSync(w.dir)) {
        const diffRes = await proc.run('git', ['diff', '--stat', base], { cwd: w.dir, timeoutMs: 5000 });
        stat = diffRes.code === 0 ? diffRes.out.trim() : '';
        const nameRes = await proc.run('git', ['diff', '--name-only', base], { cwd: w.dir, timeoutMs: 5000 });
        const statusRes = await proc.run('git', ['status', '--porcelain'], { cwd: w.dir, timeoutMs: 5000 });
        const files = new Set();
        if (nameRes.code === 0) nameRes.out.split(/\r?\n/).filter(Boolean).forEach((f) => files.add(f));
        if (statusRes.code === 0) {
          statusRes.out
            .split(/\r?\n/)
            .filter((l) => l.length >= 4)
            .forEach((l) => files.add(l.slice(3).trim()));
        }
        filesChanged = files.size;
      }
      out.push({ id: w.branch, name, branch: w.branch, dir: w.dir, filesChanged, stat });
    }
    return out;
  }

  async diff(id) {
    if (!(await this.ensureGit())) return { ok: false, error: 'a pasta não é um repositório git' };
    const wt = await this.resolveEntry(id);
    if (!wt || !fs.existsSync(wt.dir)) return { ok: false, error: 'worktree não encontrado' };
    const base = wt.baseCommit || 'HEAD';
    const statRes = await proc.run('git', ['diff', '--stat', base], { cwd: wt.dir, timeoutMs: 10000 });
    const patchRes = await proc.run('git', ['diff', base], { cwd: wt.dir, timeoutMs: 15000 });
    const untRes = await proc.run('git', ['ls-files', '--others', '--exclude-standard'], { cwd: wt.dir, timeoutMs: 5000 });
    const untracked = untRes.code === 0 ? untRes.out.split(/\r?\n/).filter(Boolean) : [];
    const statParts = [];
    if (statRes.code === 0 && statRes.out.trim()) statParts.push(statRes.out.trim());
    if (untracked.length) statParts.push(`Novos arquivos (${untracked.length}): ${untracked.join(', ')}`);
    return {
      ok: true,
      id: wt.id,
      stat: statParts.join('\n'),
      patch: patchRes.code === 0 ? patchRes.out : '',
      untracked,
    };
  }

  async buildPatch(wt) {
    const base = wt.baseCommit || 'HEAD';
    const tmpIndex = path.join(os.tmpdir(), `apo-wt-idx-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    const env = { GIT_INDEX_FILE: tmpIndex };
    try {
      const readRes = await proc.run('git', ['read-tree', 'HEAD'], { cwd: wt.dir, env, timeoutMs: 10000 });
      if (readRes.code !== 0) return { ok: false, error: (readRes.err || 'falha ao ler índice do worktree').trim() };
      const addRes = await proc.run('git', ['add', '-A'], { cwd: wt.dir, env, timeoutMs: 10000 });
      if (addRes.code !== 0) return { ok: false, error: (addRes.err || 'falha ao preparar alterações do worktree').trim() };
      const patchRes = await proc.run('git', ['diff', '--cached', '--binary', base], { cwd: wt.dir, env, timeoutMs: 15000 });
      if (patchRes.code !== 0) return { ok: false, error: (patchRes.err || 'falha ao gerar patch do worktree').trim() };
      return { ok: true, patch: patchRes.out };
    } finally {
      try {
        fs.rmSync(tmpIndex, { force: true });
      } catch {}
    }
  }

  async apply(id) {
    if (!(await this.ensureGit())) return { ok: false, error: 'a pasta não é um repositório git' };
    const wt = await this.resolveEntry(id);
    if (!wt || !fs.existsSync(wt.dir)) return { ok: false, error: 'worktree não encontrado' };

    const built = await this.buildPatch(wt);
    if (!built.ok) return { ok: false, error: built.error };
    if (!built.patch) {
      await this.discard(wt.id);
      return { ok: true, applied: false, id: wt.id, branch: wt.branch };
    }

    const checkRes = await proc.run('git', ['apply', '--check', '--whitespace=nowarn'], {
      cwd: this.cwd,
      input: built.patch,
      timeoutMs: 15000,
    });
    if (checkRes.code !== 0) {
      return {
        ok: false,
        conflict: true,
        error: (checkRes.err || 'conflito ao aplicar alterações do worktree na branch atual').trim(),
      };
    }

    const stRes = await proc.run('git', ['status', '--porcelain'], { cwd: wt.dir, timeoutMs: 5000 });
    if (stRes.code === 0 && stRes.out.trim()) {
      const addRes = await proc.run('git', ['add', '-A'], { cwd: wt.dir, timeoutMs: 10000 });
      if (addRes.code !== 0) return { ok: false, error: (addRes.err || 'falha ao preparar alterações do worktree').trim() };
      const commitRes = await proc.run(
        'git',
        ['-c', 'user.name=Apotheosys', '-c', 'user.email=apotheosys@local', 'commit', '--no-verify', '-m', `apotheosys worktree ${wt.name}`],
        { cwd: wt.dir, timeoutMs: 10000 }
      );
      if (commitRes.code !== 0) return { ok: false, error: (commitRes.err || 'falha ao consolidar worktree').trim() };
    }

    const applyRes = await proc.run('git', ['apply', '--whitespace=nowarn'], {
      cwd: this.cwd,
      input: built.patch,
      timeoutMs: 15000,
    });
    if (applyRes.code !== 0) {
      return { ok: false, conflict: true, error: (applyRes.err || 'falha ao aplicar alterações do worktree').trim(), branch: wt.branch };
    }

    let warning;
    try {
      const removed = await this.discard(wt.id);
      if (!removed.ok) warning = removed.error;
    } catch (error) {
      warning = error.message;
    }
    return { ok: true, applied: true, id: wt.id, branch: wt.branch, ...(warning ? { warning } : {}) };
  }

  async discard(id) {
    if (!(await this.ensureGit())) return { ok: false, error: 'a pasta não é um repositório git' };
    const wt = await this.resolveEntry(id);
    const branch = (wt && wt.branch) || (String(id || '').startsWith(BRANCH_PREFIX) ? String(id) : '');
    const dir = (wt && wt.dir) || (branch ? path.join(this.baseDir, branch) : '');

    if (dir) {
      await proc.run('git', ['worktree', 'remove', '--force', dir], { cwd: this.cwd, timeoutMs: 10000 });
      try {
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
      await proc.run('git', ['worktree', 'prune'], { cwd: this.cwd, timeoutMs: 5000 });
    }
    if (branch) {
      await proc.run('git', ['branch', '-D', branch], { cwd: this.cwd, timeoutMs: 5000 });
    }
    this.managed.delete(id);
    return { ok: true, id: branch || id };
  }

  // Varredura de ativação: um crash do VS Code deixa worktrees e branches apo-wt-* para trás
  // (a limpeza normal só roda no dispose). Remove só o que é comprovadamente nosso, antigo e
  // sem trabalho a perder; o resto fica e vai para o relatório (kept).
  // - worktree registrado neste repo, dentro de baseDir: só sai se estiver limpo e a branch não
  //   tiver commits fora do HEAD atual (git worktree remove sem --force e git branch -d);
  // - branch apo-wt-* sem worktree: git branch -d, que o próprio git recusa se houver commits não mesclados;
  // - pasta em baseDir cujo registro sumiu de um repo que existe: apagada se parada há mais de orphanAgeMs.
  async sweepOrphans(opts) {
    const o = opts || {};
    const minAgeMs = Number.isFinite(o.minAgeMs) ? o.minAgeMs : 12 * 3600 * 1000;
    const orphanAgeMs = Number.isFinite(o.orphanAgeMs) ? o.orphanAgeMs : 24 * 3600 * 1000;
    const report = { pruned: false, removed: [], branchesDeleted: [], orphanDirsRemoved: [], kept: [] };
    if (!(await this.ensureGit())) return report;
    const now = Date.now();
    // realpath: no Windows o tmpdir pode vir em nome curto (MATHE~1) e o git devolve o longo
    const real = (p) => {
      try {
        return fs.realpathSync.native(p);
      } catch {
        return path.resolve(p);
      }
    };
    const base = real(this.baseDir);
    const insideBase = (d) => {
      const rel = path.relative(base, real(d));
      return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const listAll = async () => {
      const lr = await proc.run('git', ['worktree', 'list', '--porcelain'], { cwd: this.cwd, timeoutMs: 5000 });
      return lr.code === 0 ? parseWorktreePorcelain(lr.out) : [];
    };
    let registered = await listAll();
    // prune só quando um worktree nosso perdeu a pasta (o tmp foi limpo): ele também esqueceria
    // worktrees do usuário em discos desconectados, então não roda à toa
    if (registered.some((w) => w.branch && w.branch.startsWith(BRANCH_PREFIX) && insideBase(w.dir) && !fs.existsSync(w.dir))) {
      await proc.run('git', ['worktree', 'prune'], { cwd: this.cwd, timeoutMs: 5000 });
      report.pruned = true;
      registered = await listAll();
    }
    const liveBranches = new Set();
    const registeredDirs = new Set(registered.map((w) => real(w.dir).toLowerCase()));

    for (const w of registered) {
      if (!w.branch || !w.branch.startsWith(BRANCH_PREFIX)) continue;
      liveBranches.add(w.branch);
      if (this.managed.has(w.branch)) continue;
      const keep = (reason) => report.kept.push({ id: w.branch, dir: w.dir, reason });
      if (!insideBase(w.dir)) {
        keep('fora da pasta de worktrees do Apotheosys');
        continue;
      }
      let born = 0;
      try {
        born = fs.statSync(path.join(w.dir, '.git')).mtimeMs;
      } catch {
        keep('sem o arquivo .git do worktree');
        continue;
      }
      if (now - born < minAgeMs) {
        keep('criado há pouco (pode estar em uso por outra janela)');
        continue;
      }
      const st = await proc.run('git', ['status', '--porcelain'], { cwd: w.dir, timeoutMs: 5000 });
      if (st.code !== 0) {
        keep('não consegui ler o status');
        continue;
      }
      if (st.out.trim()) {
        keep('tem alterações não salvas em commit');
        continue;
      }
      const ahead = await proc.run('git', ['rev-list', '--count', `HEAD..${w.branch}`], { cwd: this.cwd, timeoutMs: 5000 });
      if (ahead.code !== 0 || ahead.out.trim() !== '0') {
        keep('a branch tem commits não mesclados');
        continue;
      }
      const rm = await proc.run('git', ['worktree', 'remove', w.dir], { cwd: this.cwd, timeoutMs: 10000 });
      if (rm.code !== 0) {
        keep(`git worktree remove recusou: ${(rm.err || rm.out || '').trim().slice(0, 200)}`);
        continue;
      }
      report.removed.push(w.branch);
      liveBranches.delete(w.branch);
      const br = await proc.run('git', ['branch', '-d', w.branch], { cwd: this.cwd, timeoutMs: 5000 });
      if (br.code === 0) report.branchesDeleted.push(w.branch);
      else report.kept.push({ id: w.branch, reason: 'branch mantida: git branch -d recusou' });
    }

    const refs = await proc.run('git', ['for-each-ref', '--format=%(refname:short)', `refs/heads/${BRANCH_PREFIX}*`], { cwd: this.cwd, timeoutMs: 5000 });
    if (refs.code === 0) {
      for (const b of refs.out.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
        if (!b.startsWith(BRANCH_PREFIX) || liveBranches.has(b) || this.managed.has(b) || report.branchesDeleted.includes(b)) continue;
        // -d (nunca -D): o git só apaga se não houver commits fora do HEAD ou do upstream
        const br = await proc.run('git', ['branch', '-d', b], { cwd: this.cwd, timeoutMs: 5000 });
        if (br.code === 0) report.branchesDeleted.push(b);
        else report.kept.push({ id: b, reason: 'branch sem worktree com commits não mesclados' });
      }
    }

    let names = [];
    try {
      names = fs.readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory() && /^apo-wt-[a-z0-9-]+$/.test(d.name)).map((d) => d.name);
    } catch {}
    for (const n of names) {
      const dir = path.join(base, n);
      if (registeredDirs.has(real(dir).toLowerCase())) continue;
      let gitdir = '';
      try {
        const m = fs.readFileSync(path.join(dir, '.git'), 'utf8').match(/^gitdir:\s*(.+)\s*$/m);
        gitdir = m ? path.resolve(dir, m[1].trim()) : '';
      } catch {}
      // sem o ponteiro .git não dá para provar de onde veio: fica
      if (!gitdir || !/[\\/]worktrees[\\/][^\\/]+$/.test(gitdir)) continue;
      // registro ainda existe (outro repo, outra janela): não é órfão
      if (fs.existsSync(gitdir)) continue;
      // repo inacessível (disco desmontado, pasta movida): não dá para afirmar que é órfão
      const repoGit = path.dirname(path.dirname(gitdir));
      if (!fs.existsSync(repoGit)) {
        report.kept.push({ id: n, dir, reason: 'repositório de origem inacessível' });
        continue;
      }
      let mtime = now;
      try {
        mtime = fs.statSync(dir).mtimeMs;
      } catch {}
      if (now - mtime < orphanAgeMs) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        report.orphanDirsRemoved.push(n);
      } catch (e) {
        report.kept.push({ id: n, dir, reason: `não consegui apagar: ${e.message}` });
      }
    }
    return report;
  }

  // Fechamento da janela: descarta só os worktrees criados por ESTA instância e só se não houver
  // trabalho a perder (sem alteração pendente e sem commit fora do HEAD). Os de outra janela na
  // mesma pasta e os que têm trabalho ficam; a varredura da próxima ativação decide depois.
  async cleanupAll() {
    const removed = [];
    const kept = [];
    if (!(await this.ensureGit())) return { ok: true, removed, kept };
    for (const [id, wt] of [...this.managed.entries()]) {
      const dir = wt && wt.dir;
      if (dir && fs.existsSync(dir)) {
        const st = await proc.run('git', ['status', '--porcelain'], { cwd: dir, timeoutMs: 5000 });
        if (st.code !== 0 || st.out.trim()) {
          kept.push({ id, reason: st.code !== 0 ? 'não consegui ler o status' : 'tem alterações não salvas em commit' });
          continue;
        }
      }
      const branch = (wt && wt.branch) || id;
      const ahead = await proc.run('git', ['rev-list', '--count', `HEAD..${branch}`], { cwd: this.cwd, timeoutMs: 5000 });
      if (ahead.code === 0 && ahead.out.trim() !== '0') {
        kept.push({ id, reason: 'a branch tem commits não mesclados' });
        continue;
      }
      const res = await this.discard(id);
      if (res.ok) removed.push(id);
    }
    return { ok: true, removed, kept };
  }
}

module.exports = { WorktreeManager, WORKTREE_ROOT };
