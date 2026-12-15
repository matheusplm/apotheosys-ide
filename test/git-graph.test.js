'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const proc = require('../lib/proc');
const gitData = require('../git-graph-data');

async function runGit(cwd, args) {
  const r = await proc.run('git', args, {
    cwd,
    env: {
      GIT_AUTHOR_NAME: 'Teste Apotheosys',
      GIT_AUTHOR_EMAIL: 'teste@apotheosys.local',
      GIT_COMMITTER_NAME: 'Teste Apotheosys',
      GIT_COMMITTER_EMAIL: 'teste@apotheosys.local',
    },
  });
  assert.equal(r.code, 0, `git ${args.join(' ')} falhou: ${r.err || r.out}`);
  return r.out.trim();
}

async function createTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-gitgraph-'));
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Teste Apotheosys']);
  await runGit(dir, ['config', 'user.email', 'teste@apotheosys.local']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Repo de teste\n', 'utf8');
  await runGit(dir, ['add', 'README.md']);
  await runGit(dir, ['commit', '-m', 'chore: commit inicial']);
  return dir;
}

test('validadores bloqueiam flag injection e path traversal', () => {
  assert.equal(gitData.isValidBranchName('feature/git-graph'), true);
  assert.equal(gitData.isValidBranchName('-exec=evil'), false);
  assert.equal(gitData.isValidBranchName('a..b'), false);
  assert.equal(gitData.isValidRef('origin/main'), true);
  assert.equal(gitData.isValidRef('--upload-pack=calc'), false);
  assert.equal(gitData.isValidHash('a1b2c3d'), true);
  assert.equal(gitData.isValidHash('--all'), false);
  assert.equal(gitData.isInsideRoot('/tmp/repo', 'src/index.js'), true);
  assert.equal(gitData.isInsideRoot('/tmp/repo', '../fora.txt'), false);
});

test('computeGraphLayout gera raias, curvas de merge e mantem continuidade', () => {
  const commits = [
    { hash: 'UNCOMMITTED', parents: ['m1'], isUncommitted: true },
    { hash: 'm1', parents: ['c2', 'f1'], isMerge: true },
    { hash: 'f1', parents: ['c1'] },
    { hash: 'c2', parents: ['c1'] },
    { hash: 'c1', parents: [] },
  ];
  const { rows, maxCols } = gitData.computeGraphLayout(commits);
  assert.equal(rows.length, 5);
  assert.ok(maxCols >= 2);
  assert.equal(rows[0].graph.col, 0);
  assert.equal(rows[0].graph.outgoing[0].dashed, true);
  assert.equal(rows[1].graph.outgoing.length, 2);
  const f1Row = rows.find((r) => r.hash === 'f1');
  const c2Row = rows.find((r) => r.hash === 'c2');
  assert.notEqual(f1Row.graph.col, c2Row.graph.col);
  const c1Row = rows.find((r) => r.hash === 'c1');
  assert.equal(c1Row.graph.col, c2Row.graph.col);
  assert.equal(c1Row.graph.color, c2Row.graph.color);
  assert.deepEqual(c1Row.graph.incoming.map((edge) => edge.fromCol), [c2Row.graph.col, f1Row.graph.col]);
  assert.equal(rows[1].graph.incoming[0].dashed, true);

  for (let i = 1; i < rows.length; i++) {
    const previous = rows[i - 1].graph;
    const current = rows[i].graph;
    const outgoingColumns = new Set([...previous.outgoing.map((edge) => edge.toCol), ...previous.passThrough.map((lane) => lane.col)]);
    const incomingColumns = new Set([...current.incoming.map((edge) => edge.fromCol), ...current.passThrough.map((lane) => lane.col)]);
    assert.deepEqual(outgoingColumns, incomingColumns);
  }
});

