'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CheckpointStore } = require('../checkpoints');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function listBlobs(store, cpId, cwd) {
  const blobsDir = path.join(store.findCpDir(cpId, cwd), 'blobs');
  if (!fs.existsSync(blobsDir)) return [];
  return fs.readdirSync(blobsDir);
}

test('CheckpointStore sem git sob demanda: capture sem blobs, noteFile idempotente, finalize e undo', async () => {
  const storage = makeTempDir('apo-cp-lazy-store-');
  const workDir = makeTempDir('apo-cp-lazy-work-');
  try {
    const existing = path.join(workDir, 'existente.txt');
    const untouched = path.join(workDir, 'intocado.txt');
    const toDelete = path.join(workDir, 'remover.txt');
    const createdNoted = path.join(workDir, 'sub', 'novo.txt');
    const createdPlain = path.join(workDir, 'criado-direto.txt');

    fs.writeFileSync(existing, 'conteúdo original\n');
    fs.writeFileSync(untouched, 'ninguém mexe aqui\n');
    fs.writeFileSync(toDelete, 'vai sumir\n');

    const store = new CheckpointStore(storage);
    const cp = await store.capture(workDir, { label: 'lazy' });
    assert.equal(cp.isGit, false);

    // capture não deve gravar blobs antecipadamente
    assert.deepEqual(listBlobs(store, cp.id, workDir), []);

    // noteFile guarda o "antes" na primeira chamada e é idempotente na segunda
    assert.equal(store.noteFile(cp.id, workDir, existing), true);
    assert.equal(listBlobs(store, cp.id, workDir).length, 1);

    fs.writeFileSync(existing, 'edição 1 da IA\n');
    assert.equal(store.noteFile(cp.id, workDir, existing), false);
    assert.equal(listBlobs(store, cp.id, workDir).length, 1);
    fs.writeFileSync(existing, 'edição 2 da IA\n');

    // arquivo apagado após noteFile também pode ser restaurado
    assert.equal(store.noteFile(cp.id, workDir, toDelete), true);
    fs.unlinkSync(toDelete);

    // arquivo novo anotado antes de existir (não grava blob) e outro criado sem noteFile
    assert.equal(store.noteFile(cp.id, workDir, createdNoted), true);
    assert.equal(listBlobs(store, cp.id, workDir).length, 2);
    fs.mkdirSync(path.dirname(createdNoted), { recursive: true });
    fs.writeFileSync(createdNoted, 'arquivo novo anotado\n');
    assert.equal(store.noteFile(cp.id, workDir, createdNoted), false);
    fs.writeFileSync(createdPlain, 'arquivo novo sem noteFile\n');

    const fin = await store.finalize(cp.id, workDir);
    assert.equal(fin.ok, true);
    assert.equal(fin.changedCount, 4);
    const byPath = Object.fromEntries(fin.changes.map((c) => [c.path, c.action]));
    assert.equal(byPath['existente.txt'], 'modified');
    assert.equal(byPath['remover.txt'], 'deleted');
    assert.equal(byPath['sub/novo.txt'], 'created');
    assert.equal(byPath['criado-direto.txt'], 'created');
    assert.equal(byPath['intocado.txt'], undefined);

    const undone = await store.undo(cp.id, workDir);
    assert.equal(undone.ok, true);
    assert.deepEqual(undone.errors, []);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'conteúdo original\n');
    assert.equal(fs.readFileSync(toDelete, 'utf8'), 'vai sumir\n');
    assert.equal(fs.readFileSync(untouched, 'utf8'), 'ninguém mexe aqui\n');
    assert.equal(fs.existsSync(createdNoted), false);
    assert.equal(fs.existsSync(path.dirname(createdNoted)), false);
    assert.equal(fs.existsSync(createdPlain), false);
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CheckpointStore noteFile ignora caminhos fora de cwd e respeita MAX_FILE_BYTES', async () => {
  const storage = makeTempDir('apo-cp-lazy-guard-store-');
  const workDir = makeTempDir('apo-cp-lazy-guard-work-');
  const outsideDir = makeTempDir('apo-cp-lazy-guard-out-');
  try {
    const outsideFile = path.join(outsideDir, 'segredo.txt');
    const traversal = path.join(workDir, '..', path.basename(outsideDir), 'segredo.txt');
    const bigFile = path.join(workDir, 'grande.bin');

    fs.writeFileSync(outsideFile, 'fora do projeto\n');
    fs.writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 64, 0x61));

    const store = new CheckpointStore(storage);
    const cp = await store.capture(workDir, { label: 'guard' });
    assert.equal(cp.isGit, false);

    // caminhos fora de cwd e traversal com ../ são ignorados
    assert.equal(store.noteFile(cp.id, workDir, outsideFile), false);
    assert.equal(store.noteFile(cp.id, workDir, traversal), false);
    assert.equal(store.noteFile(cp.id, workDir, '../escapa.txt'), false);
    assert.equal(store.noteFile(cp.id, workDir, workDir), false);
    assert.equal(store.noteFile('cp_inexistente', workDir, bigFile), false);
    assert.deepEqual(listBlobs(store, cp.id, workDir), []);

    // arquivo acima de MAX_FILE_BYTES é marcado como skipped e não gera blob
    assert.equal(store.noteFile(cp.id, workDir, bigFile), true);
    assert.equal(store.noteFile(cp.id, workDir, bigFile), false);
    assert.deepEqual(listBlobs(store, cp.id, workDir), []);

    fs.appendFileSync(bigFile, 'extra');
    const fin = await store.finalize(cp.id, workDir);
    assert.equal(fin.ok, true);
    assert.equal(fin.changedCount, 0);
    assert.deepEqual(fin.reviewOnly, [{ path: 'grande.bin', action: 'modified', canUndo: false }]);
    const large = store.review(cp.id, workDir, 'grande.bin');
    assert.equal(large.before.state, 'unavailable');
    assert.equal(large.after.current, true);
    assert.equal(large.after.buf.length, 2 * 1024 * 1024 + 69);
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CheckpointStore sem git detecta alteração sem noteFile e undo desfaz o possível', async () => {
  const storage = makeTempDir('apo-cp-lazy-term-store-');
  const workDir = makeTempDir('apo-cp-lazy-term-work-');
  try {
    const notedFile = path.join(workDir, 'anotado.txt');
    const termFile = path.join(workDir, 'terminal.txt');
    const createdFile = path.join(workDir, 'novo.txt');

    fs.writeFileSync(notedFile, 'antes anotado\n');
    fs.writeFileSync(termFile, 'antes terminal\n');

    const store = new CheckpointStore(storage);
    const cp = await store.capture(workDir, { label: 'misto' });

    assert.equal(store.noteFile(cp.id, workDir, notedFile), true);
    fs.writeFileSync(notedFile, 'depois anotado\n');
    fs.writeFileSync(createdFile, 'criado no turno\n');

    // altera sem passar por noteFile (ex.: comando de terminal)
    fs.writeFileSync(termFile, 'depois terminal com tamanho diferente\n');
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(termFile, future, future);

    const fin = await store.finalize(cp.id, workDir);
    assert.equal(fin.ok, true);
    assert.equal(fin.changedCount, 3);
    const byPath = Object.fromEntries(fin.changes.map((c) => [c.path, c.action]));
    assert.equal(byPath['anotado.txt'], 'modified');
    assert.equal(byPath['terminal.txt'], 'modified');
    assert.equal(byPath['novo.txt'], 'created');

    const undone = await store.undo(cp.id, workDir);
    assert.equal(undone.ok, false);
    assert.deepEqual(undone.restored, ['anotado.txt']);
    assert.deepEqual(undone.removed, ['novo.txt']);
    assert.equal(undone.errors.length, 1);
    assert.match(undone.errors[0], /terminal\.txt/);
    assert.equal(fs.readFileSync(notedFile, 'utf8'), 'antes anotado\n');
    assert.equal(fs.existsSync(createdFile), false);
    assert.equal(fs.readFileSync(termFile, 'utf8'), 'depois terminal com tamanho diferente\n');
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('CheckpointStore mantém compatibilidade de undo com checkpoint salvo no formato antigo', async () => {
  const storage = makeTempDir('apo-cp-lazy-compat-store-');
  const workDir = makeTempDir('apo-cp-lazy-compat-work-');
  try {
    const existing = path.join(workDir, 'legado.txt');
    const created = path.join(workDir, 'extra.txt');
    fs.writeFileSync(existing, 'conteúdo modificado\n');
    fs.writeFileSync(created, 'arquivo criado no turno antigo\n');

    const legacyId = 'cp_legado_001';
    const legacyDir = path.join(storage, 'checkpoints', legacyId);
    const blobsDir = path.join(legacyDir, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true });
    fs.writeFileSync(path.join(blobsDir, 'blob_legado'), 'conteúdo original legado\n');
    fs.writeFileSync(
      path.join(legacyDir, 'meta.json'),
      JSON.stringify(
        {
          id: legacyId,
          cwd: workDir,
          isGit: false,
          created: Date.now() - 5000,
          finalized: true,
          finalizedAt: Date.now() - 4000,
          meta: { label: 'antigo' },
          changes: [
            { path: 'legado.txt', existed: true, blob: 'blob_legado', action: 'modified' },
            { path: 'extra.txt', existed: false, blob: null, action: 'created' },
          ],
        },
        null,
        2,
      ),
    );

    const store = new CheckpointStore(storage);
    const undone = await store.undo(legacyId, workDir);
    assert.equal(undone.ok, true);
    assert.deepEqual(undone.errors, []);
    assert.deepEqual(undone.restored, ['legado.txt']);
    assert.deepEqual(undone.removed, ['extra.txt']);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'conteúdo original legado\n');
    assert.equal(fs.existsSync(created), false);
  } finally {
    fs.rmSync(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
