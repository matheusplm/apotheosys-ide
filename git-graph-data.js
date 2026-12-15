'use strict';
const fs = require('fs');
const path = require('path');
const proc = require('./lib/proc');

const RECORD_SEP = '\x1e';
const FIELD_SEP = '\x1f';
const SAFE_REF_RE = /^[A-Za-z0-9._/@^{}~-]+$/;
const SAFE_HASH_RE = /^[0-9a-f]{4,40}$/i;
const SAFE_STASH_RE = /^stash@\{\d+\}$/;
const UNCOMMITTED_HASH = 'UNCOMMITTED';

function isValidRef(ref) {
  const s = String(ref || '').trim();
  if (!s || s.startsWith('-') || s.includes('..') || s.includes('@{') && !SAFE_STASH_RE.test(s)) return false;
  if (/[\0\r\n\s\\*?[\]~^:]/.test(s) && !SAFE_STASH_RE.test(s)) return false;
  return SAFE_REF_RE.test(s);
}

function isValidBranchName(name) {
  const s = String(name || '').trim();
  if (!s || s.startsWith('-') || s.startsWith('/') || s.endsWith('/') || s.endsWith('.') || s.endsWith('.lock')) return false;
  if (s.includes('..') || s.includes('//') || s.includes('@{')) return false;
  if (/[\0-\x20\x7f~^:?*[\]\\]/.test(s)) return false;
  return s.length <= 120;
}

function isValidHash(hash) {
  return SAFE_HASH_RE.test(String(hash || '').trim());
}

function isInsideRoot(root, rel) {
  const clean = String(rel || '').replace(/\\/g, '/');
  if (!clean || clean.includes('\0') || path.isAbsolute(clean)) return false;
  const base = path.resolve(root);
  const full = path.resolve(base, clean);
  return full === base || full.startsWith(base + path.sep);
}

async function git(cwd, args, opts) {
  const o = opts || {};
  const res = await proc.run('git', args, {
    cwd,
    timeoutMs: o.timeoutMs || 25000,
    maxBytes: o.maxBytes || 12 * 1024 * 1024,
    signal: o.signal,
    env: { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...(o.env || {}) },
  });
  return res;
}

async function gitOk(cwd, args, opts) {
  const r = await git(cwd, args, opts);
  if (r.code !== 0) {
    throw new Error((r.err || r.out || `git falhou (código ${r.code})`).trim().slice(0, 600));
  }
  return r.out;
}

async function findGitRoot(dir) {
  if (!dir) return null;
  const r = await git(dir, ['rev-parse', '--show-toplevel']);
  if (r.code !== 0) return null;
  const top = r.out.trim();
  return top ? path.resolve(top) : null;
}

async function gitWatchPaths(cwd) {
  const r = await git(cwd, ['rev-parse', '--path-format=absolute', '--absolute-git-dir', '--git-common-dir']);
  if (r.code !== 0) return [path.join(cwd, '.git')];
  return [...new Set(r.out.trim().split(/\r?\n/).filter(Boolean))];
}

const SCAN_SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'vendor', 'target', 'bin', 'obj', '__pycache__', 'bower_components', 'Pods']);
const SCAN_MAX_DEPTH = 4;
const SCAN_MAX_REPOS = 60;
const SCAN_MAX_DIRS = 4000;

function hasGitMarker(dir) {
  try {
    return fs.existsSync(path.join(dir, '.git'));
  } catch {
    return false;
  }
}

function scanGitDirs(base, out, budget) {
  const queue = [{ dir: base, depth: 0 }];
  while (queue.length && out.length < SCAN_MAX_REPOS && budget.left > 0) {
    const { dir, depth } = queue.shift();
    budget.left--;
    if (hasGitMarker(dir)) out.push(dir);
    if (depth >= SCAN_MAX_DEPTH) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith('.') || SCAN_SKIP.has(e.name) || /^VSCode-(win32|linux|darwin)-/i.test(e.name)) continue;
      queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
    }
  }
}

