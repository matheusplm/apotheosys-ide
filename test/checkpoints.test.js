'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const proc = require('../lib/proc');
const { CheckpointStore, countChangedLines, isTrivialChange } = require('../checkpoints');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function git(cwd, args) {
  const res = await proc.run('git', args, { cwd, timeoutMs: 10000 });
  assert.equal(res.code, 0, `git ${args.join(' ')} falhou: ${res.err || res.out}`);
  return res;
}

test('CheckpointStore sem git: capture, finalize e undo', async () => {
  const storage = makeTempDir('apo-cp-store-');
  const workDir = makeTempDir('apo-cp-plain-');
  try {
    const existing = path.join(workDir, 'existente.txt');
    const toDelete = path.join(workDir, 'remover.txt');
    const created = path.join(workDir, 'sub', 'novo.txt');

    fs.writeFileSync(existing, 'conteudo original\n');
    fs.writeFileSync(toDelete, 'vai sumir\n');

    const store = new CheckpointStore(storage);
    const cp = await store.capture(workDir, { label: 'sem-git' });
    assert.equal(cp.isGit, false);
    // sem git o "antes" é guardado sob demanda: a extensão chama noteFile antes de cada edição da IA
    [existing, toDelete, created].forEach((f) => store.noteFile(cp.id, workDir, f));

    fs.writeFileSync(existing, 'conteudo editado\n');
    fs.mkdirSync(path.dirname(created), { recursive: true });
    fs.writeFileSync(created, 'arquivo criado\n');
    fs.unlinkSync(toDelete);

    const fin = await store.finalize(cp.id, workDir);
    assert.equal(fin.ok, true);
    assert.equal(fin.changedCount, 3);
    const byPath = Object.fromEntries(fin.changes.map((c) => [c.path, c.action]));
    assert.equal(byPath['existente.txt'], 'modified');
    assert.equal(byPath['sub/novo.txt'], 'created');
    assert.equal(byPath['remover.txt'], 'deleted');

    const undone = await store.undo(cp.id, workDir);
    assert.equal(undone.ok, true);
    assert.deepEqual(undone.errors, []);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'conteudo original\n');
    assert.equal(fs.readFileSync(toDelete, 'utf8'), 'vai sumir\n');
    assert.equal(fs.existsSync(created), false);
    assert.equal(fs.existsSync(path.dirname(created)), false);

    const listed = store.list(workDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, cp.id);
    assert.equal(listed[0].finalized, true);
    assert.equal(listed[0].changedCount, 3);
    assert.ok(listed[0].undoneAt);
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CheckpointStore com git: capture, finalize e undo', async () => {
  const storage = makeTempDir('apo-cp-store-git-');
  const repoDir = makeTempDir('apo-cp-repo-');
  try {
    await git(repoDir, ['init']);
    await git(repoDir, ['config', 'core.autocrlf', 'false']);
    await git(repoDir, ['config', 'user.name', 'Teste']);
    await git(repoDir, ['config', 'user.email', 'teste@local']);

    const existing = path.join(repoDir, 'app.js');
    const toDelete = path.join(repoDir, 'obsoleto.js');
    const created = path.join(repoDir, 'extra', 'novo.js');

    fs.writeFileSync(existing, 'module.exports = 1;\n');
    fs.writeFileSync(toDelete, 'module.exports = 2;\n');
    await git(repoDir, ['add', '-A']);
    await git(repoDir, ['commit', '-m', 'inicial']);

    const store = new CheckpointStore(storage);
    const cp = await store.capture(repoDir, { label: 'com-git' });
    assert.equal(cp.isGit, true);

    fs.writeFileSync(existing, 'module.exports = 99;\n');
    fs.mkdirSync(path.dirname(created), { recursive: true });
    fs.writeFileSync(created, 'module.exports = 3;\n');
    fs.unlinkSync(toDelete);

    const fin = await store.finalize(cp.id, repoDir);
    assert.equal(fin.ok, true);
    assert.equal(fin.changedCount, 3);
    const byPath = Object.fromEntries(fin.changes.map((c) => [c.path, c.action]));
    assert.equal(byPath['app.js'], 'modified');
    assert.equal(byPath['extra/novo.js'], 'created');
    assert.equal(byPath['obsoleto.js'], 'deleted');

    const undone = await store.undo(cp.id, repoDir);
    assert.equal(undone.ok, true);
    assert.deepEqual(undone.errors, []);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'module.exports = 1;\n');
    assert.equal(fs.readFileSync(toDelete, 'utf8'), 'module.exports = 2;\n');
    assert.equal(fs.existsSync(created), false);
    assert.equal(fs.existsSync(path.dirname(created)), false);
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CheckpointStore com git preserva mais de 40 arquivos untracked pre-existentes no undo', async () => {
  const storage = makeTempDir('apo-cp-store-unt-');
  const repoDir = makeTempDir('apo-cp-repo-unt-');
  try {
    await git(repoDir, ['init']);
    await git(repoDir, ['config', 'core.autocrlf', 'false']);
    await git(repoDir, ['config', 'user.name', 'Teste']);
    await git(repoDir, ['config', 'user.email', 'teste@local']);

    const tracked = path.join(repoDir, 'app.js');
    fs.writeFileSync(tracked, 'module.exports = "original";\n');
    await git(repoDir, ['add', '-A']);
    await git(repoDir, ['commit', '-m', 'inicial']);

    const untrackedFiles = [];
    for (let i = 0; i < 45; i++) {
      const name = `untracked_${String(i).padStart(2, '0')}.txt`;
      const full = path.join(repoDir, name);
      const content = `arquivo do usuario ${i}\n`;
      fs.writeFileSync(full, content);
      untrackedFiles.push({ full, content });
    }

    const store = new CheckpointStore(storage);
    const cp = await store.capture(repoDir, { label: 'muitos-untracked' });
    assert.equal(cp.isGit, true);

    fs.writeFileSync(tracked, 'module.exports = "editado";\n');

    const fin = await store.finalize(cp.id, repoDir);
    assert.equal(fin.ok, true);
    assert.equal(fin.changedCount, 1);
    assert.deepEqual(fin.changes, [{ path: 'app.js', action: 'modified', lines: 1 }]);

    const undone = await store.undo(cp.id, repoDir);
    assert.equal(undone.ok, true);
    assert.deepEqual(undone.errors, []);
    assert.equal(fs.readFileSync(tracked, 'utf8'), 'module.exports = "original";\n');

    for (const item of untrackedFiles) {
      assert.equal(fs.existsSync(item.full), true);
      assert.equal(fs.readFileSync(item.full, 'utf8'), item.content);
    }
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CheckpointStore com git: rename com git mv e isolamento de prune entre workspaces', async () => {
  const storage = makeTempDir('apo-cp-store-iso-');
  const repoA = makeTempDir('apo-cp-repo-a-');
  const workB = makeTempDir('apo-cp-work-b-');
  try {
    await git(repoA, ['init']);
    await git(repoA, ['config', 'core.autocrlf', 'false']);
    await git(repoA, ['config', 'user.name', 'Teste']);
    await git(repoA, ['config', 'user.email', 'teste@local']);

    const oldFile = path.join(repoA, 'antigo.js');
    const newFile = path.join(repoA, 'renomeado.js');
    fs.writeFileSync(oldFile, 'module.exports = 42;\n');
    await git(repoA, ['add', '-A']);
    await git(repoA, ['commit', '-m', 'inicial']);

    const store = new CheckpointStore(storage);
    const cpA = await store.capture(repoA, { label: 'rename' });
    await git(repoA, ['mv', 'antigo.js', 'renomeado.js']);

    const finA = await store.finalize(cpA.id, repoA);
    assert.equal(finA.ok, true);
    const byPath = Object.fromEntries(finA.changes.map((c) => [c.path, c.action]));
    assert.equal(byPath['antigo.js'], 'deleted');
    assert.equal(byPath['renomeado.js'], 'created');

    fs.writeFileSync(path.join(workB, 'nota.txt'), 'base\n');
    for (let i = 0; i < 18; i++) {
      const cpB = await store.capture(workB, { label: `b-${i}` });
      // como a extensão faz antes de cada edição; sem isso a detecção cai em mtime+tamanho, que
      // pode empatar quando duas versões de mesmo tamanho caem no mesmo tick do relógio
      store.noteFile(cpB.id, workB, path.join(workB, 'nota.txt'));
      fs.writeFileSync(path.join(workB, 'nota.txt'), `versao ${i}\n`);
      const finB = await store.finalize(cpB.id, workB);
      assert.equal(finB.ok, true);
    }

    const listB = store.list(workB);
    assert.equal(listB.length, 15);

    const listA = store.list(repoA);
    assert.equal(listA.length, 1);
    assert.equal(listA[0].id, cpA.id);

    const undoneA = await store.undo(cpA.id, repoA);
    assert.equal(undoneA.ok, true);
    assert.deepEqual(undoneA.errors, []);
    assert.equal(fs.readFileSync(oldFile, 'utf8'), 'module.exports = 42;\n');
    assert.equal(fs.existsSync(newFile), false);
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(repoA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('countChangedLines conta linhas alteradas entre duas versoes', () => {
  assert.equal(countChangedLines(Buffer.from('a\nb\nc\n'), Buffer.from('a\nb\nc\n')), 0);
  assert.equal(countChangedLines(Buffer.from('a\nb\nc\n'), Buffer.from('a\nX\nc\n')), 1);
  assert.equal(countChangedLines(Buffer.from('a\nb\n'), Buffer.from('a\nb\nc\nd\ne\n')), 3);
  assert.equal(countChangedLines(Buffer.from('a\r\nb\r\n'), Buffer.from('a\nb\n')), 0);
});

test('isTrivialChange exige 1 arquivo modificado com ate 10 linhas', () => {
  assert.equal(isTrivialChange([{ path: 'a.js', action: 'modified', lines: 10 }]), true);
  assert.equal(isTrivialChange([{ path: 'a.js', action: 'modified', lines: 11 }]), false);
  assert.equal(isTrivialChange([{ path: 'a.js', action: 'modified', lines: null }]), false);
  assert.equal(isTrivialChange([{ path: 'a.js', action: 'created', lines: 1 }]), false);
  assert.equal(isTrivialChange([{ path: 'a.js', action: 'deleted', lines: 1 }]), false);
  assert.equal(
    isTrivialChange([
      { path: 'a.js', action: 'modified', lines: 1 },
      { path: 'b.js', action: 'modified', lines: 1 },
    ]),
    false
  );
  assert.equal(isTrivialChange([]), false);
});

test('CheckpointStore.finalize informa linhas alteradas por arquivo modificado', async () => {
  const storage = makeTempDir('apo-cp-store-');
  const workDir = makeTempDir('apo-cp-plain-');
  try {
    const f = path.join(workDir, 'a.txt');
    fs.writeFileSync(f, 'um\ndois\ntres\n');
    const store = new CheckpointStore(storage);
    const cp = await store.capture(workDir, { label: 'linhas' });
    store.noteFile(cp.id, workDir, f);
    fs.writeFileSync(f, 'um\nDOIS\ntres\nquatro\n');
    const fin = await store.finalize(cp.id, workDir);
    assert.equal(fin.changes.length, 1);
    assert.equal(fin.changes[0].lines, 2);
    assert.equal(isTrivialChange(fin.changes), true);
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});


test('checkpoint: desfaz um arquivo só, mostra o conteúdo de antes e não desfaz duas vezes', async () => {
  const fsx = require('fs');
  const os = require('os');
  const pathx = require('path');
  const { CheckpointStore: CM } = require('../checkpoints');
  const root = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'apo-cp-one-'));
  const store = fsx.mkdtempSync(pathx.join(os.tmpdir(), 'apo-cp-store-'));
  try {
    fsx.writeFileSync(pathx.join(root, 'a.txt'), 'A antes');
    fsx.writeFileSync(pathx.join(root, 'b.txt'), 'B antes');
    const cp = new CM(store);
    const { id } = await cp.capture(root, { text: 't' });
    cp.noteFile(id, root, pathx.join(root, 'a.txt'));
    cp.noteFile(id, root, pathx.join(root, 'b.txt'));
    fsx.writeFileSync(pathx.join(root, 'a.txt'), 'A depois');
    fsx.writeFileSync(pathx.join(root, 'b.txt'), 'B depois');
    const fin = await cp.finalize(id, root);
    assert.equal(fin.changedCount, 2);
    assert.equal(cp.original(id, root, 'a.txt').buf.toString(), 'A antes');
    assert.equal(cp.original(id, root, 'zzz.txt').ok, false);
    const r = await cp.undo(id, root, ['a.txt']);
    assert.ok(r.ok);
    assert.equal(fsx.readFileSync(pathx.join(root, 'a.txt'), 'utf8'), 'A antes');
    assert.equal(fsx.readFileSync(pathx.join(root, 'b.txt'), 'utf8'), 'B depois', 'o outro arquivo fica como está');
    // desfazer o turno depois não mexe de novo no que já foi desfeito
    fsx.writeFileSync(pathx.join(root, 'a.txt'), 'A editado pelo usuário');
    await cp.undo(id, root);
    assert.equal(fsx.readFileSync(pathx.join(root, 'a.txt'), 'utf8'), 'A editado pelo usuário');
    assert.equal(fsx.readFileSync(pathx.join(root, 'b.txt'), 'utf8'), 'B antes');
  } finally {
    fsx.rmSync(root, { recursive: true, force: true });
    fsx.rmSync(store, { recursive: true, force: true });
  }
});

test('revisão preserva sprites, exclusões e a versão do fim do turno', async () => {
  const storage = makeTempDir('apo-review-store-');
  const workspace = makeTempDir('apo-review-work-');
  try {
    const store = new CheckpointStore(storage);
    const sprite = path.join(workspace, 'cat.png');
    const removed = path.join(workspace, 'old.svg');
    const first = Buffer.from([0, 1, 2, 3]);
    const last = Buffer.from([0, 5, 6, 7]);
    fs.writeFileSync(sprite, first);
    fs.writeFileSync(removed, '<svg/>');
    const { id } = await store.capture(workspace);
    store.noteFile(id, workspace, sprite);
    store.noteFile(id, workspace, removed);
    fs.writeFileSync(sprite, last);
    fs.unlinkSync(removed);
    fs.writeFileSync(path.join(workspace, 'level.dart'), 'class Level {}');
    await store.finalize(id, workspace);
    fs.writeFileSync(sprite, 'Mudança posterior');

    const review = store.review(id, workspace);
    assert.deepEqual(review.files.map(f => f.path).sort(), ['cat.png', 'level.dart', 'old.svg']);
    assert.equal(review.files.find(file => file.path === 'cat.png').size, last.length);
    assert.equal(review.files.find(file => file.path === 'old.svg').size, Buffer.byteLength('<svg/>'));
    const images = store.review(id, workspace, 'cat.png');
    assert.deepEqual(images.before.buf, first);
    assert.deepEqual(images.after.buf, last);
    assert.equal(images.after.current, undefined);
    assert.equal(store.review(id, workspace, 'old.svg').after.state, 'absent');
    assert.equal(store.review(id, workspace, 'level.dart').before.state, 'absent');
    assert.equal(store.review(id, workspace, '../outside.png').ok, false);

    const metadata = path.join(store.findCpDir(id, workspace), 'meta.json');
    const oldRecord = JSON.parse(fs.readFileSync(metadata, 'utf8'));
    const archivedImage = oldRecord.changes.find(file => file.path === 'cat.png');
    delete archivedImage.afterBlob;
    delete archivedImage.afterSize;
    fs.writeFileSync(metadata, JSON.stringify(oldRecord));
    const fallback = store.review(id, workspace, 'cat.png').after;
    assert.equal(fallback.current, true);
    assert.equal(fallback.buf.toString(), 'Mudança posterior');
    assert.equal(store.review(id, workspace).files.find(file => file.path === 'cat.png').size, Buffer.byteLength('Mudança posterior'));
  } finally {
    fs.rmSync(storage, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});