test('computeGraphLayout reserva raias só para ancestrais à frente em um histórico filtrado', () => {
  const commits = [
    { hash: 'merge', parents: ['main', 'branch'] },
    { hash: 'main', parents: ['oculto'] },
    { hash: 'branch', parents: ['main', 'outro-oculto'] },
  ];

  const visible = gitData.computeGraphLayout(commits, { visibleOnly: true });
  assert.deepEqual(visible.rows[0].graph.outgoing.map((edge) => edge.toCol), [0, 1]);
  assert.deepEqual(visible.rows[1].graph.outgoing, []);
  assert.deepEqual(visible.rows[2].graph.outgoing, []);
  assert.deepEqual(visible.rows[2].graph.passThrough, []);

  const firstParent = gitData.computeGraphLayout(commits.slice(0, 2), { firstParent: true });
  assert.equal(firstParent.maxCols, 1);
  assert.deepEqual(firstParent.rows[0].parents, ['main', 'branch']);
  assert.equal(firstParent.rows[0].graph.outgoing.length, 1);
});

test('getGraphData, detalhes, comparacao e acoes git funcionam em repositorio real', async () => {
  const dir = await createTempRepo();
  try {
    await gitData.createBranch(dir, 'feat/demo', '', true);
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log("v1");\n', 'utf8');
    await gitData.stageFile(dir, 'app.js');
    await gitData.createCommit(dir, 'feat: adicionar app.js');
    const featureHash = await runGit(dir, ['rev-parse', 'HEAD']);

    await gitData.checkoutRef(dir, 'main');
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'anotacao\n', 'utf8');
    await gitData.stageFile(dir, 'notes.txt');
    await gitData.createCommit(dir, 'docs: adicionar notas');

    const byHash = await gitData.getGraphData(dir, { search: featureHash });
    assert.deepEqual(byHash.commits.map((commit) => commit.hash), [featureHash]);
    assert.equal(byHash.nextSkip, 1);
    assert.equal(byHash.hasMore, false);
    const onMain = await gitData.getGraphData(dir, { branch: '__CURRENT__', search: featureHash });
    assert.equal(onMain.commits.length, 0);
    const onFile = await gitData.getGraphData(dir, { fileFilter: 'notes.txt', search: featureHash });
    assert.equal(onFile.commits.length, 0);

    await gitData.mergeRef(dir, 'feat/demo', true);
    await gitData.createTag(dir, 'v0.1.0', '', 'primeira tag');

    fs.writeFileSync(path.join(dir, 'notes.txt'), 'anotacao alterada\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'novo.txt'), 'pendente\n', 'utf8');

    const repos = await gitData.discoverRepos([dir]);
    assert.equal(repos.length, 1);

    const graph = await gitData.getGraphData(dir, { limit: 50 });
    assert.equal(graph.status.branch, 'main');
    assert.equal(graph.status.totalChanges, 2);
    assert.equal(graph.commits[0].isUncommitted, true);
    assert.ok(graph.branches.some((b) => b.name === 'main' && b.isHead));
    assert.ok(graph.branches.some((b) => b.name === 'feat/demo'));
    assert.ok(graph.tags.some((t) => t.name === 'v0.1.0'));
    assert.ok(graph.maxCols >= 2);
    assert.ok(graph.commits.some((c) => c.refs.some((r) => r.name === 'feat/demo' && r.type === 'branch')));

    const uncDetails = await gitData.getCommitDetails(dir, gitData.UNCOMMITTED_HASH);
    assert.equal(uncDetails.isUncommitted, true);
    assert.equal(uncDetails.unstaged.length, 1);
    assert.equal(uncDetails.untracked.length, 1);

    const mergeCommit = graph.commits.find((c) => c.isMerge);
    assert.ok(mergeCommit, 'commit de merge deve aparecer no grafo');
    const firstParentGraph = await gitData.getGraphData(dir, { branch: '__CURRENT__', firstParent: true });
    const firstParentMerge = firstParentGraph.commits.find((c) => c.hash === mergeCommit.hash);
    assert.equal(firstParentMerge.parents.length, 2);
    assert.equal(firstParentMerge.graph.outgoing.length, 1);
    assert.equal(firstParentGraph.maxCols, 1);
    const firstParentSearch = await gitData.getGraphData(dir, { branch: '__CURRENT__', firstParent: true, search: featureHash });
    assert.equal(firstParentSearch.commits.length, 0);
    const mergeDet = await gitData.getCommitDetails(dir, mergeCommit.hash);
    assert.ok(mergeDet.files.some((f) => f.path === 'app.js'));

    const firstCommit = graph.commits[graph.commits.length - 1];
    const cmp = await gitData.compareCommits(dir, firstCommit.hash, mergeCommit.hash);
    assert.equal(cmp.isCompare, true);
    assert.ok(cmp.files.some((f) => f.path === 'app.js'));
    assert.ok(cmp.files.some((f) => f.path === 'notes.txt'));

    const content = await gitData.getFileAtCommit(dir, mergeCommit.hash, 'app.js');
    assert.equal(content.trim(), 'console.log("v1");');

    await gitData.stashCreate(dir, 'wip teste', true);
    const afterStash = await gitData.getGraphData(dir, { limit: 50, showStashes: true });
    assert.equal(afterStash.status.totalChanges, 0);
    assert.equal(afterStash.stashes.length, 1);
    assert.ok(afterStash.commits.some((c) => c.isStash));

    await gitData.stashAction(dir, 'pop', 'stash@{0}');
    await gitData.discardFile(dir, 'notes.txt', false);
    await gitData.discardFile(dir, 'novo.txt', true);
    const cleanGraph = await gitData.getGraphData(dir, { limit: 50 });
    assert.equal(cleanGraph.status.totalChanges, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('checkout do grafo segue branches e só desanexa o HEAD por commit ou tag explícitos', async () => {
  const dir = fs.realpathSync.native(await createTempRepo());
  assert.equal(path.dirname(dir), fs.realpathSync.native(os.tmpdir()));
  try {
    await runGit(dir, ['remote', 'add', 'origin', '.']);
    await runGit(dir, ['update-ref', 'refs/remotes/origin/feature/grafo', 'HEAD']);

    assert.deepEqual(await gitData.checkoutRef(dir, 'origin/feature/grafo', 'remote'), { branch: 'feature/grafo' });
    assert.equal(await runGit(dir, ['symbolic-ref', 'HEAD']), 'refs/heads/feature/grafo');
    assert.equal(await runGit(dir, ['rev-parse', '--symbolic-full-name', '@{upstream}']), 'refs/remotes/origin/feature/grafo');

    await runGit(dir, ['branch', '-m', 'grafo-local']);
    await gitData.checkoutRef(dir, 'main', 'branch');
    assert.deepEqual(await gitData.checkoutRef(dir, 'origin/feature/grafo', 'remote'), { branch: 'grafo-local' });
    assert.equal(await runGit(dir, ['symbolic-ref', 'HEAD']), 'refs/heads/grafo-local');

    const hash = await runGit(dir, ['rev-parse', 'HEAD']);
    await runGit(dir, ['tag', 'grafo-local']);
    assert.ok((await gitData.getGraphRefs(dir)).branches.some(b => b.name === 'grafo-local'));
    await runGit(dir, ['tag', 'v1.0.0']);
    await runGit(dir, ['update-ref', 'refs/remotes/origin/main', hash]);
    await assert.rejects(gitData.checkoutRef(dir, 'origin/main', 'remote'));
    await assert.rejects(gitData.checkoutRef(dir, 'v1.0.0'));
    await assert.rejects(gitData.checkoutRef(dir, hash));
    assert.equal(await runGit(dir, ['symbolic-ref', 'HEAD']), 'refs/heads/grafo-local');

    assert.deepEqual(await gitData.checkoutRef(dir, 'grafo-local', 'tag'), { detached: true });
    assert.equal((await gitData.getGraphData(dir)).status.branch, '(detached)');
    await gitData.checkoutRef(dir, 'grafo-local', 'branch');
    assert.equal(await runGit(dir, ['symbolic-ref', 'HEAD']), 'refs/heads/grafo-local');
    assert.deepEqual(await gitData.checkoutRef(dir, hash, 'commit'), { detached: true });
    assert.equal(await runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('o filtro usa a referência exata quando uma branch com acento também é nome de tag', async (t) => {
  const dir = await createTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const name = 'feature/revisão';
  const tagged = await runGit(dir, ['rev-parse', 'HEAD']);
  await runGit(dir, ['tag', name]);
  await runGit(dir, ['branch', name]);
  await gitData.checkoutRef(dir, name);
  await runGit(dir, ['commit', '--allow-empty', '-m', 'commit só da branch']);
  const refs = await gitData.getGraphRefs(dir);
  assert.ok(refs.branches.some(b => b.name === name && b.isHead));
  assert.ok(refs.tags.some(tag => tag.name === name));
  const branch = await gitData.getGraphData(dir, { branch: `refs/heads/${name}` });
  assert.equal(branch.commits[0].subject, 'commit só da branch');
  const tag = await gitData.getGraphData(dir, { branch: `refs/tags/${name}` });
  assert.equal(tag.commits[0].hash, tagged);
  await assert.rejects(gitData.getGraphData(dir, { branch: '--all' }), /Referência inválida/);
});

test('checkout protege alterações locais e a branch que está em outro worktree', async (t) => {
  const dir = await createTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const file = path.join(dir, 'README.md');
  await runGit(dir, ['switch', '-c', 'feature/checkout']);
  fs.writeFileSync(file, 'Conteúdo da branch\n');
  await runGit(dir, ['commit', '-am', 'altera o README']);
  await gitData.checkoutRef(dir, 'main');

  fs.writeFileSync(file, 'Rascunho local\n');
  await assert.rejects(gitData.checkoutRef(dir, 'feature/checkout'), /would be overwritten/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Rascunho local\n');
  assert.equal(await runGit(dir, ['branch', '--show-current']), 'main');

  const linkedWorktree = path.join(dir, 'worktree-de-teste');
  await runGit(dir, ['worktree', 'add', linkedWorktree, 'feature/checkout']);
  await assert.rejects(gitData.checkoutRef(dir, 'feature/checkout'), /already (?:checked out|used by worktree)/);
  assert.equal(await runGit(dir, ['branch', '--show-current']), 'main');
});

test('discoverRepos acha repositorios aninhados e repoForFile escolhe o mais interno', async () => {
  // caminho real: no CI do Windows o tmpdir vem curto (RUNNER~1) e o git devolve o longo
  const outer = fs.realpathSync.native(await createTempRepo());
  try {
    const innerDir = path.join(outer, 'packages', 'api');
    fs.mkdirSync(innerDir, { recursive: true });
    await runGit(innerDir, ['init', '-b', 'dev']);
    fs.writeFileSync(path.join(innerDir, 'index.js'), 'module.exports = 1;\n', 'utf8');
    fs.mkdirSync(path.join(outer, 'node_modules', 'lib'), { recursive: true });
    await runGit(path.join(outer, 'node_modules', 'lib'), ['init', '-b', 'main']);

    const repos = await gitData.discoverRepos([outer]);
    assert.equal(repos.length, 2);
    assert.equal(path.resolve(repos[0].path).toLowerCase(), path.resolve(outer).toLowerCase());
    const inner = repos.find((r) => r.rel.endsWith('packages/api'));
    assert.ok(inner, 'repo interno deve aparecer');
    assert.equal(inner.branch, 'dev');
    assert.equal(inner.changes, 1);

    const picked = gitData.repoForFile(repos, path.join(innerDir, 'index.js'));
    assert.equal(picked && picked.path, inner.path);
    const top = gitData.repoForFile(repos, path.join(outer, 'README.md'));
    assert.equal(top && top.path, repos[0].path);
  } finally {
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('git graph: elementos com hidden ficam escondidos mesmo com display definido pela classe', () => {
  const fs = require('fs');
  const path = require('path');
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'git-graph.css'), 'utf8');
  assert.match(css, /\.gg-page \[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
});