async function repoSummary(root) {
  const r = await git(root, ['status', '--porcelain=v1', '-b', '--untracked-files=normal'], { timeoutMs: 8000, env: { GIT_OPTIONAL_LOCKS: '0' } });
  if (r.code !== 0) return { branch: '', changes: 0, ahead: 0, behind: 0 };
  const lines = r.out.split('\n').filter(Boolean);
  const head = lines[0] && lines[0].startsWith('## ') ? lines.shift().slice(3) : '';
  const branch = head.replace(/\.\.\..*$/, '').replace(/^No commits yet on /, '').replace(/ \[.*$/, '').trim();
  const ahead = Number((head.match(/ahead (\d+)/) || [])[1] || 0);
  const behind = Number((head.match(/behind (\d+)/) || [])[1] || 0);
  return { branch: branch === 'HEAD (no branch)' ? 'HEAD destacado' : branch, changes: lines.length, ahead, behind };
}

// o git devolve o caminho longo e o Windows às vezes entrega o curto 8.3 (C:\Users\RUNNER~1):
// compara pelo caminho real para os dois baterem
function canonicalPath(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  return canonicalPath(a) === canonicalPath(b);
}

async function discoverRepos(workspaceFolders, opts) {
  const o = opts || {};
  const seen = new Set();
  const repos = [];
  const list = Array.isArray(workspaceFolders) ? workspaceFolders : [];
  const budget = { left: SCAN_MAX_DIRS };
  const add = (root, folder) => {
    const key = canonicalPath(root);
    if (seen.has(key)) return;
    seen.add(key);
    const rel = path.relative(path.dirname(folder), root).replace(/\\/g, '/');
    repos.push({ path: path.resolve(root), name: path.basename(root), rel: rel || path.basename(root), depth: rel ? rel.split('/').length - 1 : 0 });
  };
  for (const folder of list) {
    if (!folder || !fs.existsSync(folder)) continue;
    const parent = await findGitRoot(folder);
    if (parent) add(parent, samePath(parent, folder) ? folder : parent);
    const found = [];
    scanGitDirs(folder, found, budget);
    for (const dir of found) {
      if (seen.has(canonicalPath(dir))) continue;
      const top = await findGitRoot(dir);
      if (top && samePath(top, dir)) add(top, folder);
    }
  }
  repos.sort((a, b) => a.depth - b.depth || a.rel.localeCompare(b.rel));
  if (o.summary !== false) {
    const sums = await Promise.all(repos.map((r) => repoSummary(r.path).catch(() => null)));
    sums.forEach((sm, i) => {
      if (sm) Object.assign(repos[i], sm);
    });
  }
  return repos;
}

function repoForFile(repos, file) {
  if (!file) return null;
  const f = canonicalPath(file);
  let best = null;
  for (const r of repos || []) {
    const base = canonicalPath(r.path);
    if ((f === base || f.startsWith(base + path.sep)) && (!best || base.length > best.path.length)) best = r;
  }
  return best;
}

function parseDecorations(raw) {
  const refs = [];
  const text = String(raw || '').trim();
  if (!text) return refs;
  const parts = text.split(', ').map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    if (part.startsWith('HEAD -> ')) {
      refs.push({ type: 'head', name: part.slice(8).replace(/^refs\/heads\//, ''), isHead: true });
    } else if (part === 'HEAD') {
      refs.push({ type: 'head', name: 'HEAD', isHead: true, detached: true });
    } else if (part.startsWith('tag: ')) {
      refs.push({ type: 'tag', name: part.slice(5).replace(/^refs\/tags\//, '') });
    } else if (part.startsWith('refs/remotes/')) {
      if (part.endsWith('/HEAD')) continue;
      refs.push({ type: 'remote', name: part.slice('refs/remotes/'.length) });
    } else if (part.startsWith('refs/heads/')) {
      refs.push({ type: 'branch', name: part.slice('refs/heads/'.length) });
    }
  }
  return refs;
}

function parseStatusV2(out) {
  const info = {
    head: '',
    branch: '',
    upstream: '',
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
  };
  const lines = String(out || '').split(/\r?\n/);
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('# branch.oid ')) {
      const oid = line.slice(13).trim();
      info.head = oid === '(initial)' ? '' : oid;
    } else if (line.startsWith('# branch.head ')) {
      info.branch = line.slice(14).trim();
    } else if (line.startsWith('# branch.upstream ')) {
      info.upstream = line.slice(18).trim();
    } else if (line.startsWith('# branch.ab ')) {
      const m = line.match(/\+(\d+)\s+-(\d+)/);
      if (m) {
        info.ahead = Number(m[1]) || 0;
        info.behind = Number(m[2]) || 0;
      }
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.slice(2, 4);
      const x = xy[0];
      const y = xy[1];
      let filePath = '';
      let oldPath = '';
      if (line.startsWith('1 ')) {
        const parts = line.split(' ');
        filePath = parts.slice(8).join(' ');
      } else {
        const tabIdx = line.indexOf('\t');
        const beforeTab = tabIdx >= 0 ? line.slice(0, tabIdx) : line;
        const parts = beforeTab.split(' ');
        filePath = parts.slice(9).join(' ');
        oldPath = tabIdx >= 0 ? line.slice(tabIdx + 1) : '';
      }
      if (x && x !== '.') info.staged.push({ path: filePath, oldPath, status: x, area: 'staged' });
      if (y && y !== '.') info.unstaged.push({ path: filePath, oldPath, status: y, area: 'unstaged' });
    } else if (line.startsWith('u ')) {
      const parts = line.split(' ');
      const filePath = parts.slice(10).join(' ');
      info.conflicted.push({ path: filePath, status: 'U', area: 'conflicted' });
    } else if (line.startsWith('? ')) {
      const filePath = line.slice(2);
      info.untracked.push({ path: filePath, status: '?', area: 'untracked' });
    }
  }
  info.totalChanges = info.staged.length + info.unstaged.length + info.untracked.length + info.conflicted.length;
  return info;
}

async function getRefsAndRemotes(cwd, opts) {
  const [refsRes, remotesRes, wtRes] = await Promise.all([
    git(cwd, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)%09%(objectname)%09%(HEAD)%09%(upstream)%09%(symref)'], opts),
    git(cwd, ['remote'], opts),
    git(cwd, ['worktree', 'list', '--porcelain'], opts),
  ]);
  opts?.signal?.throwIfAborted();
  if (refsRes.code !== 0) throw new Error((refsRes.err || 'Não foi possível listar as branches.').trim());
  const branches = [];
  const remoteBranches = [];
  const tags = [];
  const extraRefs = [];
  for (const line of refsRes.out.split(/\r?\n/)) {
    if (!line) continue;
    const [full, hash, headMark, upstream, symref] = line.split('\t');
    if (full.startsWith('refs/heads/')) {
      branches.push({ name: full.slice('refs/heads/'.length), hash, isHead: headMark === '*', upstream: (upstream || '').replace(/^refs\/(heads|remotes)\//, '') });
    } else if (full.startsWith('refs/remotes/')) {
      if (!symref) remoteBranches.push({ name: full.slice('refs/remotes/'.length), hash });
    } else if (full.startsWith('refs/tags/')) {
      tags.push({ name: full.slice('refs/tags/'.length), hash });
    } else if (full.startsWith('refs/replace/')) {
      extraRefs.push([full, hash]);
    }
  }
  const remotes = remotesRes.code === 0 ? remotesRes.out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  const worktrees = [];
  if (wtRes.code === 0) {
    let cur = null;
    for (const line of wtRes.out.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        if (cur) worktrees.push(cur);
        cur = { path: line.slice(9).trim(), head: '', branch: '' };
      } else if (cur && line.startsWith('HEAD ')) {
        cur.head = line.slice(5).trim();
      } else if (cur && line.startsWith('branch ')) {
        cur.branch = line.slice(7).replace(/^refs\/heads\//, '').trim();
      }
    }
    if (cur) worktrees.push(cur);
  }
  return { branches, remoteBranches, tags, remotes, worktrees, extraRefs };
}

function graphRef(branch) {
  const namespaced = /^refs\/(?:heads|remotes|tags)\/(.+)$/.exec(branch);
  return (namespaced ? isValidBranchName(namespaced[1]) : isValidRef(branch)) ? branch : '';
}

async function getStashes(cwd, opts) {
  const r = await git(cwd, ['stash', 'list', '--format=%H%x1f%h%x1f%P%x1f%gd%x1f%at%x1f%s'], opts);
  if (r.code !== 0 || !r.out.trim()) return [];
  const list = [];
  for (const line of r.out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [hash, shortHash, parentsRaw, ref, ts, subject] = line.split(FIELD_SEP);
    const parents = (parentsRaw || '').split(' ').filter(Boolean);
    list.push({
      hash,
      shortHash,
      parentHash: parents[0] || '',
      ref: ref || 'stash@{0}',
      timestamp: Number(ts) || 0,
      subject: subject || ref || 'Stash',
    });
  }
  return list;
}

function computeGraphLayout(commits, { firstParent = false, visibleOnly = false } = {}) {
  const lanes = [];
  const positions = new Map(commits.map((commit, index) => [commit.hash, index]));
  let nextColor = 0;
  let maxCols = 1;

  const allocSlot = (hash, color) => {
    const emptyIdx = lanes.findIndex((s) => s === null);
    if (emptyIdx >= 0) {
      lanes[emptyIdx] = { hash, color };
      return emptyIdx;
    }
    lanes.push({ hash, color });
    return lanes.length - 1;
  };

  const rows = commits.map((commit, index) => {
    const matchingCols = [];
    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] && lanes[i].hash === commit.hash) matchingCols.push(i);
    }

    let col;
    let color;
    const incoming = [];
    const passThrough = [];
    const outgoing = [];

    if (matchingCols.length > 0) {
      col = matchingCols[0];
      color = lanes[col].color;
      for (const mCol of matchingCols) {
        incoming.push({ fromCol: mCol, toCol: col, color: lanes[mCol].color, dashed: !!lanes[mCol].dashed });
        if (mCol !== col) lanes[mCol] = null;
      }
    } else {
      color = nextColor++;
      col = allocSlot(commit.hash, color);
    }

    for (let i = 0; i < lanes.length; i++) {
      if (lanes[i] && i !== col) {
        passThrough.push({ col: i, color: lanes[i].color, dashed: !!lanes[i].dashed });
      }
    }

    const commitParents = Array.isArray(commit.parents) ? commit.parents : [];
    const parents = (firstParent ? commitParents.slice(0, 1) : commitParents).filter((hash) => {
      if (!hash) return false;
      const position = positions.get(hash);
      // Fora de um filtro, a próxima página pode conter o pai que ainda não apareceu.
      return position === undefined ? !visibleOnly : position > index;
    });
    const isDashedOut = !!commit.isUncommitted || !!commit.isStash;

    if (parents.length === 0) {
      lanes[col] = null;
    } else {
      const firstParentHash = parents[0];
      const existingFirst = lanes.findIndex((s, idx) => idx !== col && s && s.hash === firstParentHash);
      if (existingFirst >= 0 && existingFirst < col) {
        outgoing.push({ fromCol: col, toCol: existingFirst, color, dashed: isDashedOut });
        lanes[col] = null;
      } else {
        // A raia à esquerda mantém a cor até o ancestral comum, onde as duas se unem.
        lanes[col] = { hash: firstParentHash, color, dashed: isDashedOut };
        outgoing.push({ fromCol: col, toCol: col, color, dashed: isDashedOut });
      }

      for (let p = 1; p < parents.length; p++) {
        const parentHash = parents[p];
        const existingIdx = lanes.findIndex((s) => s && s.hash === parentHash);
        if (existingIdx >= 0) {
          outgoing.push({ fromCol: col, toCol: existingIdx, color: lanes[existingIdx].color, dashed: false });
        } else {
          const pColor = nextColor++;
          const pCol = allocSlot(parentHash, pColor);
          outgoing.push({ fromCol: col, toCol: pCol, color: pColor, dashed: false });
        }
      }
    }

    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
    }

    const rowMax = Math.max(
      col + 1,
      lanes.length,
      ...incoming.map((e) => Math.max(e.fromCol, e.toCol) + 1),
      ...outgoing.map((e) => Math.max(e.fromCol, e.toCol) + 1),
      ...passThrough.map((e) => e.col + 1),
      1
    );
    if (rowMax > maxCols) maxCols = rowMax;

    return {
      ...commit,
      graph: { col, color, incoming, outgoing, passThrough },
    };
  });

  return { rows, maxCols };
}

async function getGraphStatus(cwd, opts) {
  const res = await git(cwd, ['status', '--porcelain=v2', '--branch'], { ...opts, env: { ...opts?.env, GIT_OPTIONAL_LOCKS: '0' } });
  opts?.signal?.throwIfAborted();
  if (res.code !== 0) throw new Error((res.err || 'Não foi possível ler o estado do Git.').trim());
  return parseStatusV2(res.out);
}

async function getGraphRefs(cwd, opts) {
  const [refs, stashes] = await Promise.all([
    getRefsAndRemotes(cwd, opts),
    opts?.showStashes === false ? [] : getStashes(cwd, opts),
  ]);
  opts?.signal?.throwIfAborted();
  return { ...refs, stashes };
}

async function findGraphCommit(cwd, hash, logArgs, status, opts) {
  const branch = String(opts.branch || '').trim();
  const target = branch === '__CURRENT__' ? 'HEAD' : branch === '__ALL__' ? '' : graphRef(branch);
  const namespaces = ['refs/heads', 'refs/tags'];
  if (opts.showRemotes !== false) namespaces.push('refs/remotes');
  const [entry, contains] = await Promise.all([
    git(cwd, ['log', '--no-walk', '--decorate=full', logArgs.find((arg) => arg.startsWith('--format=')), hash, '--'], opts),
    target
      ? git(cwd, ['merge-base', '--is-ancestor', hash, target], opts)
      : git(cwd, ['for-each-ref', '--count=1', '--contains=' + hash, ...namespaces], opts),
  ]);
  opts.signal?.throwIfAborted();
  if (entry.code !== 0 || !entry.out) return null;
  if (contains.code === 0 && (target || contains.out.trim())) return entry;
  if (target || !status.head) return null;
  if (status.head === hash) return entry;
  if (status.branch !== '(detached)') return null;
  const head = await git(cwd, ['merge-base', '--is-ancestor', hash, 'HEAD'], opts);
  opts.signal?.throwIfAborted();
  return head.code === 0 ? entry : null;
}

async function getGraphData(cwd, options) {
  const opts = options || {};
  const limit = Math.max(20, Math.min(1000, Number(opts.limit) || 150));
  const skip = Math.max(0, Number(opts.skip) || 0);
  const branch = String(opts.branch || '').trim();
  const search = String(opts.search || '').trim();
  const showRemotes = opts.showRemotes !== false;
  const showStashes = opts.showStashes !== false;
  const firstParent = !!opts.firstParent;
  const fileFilter = String(opts.fileFilter || '').trim();

  const [status, meta] = opts.previous ? [opts.previous.status, opts.previous] : await Promise.all([
    getGraphStatus(cwd, opts),
    getGraphRefs(cwd, opts),
  ]);
  opts.signal?.throwIfAborted();
  const stashes = meta.stashes || [];

  // A pesquisa compara os campos juntos. O deslocamento é medido no log bruto,
  // assim os resultados esparsos ainda podem ser paginados sem pular commits.
  const scanLimit = search ? Math.max(limit + 1, 1200) : limit + 1;
  const logArgs = [
    'log',
    `--max-count=${scanLimit}`,
    '--topo-order',
    '--decorate=full',
    `--format=${RECORD_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%at${FIELD_SEP}%ct${FIELD_SEP}%D${FIELD_SEP}%s`,
  ];

  if (firstParent) logArgs.push('--first-parent');

  if (branch && branch !== '__ALL__' && branch !== '__CURRENT__') {
    const target = graphRef(branch);
    if (!target) throw new Error('Referência inválida para filtrar o histórico.');
    logArgs.push(target);
  } else if (branch === '__CURRENT__') {
    logArgs.push('HEAD');
  } else {
    logArgs.push('--branches', '--tags');
    if (showRemotes) logArgs.push('--remotes');
    if (status.head) logArgs.push('HEAD');
  }

  if (fileFilter && isInsideRoot(cwd, fileFilter)) {
    logArgs.push('--parents', '--', fileFilter);
  }

  const query = search.toLowerCase();
  const page = [];
  let consumed = 0;
  let hasMore = false;
  const exact = !skip && !firstParent && !fileFilter && /^[0-9a-f]{40}$/.test(query)
    ? await findGraphCommit(cwd, query, logArgs, status, opts)
    : null;
  const scanPages = search ? 5 : 1;
  scan: for (let round = 0; round < scanPages; round++) {
    opts.signal?.throwIfAborted();
    const logRes = exact || await git(cwd, [...logArgs.slice(0, 1), `--skip=${skip + consumed}`, ...logArgs.slice(1)], opts);
    opts.signal?.throwIfAborted();
    if (logRes.code !== 0 && status.head) throw new Error((logRes.err || 'Não foi possível ler os commits.').trim());
    const chunks = logRes.code === 0 ? logRes.out.split(RECORD_SEP).filter((chunk) => chunk.trim()) : [];
    hasMore = chunks.length === scanLimit;
    for (const chunk of chunks) {
      const cleaned = chunk.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      const parts = cleaned.split(FIELD_SEP);
      if (parts.length < 9) {
        consumed++;
        continue;
      }
      const hash = parts[0].trim();
      const shortHash = parts[1].trim();
      const parents = parts[2] ? parts[2].trim().split(' ').filter(Boolean) : [];
      const author = parts[3] || '';
      const email = parts[4] || '';
      const timestamp = Number(parts[5]) || 0;
      const committerTimestamp = Number(parts[6]) || timestamp;
      const refs = parseDecorations(parts[7]).filter((ref) => showRemotes || ref.type !== 'remote');
      const subject = parts.slice(8).join(FIELD_SEP).trim();
      const matches = !query || [hash, author, email, subject, ...refs.map((ref) => ref.name)]
        .some((field) => field.toLowerCase().includes(query));
      if (matches && page.length === limit) {
        hasMore = true;
        break scan;
      }
      consumed++;
      if (!matches) continue;
      page.push({
        hash,
        shortHash,
        parents,
        author,
        email,
        timestamp,
        committerTimestamp,
        refs,
        subject,
        isHead: status.head ? hash === status.head : refs.some((r) => r.isHead),
        isMerge: parents.length > 1,
      });
    }
    if (!hasMore || page.length === limit) break;
  }

  const combined = opts.decorations === false ? page : decorateGraphCommits(page, { status, stashes }, { skip, search, fileFilter, showStashes });
  const { rows, maxCols } = opts.layout === false ? { rows: combined, maxCols: 1 } : computeGraphLayout(combined, {
    firstParent,
    visibleOnly: Boolean(search || fileFilter),
  });

  return {
    repo: { path: cwd, name: path.basename(cwd) },
    status,
    branches: meta.branches || [],
    remoteBranches: meta.remoteBranches || [],
    tags: meta.tags || [],
    remotes: meta.remotes || [],
    worktrees: meta.worktrees || [],
    extraRefs: meta.extraRefs || [],
    stashes,
    commits: rows,
    maxCols,
    hasMore,
    nextSkip: skip + consumed,
    skip,
    limit,
  };
}

function decorateGraphCommits(page, { status, stashes }, { skip = 0, search, fileFilter, showStashes }, pendingTimestamp) {
  const combined = [];
  if (skip === 0 && !search && !fileFilter && status.totalChanges > 0) {
    const timestamp = pendingTimestamp ?? Math.floor(Date.now() / 1000);
    combined.push({
      hash: UNCOMMITTED_HASH,
      shortHash: '*',
      parents: status.head ? [status.head] : [],
      author: 'Você',
      email: '',
      timestamp,
      committerTimestamp: timestamp,
      refs: [{ type: 'uncommitted', name: `${status.totalChanges} alteraç${status.totalChanges === 1 ? 'ão' : 'ões'}` }],
      subject: `Mudanças pendentes (${status.staged.length} preparadas, ${status.unstaged.length + status.untracked.length} alteradas${status.conflicted.length ? `, ${status.conflicted.length} conflitos` : ''})`,
      isUncommitted: true,
      isHead: false,
      isMerge: false,
    });
  }

  const stashByParent = new Map();
  if (showStashes && !search && !fileFilter) {
    for (const st of stashes) {
      if (!stashByParent.has(st.parentHash)) stashByParent.set(st.parentHash, []);
      stashByParent.get(st.parentHash).push(st);
    }
  }

  for (const c of page) {
    const attached = stashByParent.get(c.hash);
    if (attached && attached.length) {
      for (const st of attached) {
        combined.push({
          hash: st.hash,
          shortHash: st.shortHash,
          parents: st.parentHash ? [st.parentHash] : [],
          author: 'Stash',
          email: '',
          timestamp: st.timestamp,
          committerTimestamp: st.timestamp,
          refs: [{ type: 'stash', name: st.ref }],
          subject: st.subject,
          isStash: true,
          stashRef: st.ref,
          isHead: false,
          isMerge: false,
        });
      }
      stashByParent.delete(c.hash);
    }
    combined.push(c);
  }

  return combined;
}

function parseNameStatusAndNumstat(nsOut, numOut) {
  const stats = new Map();
  for (const line of String(numOut || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const add = parts[0] === '-' ? null : Number(parts[0]) || 0;
    const del = parts[1] === '-' ? null : Number(parts[1]) || 0;
    const file = parts.length >= 4 ? parts[3] : parts[2];
    stats.set(file, { additions: add, deletions: del, binary: add === null && del === null });
  }
  const files = [];
  for (const line of String(nsOut || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const code = parts[0] || 'M';
    const status = code[0];
    let filePath = parts[1] || '';
    let oldPath = '';
    if ((status === 'R' || status === 'C') && parts.length >= 3) {
      oldPath = parts[1];
      filePath = parts[2];
    }
    const st = stats.get(filePath) || { additions: 0, deletions: 0, binary: false };
    files.push({
      path: filePath,
      oldPath,
      status,
      additions: st.additions,
      deletions: st.deletions,
      binary: st.binary,
    });
  }
  return files;
}

async function getCommitDetails(cwd, hash) {
  if (hash === UNCOMMITTED_HASH) {
    const statusRes = await git(cwd, ['status', '--porcelain=v2', '--branch']);
    const status = parseStatusV2(statusRes.code === 0 ? statusRes.out : '');
    const [stagedNum, unstagedNum] = await Promise.all([
      git(cwd, ['diff', '--cached', '--numstat']),
      git(cwd, ['diff', '--numstat']),
    ]);
    const mapStats = (raw) => {
      const m = new Map();
      for (const l of String(raw || '').split(/\r?\n/)) {
        const p = l.split('\t');
        if (p.length >= 3) m.set(p[2], { additions: p[0] === '-' ? null : Number(p[0]) || 0, deletions: p[1] === '-' ? null : Number(p[1]) || 0 });
      }
      return m;
    };
    const sMap = mapStats(stagedNum.out);
    const uMap = mapStats(unstagedNum.out);
    const decorate = (arr, m) =>
      arr.map((f) => {
        const s = m.get(f.path) || { additions: 0, deletions: 0 };
        return { ...f, additions: s.additions, deletions: s.deletions };
      });
    return {
      isUncommitted: true,
      hash: UNCOMMITTED_HASH,
      headHash: status.head,
      branch: status.branch,
      staged: decorate(status.staged, sMap),
      unstaged: decorate(status.unstaged, uMap),
      untracked: status.untracked.map((f) => ({ ...f, additions: 0, deletions: 0 })),
      conflicted: status.conflicted.map((f) => ({ ...f, additions: 0, deletions: 0 })),
    };
  }

  if (!isValidHash(hash) && !SAFE_STASH_RE.test(hash)) {
    throw new Error('Hash de commit inválido.');
  }

  const fmt = `%H${FIELD_SEP}%h${FIELD_SEP}%P${FIELD_SEP}%an${FIELD_SEP}%ae${FIELD_SEP}%at${FIELD_SEP}%cn${FIELD_SEP}%ce${FIELD_SEP}%ct${FIELD_SEP}%D${FIELD_SEP}%s${FIELD_SEP}%b`;
  const [metaRes, nsRes, numRes] = await Promise.all([
    git(cwd, ['show', '-s', '--decorate=full', `--format=${fmt}`, hash]),
    git(cwd, ['diff-tree', '--no-commit-id', '--name-status', '-r', '-m', '--first-parent', '--root', '-M', hash]),
    git(cwd, ['diff-tree', '--no-commit-id', '--numstat', '-r', '-m', '--first-parent', '--root', '-M', hash]),
  ]);

  if (metaRes.code !== 0) throw new Error((metaRes.err || 'Não foi possível carregar o commit.').trim());
  const parts = metaRes.out.split(FIELD_SEP);
  const fullHash = (parts[0] || hash).trim();
  const shortHash = (parts[1] || hash.slice(0, 7)).trim();
  const parents = parts[2] ? parts[2].trim().split(' ').filter(Boolean) : [];
  const files = parseNameStatusAndNumstat(nsRes.out, numRes.out);
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const f of files) {
    if (typeof f.additions === 'number') totalAdditions += f.additions;
    if (typeof f.deletions === 'number') totalDeletions += f.deletions;
  }

  return {
    isUncommitted: false,
    hash: fullHash,
    shortHash,
    parents,
    author: parts[3] || '',
    email: parts[4] || '',
    timestamp: Number(parts[5]) || 0,
    committer: parts[6] || '',
    committerEmail: parts[7] || '',
    committerTimestamp: Number(parts[8]) || 0,
    refs: parseDecorations(parts[9]),
    subject: (parts[10] || '').trim(),
    body: parts.slice(11).join(FIELD_SEP).trim(),
    files,
    stats: { files: files.length, additions: totalAdditions, deletions: totalDeletions },
  };
}

async function compareCommits(cwd, fromHash, toHash) {
  if (!isValidHash(fromHash) || !isValidHash(toHash)) {
    throw new Error('Hashes inválidos para comparação.');
  }
  const [nsRes, numRes] = await Promise.all([
    git(cwd, ['diff', '--name-status', '-M', fromHash, toHash]),
    git(cwd, ['diff', '--numstat', '-M', fromHash, toHash]),
  ]);
  if (nsRes.code !== 0) throw new Error((nsRes.err || 'Falha ao comparar commits.').trim());
  const files = parseNameStatusAndNumstat(nsRes.out, numRes.out);
  let totalAdditions = 0;
  let totalDeletions = 0;
  for (const f of files) {
    if (typeof f.additions === 'number') totalAdditions += f.additions;
    if (typeof f.deletions === 'number') totalDeletions += f.deletions;
  }
  return {
    isCompare: true,
    fromHash,
    toHash,
    fromShort: fromHash.slice(0, 7),
    toShort: toHash.slice(0, 7),
    files,
    stats: { files: files.length, additions: totalAdditions, deletions: totalDeletions },
  };
}

async function getFileAtCommit(cwd, ref, filePath) {
  const clean = String(filePath || '').replace(/\\/g, '/');
  if (!clean || clean.includes('\0')) return '';
  if (ref === 'EMPTY') return '';
  if (ref === 'INDEX') {
    const r = await git(cwd, ['show', `:${clean}`], { maxBytes: 4 * 1024 * 1024 });
    return r.code === 0 ? r.out : '';
  }
  if (!isValidHash(ref) && !isValidRef(ref)) return '';
  const r = await git(cwd, ['show', `${ref}:${clean}`], { maxBytes: 4 * 1024 * 1024 });
  return r.code === 0 ? r.out : '';
}

async function getCommitPatch(cwd, hash, maxChars) {
  const cap = maxChars || 18000;
  let r;
  if (hash === UNCOMMITTED_HASH) {
    const [staged, unstaged] = await Promise.all([git(cwd, ['diff', '--cached']), git(cwd, ['diff'])]);
    const text = [staged.out, unstaged.out].filter(Boolean).join('\n');
    return text.slice(0, cap);
  }
  if (!isValidHash(hash)) throw new Error('Hash inválido.');
  r = await git(cwd, ['show', '--stat', '--patch', hash]);
  if (r.code !== 0) throw new Error((r.err || 'Falha ao ler patch do commit.').trim());
  return r.out.slice(0, cap);
}

async function checkoutRef(cwd, name, type = 'branch') {
  const ref = String(name || '').trim();
  if (type === 'commit' || type === 'tag') {
    if (!(type === 'commit' ? isValidHash(ref) : isValidBranchName(ref))) {
      throw new Error('Commit ou tag inválidos.');
    }
    const target = type === 'tag' ? `refs/tags/${ref}` : ref;
    await gitOk(cwd, ['switch', '--detach', '--', target]);
    return { detached: true };
  }
  if (!isValidBranchName(ref) || (type !== 'branch' && type !== 'remote')) {
    throw new Error('Branch inválida.');
  }
  if (type === 'branch') {
    await gitOk(cwd, ['switch', '--no-guess', '--', ref]);
    return { branch: ref };
  }

  const upstream = `refs/remotes/${ref}`;
  await gitOk(cwd, ['show-ref', '--verify', upstream]);
  const localRefs = await gitOk(cwd, ['for-each-ref', '--format=%(refname:lstrip=2)%09%(upstream)', 'refs/heads/']);
  const tracking = localRefs.split(/\r?\n/).map((line) => line.split('\t')).filter(([, source]) => source === upstream);
  if (tracking.length > 1) {
    throw new Error(`Mais de uma branch local acompanha ${ref}. Escolha a branch local no Git Graph.`);
  }
  if (tracking.length) {
    const [branch] = tracking[0];
    await gitOk(cwd, ['switch', '--no-guess', '--', branch]);
    return { branch };
  }

  await gitOk(cwd, ['switch', '--track', '--', upstream]);
  const head = await gitOk(cwd, ['symbolic-ref', 'HEAD']);
  return { branch: head.trim().slice('refs/heads/'.length) };
}

async function createBranch(cwd, name, startPoint, checkout) {
  if (!isValidBranchName(name)) throw new Error('Nome de branch inválido.');
  const args = checkout !== false ? ['checkout', '-b', name] : ['branch', name];
  if (startPoint) {
    if (!isValidRef(startPoint) && !isValidHash(startPoint)) throw new Error('Commit base inválido.');
    args.push(startPoint);
  }
  return gitOk(cwd, args);
}

async function deleteBranch(cwd, name, force) {
  if (!isValidBranchName(name)) throw new Error('Nome de branch inválido.');
  return gitOk(cwd, ['branch', force ? '-D' : '-d', name]);
}

async function renameBranch(cwd, oldName, newName) {
  if (!isValidBranchName(oldName) || !isValidBranchName(newName)) throw new Error('Nome de branch inválido.');
  return gitOk(cwd, ['branch', '-m', oldName, newName]);
}

async function mergeRef(cwd, ref, noFastForward) {
  if (!isValidRef(ref) && !isValidHash(ref)) throw new Error('Referência inválida para merge.');
  const args = ['merge'];
  if (noFastForward) args.push('--no-ff');
  args.push(ref);
  return gitOk(cwd, args);
}

async function rebaseRef(cwd, ref) {
  if (!isValidRef(ref) && !isValidHash(ref)) throw new Error('Referência inválida para rebase.');
  return gitOk(cwd, ['rebase', ref]);
}

async function cherryPick(cwd, hash) {
  if (!isValidHash(hash)) throw new Error('Hash inválido para cherry-pick.');
  return gitOk(cwd, ['cherry-pick', hash]);
}

async function revertCommit(cwd, hash) {
  if (!isValidHash(hash)) throw new Error('Hash inválido para revert.');
  return gitOk(cwd, ['revert', '--no-edit', hash]);
}

async function resetTo(cwd, hash, mode) {
  if (!isValidHash(hash)) throw new Error('Hash inválido para reset.');
  const allowed = new Set(['soft', 'mixed', 'hard']);
  const m = allowed.has(mode) ? mode : 'mixed';
  return gitOk(cwd, ['reset', `--${m}`, hash]);
}

async function createTag(cwd, name, hash, message) {
  if (!isValidBranchName(name)) throw new Error('Nome de tag inválido.');
  if (hash && !isValidHash(hash)) throw new Error('Hash inválido para tag.');
  const args = ['tag'];
  if (message && String(message).trim()) {
    args.push('-a', name, '-m', String(message).trim());
  } else {
    args.push(name);
  }
  if (hash) args.push(hash);
  return gitOk(cwd, args);
}

async function deleteTag(cwd, name) {
  if (!isValidBranchName(name)) throw new Error('Nome de tag inválido.');
  return gitOk(cwd, ['tag', '-d', name]);
}

async function fetchRemote(cwd, prune) {
  const args = ['fetch', '--all'];
  if (prune !== false) args.push('--prune');
  return gitOk(cwd, args, { timeoutMs: 60000 });
}

async function pullRemote(cwd, rebase) {
  const args = ['pull'];
  if (rebase) args.push('--rebase');
  return gitOk(cwd, args, { timeoutMs: 60000 });
}

async function pushRemote(cwd, setUpstream) {
  if (setUpstream) {
    const br = (await gitOk(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    if (!br || br === 'HEAD') throw new Error('HEAD desanexado: faça checkout em uma branch antes de enviar.');
    return gitOk(cwd, ['push', '-u', 'origin', br], { timeoutMs: 60000 });
  }
  return gitOk(cwd, ['push'], { timeoutMs: 60000 });
}

async function stashCreate(cwd, message, includeUntracked) {
  const args = ['stash', 'push'];
  if (includeUntracked) args.push('-u');
  if (message && String(message).trim()) args.push('-m', String(message).trim());
  return gitOk(cwd, args);
}

async function stashAction(cwd, action, ref) {
  const allowed = new Set(['apply', 'pop', 'drop']);
  if (!allowed.has(action)) throw new Error('Ação de stash inválida.');
  const target = String(ref || 'stash@{0}').trim();
  if (!SAFE_STASH_RE.test(target)) throw new Error('Referência de stash inválida.');
  return gitOk(cwd, ['stash', action, target]);
}

async function stageFile(cwd, filePath) {
  if (filePath === '__ALL__') return gitOk(cwd, ['add', '-A']);
  if (!isInsideRoot(cwd, filePath)) throw new Error('Caminho de arquivo inválido.');
  return gitOk(cwd, ['add', '--', filePath]);
}

async function unstageFile(cwd, filePath) {
  if (filePath === '__ALL__') return gitOk(cwd, ['reset', 'HEAD']);
  if (!isInsideRoot(cwd, filePath)) throw new Error('Caminho de arquivo inválido.');
  const r = await git(cwd, ['restore', '--staged', '--', filePath]);
  if (r.code === 0) return r.out;
  return gitOk(cwd, ['reset', 'HEAD', '--', filePath]);
}

async function discardFile(cwd, filePath, isUntracked) {
  if (!isInsideRoot(cwd, filePath)) throw new Error('Caminho de arquivo inválido.');
  if (isUntracked) {
    const full = path.resolve(cwd, filePath);
    if (fs.existsSync(full)) fs.rmSync(full, { recursive: true, force: true });
    return '';
  }
  const r = await git(cwd, ['restore', '--', filePath]);
  if (r.code === 0) return r.out;
  return gitOk(cwd, ['checkout', '--', filePath]);
}

async function createCommit(cwd, message) {
  const msg = String(message || '').trim();
  if (!msg) throw new Error('Escreva uma mensagem de commit.');
  return gitOk(cwd, ['commit', '-m', msg]);
}

module.exports = {
  repoForFile,
  UNCOMMITTED_HASH,
  isValidRef,
  isValidBranchName,
  isValidHash,
  isInsideRoot,
  parseDecorations,
  parseStatusV2,
  computeGraphLayout,
  discoverRepos,
  findGitRoot,
  gitWatchPaths,
  getGraphStatus,
  getGraphRefs,
  getGraphData,
  decorateGraphCommits,
  getCommitDetails,
  compareCommits,
  getFileAtCommit,
  getCommitPatch,
  checkoutRef,
  createBranch,
  deleteBranch,
  renameBranch,
  mergeRef,
  rebaseRef,
  cherryPick,
  revertCommit,
  resetTo,
  createTag,
  deleteTag,
  fetchRemote,
  pullRemote,
  pushRemote,
  stashCreate,
  stashAction,
  stageFile,
  unstageFile,
  discardFile,
  createCommit,
};
