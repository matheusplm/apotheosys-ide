'use strict';
// Cenários do índice que precisam de node:sqlite (Node 22.13+ ou o runtime da IDE).
// Rodado por test/project-index.test.js com o runtime certo; não é coletado direto pelo test/run.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { WorktreeIndex } = require('../../lib/project-index/indexer');
const { IndexStore, dbFile } = require('../../lib/project-index/store');
const { IndexClient, readInfo } = require('../../lib/project-index/client');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// objetos do .git são somente leitura no Windows: libera a escrita antes de apagar
function removeTree(dir) {
  const walk = (p) => {
    let st;
    try { st = fs.lstatSync(p); } catch { return; }
    try { fs.chmodSync(p, 0o777); } catch { /* sem permissão */ }
    if (st.isDirectory()) for (const name of fs.readdirSync(p)) walk(path.join(p, name));
  };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { encoding: 'utf8', windowsHide: true });
}

function write(root, rel, text) {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  // garante mtime diferente mesmo em sistemas de arquivos com resolução grosseira
  const later = new Date(Date.now() + Math.floor(Math.random() * 100000) + 2000);
  fs.utimesSync(file, later, later);
}

function makeRepo() {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'apo-index-')));
  const root = path.join(base, 'main');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'src/auth.js', [
    "'use strict';",
    'function loginWithGoogle(user) {',
    '  return oauth.start(user.email);',
    '}',
    "app.get('/api/login', (req, res) => res.send(loginWithGoogle(req.user)));",
    'module.exports = { loginWithGoogle };',
  ].join('\n'));
  write(root, 'db/schema.sql', 'CREATE TABLE users (id int, email text);\nCREATE UNIQUE INDEX users_email_idx ON users (email);\n');
  write(root, 'docs/guia.md', '# Instalação\n\nComo configurar o pagamento com cartão de crédito no checkout.\n');
  write(root, '.env', 'API_KEY=supersecretvalue123\n');
  write(root, 'node_modules/lib/index.js', 'function dependencyCode() {}\n');
  write(root, 'notes.txt', 'arquivo não rastreado com palavraexclusiva\n');
  git(root, 'add', 'src', 'db', 'docs');
  git(root, 'add', '-f', '.env', 'node_modules/lib/index.js');
  git(root, 'commit', '-qm', 'inicial');
  return { base, root };
}

// embedder falso e determinístico: conta o que precisou gerar
function fakeEmbedder() {
  const calls = [];
  return {
    model: 'fake:1',
    calls,
    available: () => true,
    ready: () => true,
    load: async () => {},
    async embed(texts, kind) {
      calls.push({ kind, n: texts.length });
      return texts.map(t => {
        const v = new Float32Array(8);
        for (const w of t.toLowerCase().match(/[a-z]+/g) || []) v[w.length % 8] += 1;
        const norm = Math.hypot(...v) || 1;
        return v.map(x => x / norm);
      });
    },
  };
}

async function openIndex(root, dataDir, embedder = null) {
  return new WorktreeIndex({ root, dataDir, embedder, log: () => {} }).open();
}

const paths = (r) => r.results.map(x => x.path);

test('índice: só arquivos rastreados e permitidos; acha símbolo, rota, índice SQL e texto em português', async () => {
  const { base, root } = makeRepo();
  const data = path.join(base, 'data');
  const idx = await openIndex(root, data);
  try {
    await idx.reconcile();
    const st = idx.status();
    assert.equal(st.files, 3, JSON.stringify(st));
    assert.deepEqual(paths(await idx.search('loginWithGoogle')).slice(0, 1), ['src/auth.js']);
    assert.ok(paths(await idx.search('rota /api/login')).includes('src/auth.js'));
    assert.deepEqual(paths(await idx.search('o índice users_email_idx cobre a busca por e-mail?')).slice(0, 1), ['db/schema.sql']);
    assert.deepEqual(paths(await idx.search('pagamento no checkout')).slice(0, 1), ['docs/guia.md']);
    assert.deepEqual(paths(await idx.search('supersecretvalue123 API_KEY')), []);
    assert.deepEqual(paths(await idx.search('dependencyCode')), []);
    assert.deepEqual(paths(await idx.search('palavraexclusiva')), []);
    const hit = (await idx.search('loginWithGoogle')).results[0];
    assert.ok(hit.startLine >= 1 && hit.endLine >= hit.startLine);
    assert.match(hit.text, /loginWithGoogle/);
    const r = await idx.search('loginWithGoogle');
    assert.equal(r.worktree, root);
    assert.ok(r.project.endsWith('.git'));
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('índice: edição, renome, exclusão, troca de branch e reinício atualizam os resultados', async () => {
  const { base, root } = makeRepo();
  const data = path.join(base, 'data');
  let idx = await openIndex(root, data);
  try {
    await idx.reconcile();
    // edição
    write(root, 'src/auth.js', 'function loginWithApple(user) {\n  return apple.start(user);\n}\n');
    assert.equal(await idx.reconcile(), 1);
    assert.deepEqual(paths(await idx.search('loginWithGoogle')).filter(p => p === 'src/auth.js'), []);
    assert.deepEqual(paths(await idx.search('loginWithApple')).slice(0, 1), ['src/auth.js']);
    // renome
    git(root, 'add', '-A', 'src');
    git(root, 'commit', '-qm', 'apple');
    git(root, 'mv', 'src/auth.js', 'src/apple-auth.js');
    await idx.reconcile();
    assert.deepEqual(paths(await idx.search('loginWithApple')).slice(0, 1), ['src/apple-auth.js']);
    // exclusão
    git(root, 'rm', '-q', 'docs/guia.md');
    await idx.reconcile();
    assert.deepEqual(paths(await idx.search('pagamento checkout')), []);
    git(root, 'commit', '-qm', 'renome e exclusão');
    // troca de branch
    git(root, 'checkout', '-q', '-b', 'outra');
    write(root, 'src/apple-auth.js', 'function loginWithMicrosoft() {}\n');
    git(root, 'commit', '-qam', 'microsoft');
    await idx.reconcile();
    assert.deepEqual(paths(await idx.search('loginWithMicrosoft')).slice(0, 1), ['src/apple-auth.js']);
    git(root, 'checkout', '-q', 'main');
    await idx.reconcile();
    assert.deepEqual(paths(await idx.search('loginWithMicrosoft')), []);
    assert.deepEqual(paths(await idx.search('loginWithApple')).slice(0, 1), ['src/apple-auth.js']);
    // reinício: o banco continua válido e nada precisa ser reprocessado
    idx.close();
    idx = await openIndex(root, data);
    assert.deepEqual(paths(await idx.search('loginWithApple')).slice(0, 1), ['src/apple-auth.js']);
    assert.equal(await idx.reconcile(), 0);
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('índice: árvore principal e worktree ficam separados', async () => {
  const { base, root } = makeRepo();
  const data = path.join(base, 'data');
  const wt = path.join(base, 'wt');
  git(root, 'worktree', 'add', '-q', '-b', 'feature', wt);
  write(wt, 'src/feature.js', 'function onlyInWorktree() {}\n');
  git(wt, 'add', 'src/feature.js');
  git(wt, 'commit', '-qm', 'feature');
  const main = await openIndex(root, data);
  const side = await openIndex(wt, data);
  try {
    await main.reconcile();
    await side.reconcile();
    assert.notEqual(main.store.file, side.store.file);
    assert.equal(main.project, side.project);
    assert.deepEqual(paths(await main.search('onlyInWorktree')), []);
    const found = await side.search('onlyInWorktree');
    assert.deepEqual(paths(found).slice(0, 1), ['src/feature.js']);
    assert.equal(found.worktree, fs.realpathSync.native(wt));
  } finally {
    main.close();
    side.close();
    removeTree(base);
  }
});

test('índice: vetores só para trechos novos ou alterados, e reaproveitados em renome', async () => {
  const { base, root } = makeRepo();
  const data = path.join(base, 'data');
  const embedder = fakeEmbedder();
  const idx = await openIndex(root, data, embedder);
  try {
    await idx.reconcile();
    const first = await idx.embedPending();
    assert.equal(first, idx.status().hashes);
    assert.equal(await idx.embedPending(), 0);
    write(root, 'db/schema.sql', 'CREATE TABLE orders (id int);\n');
    await idx.reconcile();
    assert.equal(await idx.embedPending(), 1);
    git(root, 'mv', 'docs/guia.md', 'docs/manual.md');
    await idx.reconcile();
    assert.equal(await idx.embedPending(), 0);
    const r = await idx.search('pagamento cartão');
    assert.equal(r.semantic, true);
    assert.ok(r.results.some(x => x.path === 'docs/manual.md'));
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('índice: formato antigo e banco corrompido são reconstruídos', async () => {
  const { base, root } = makeRepo();
  const data = path.join(base, 'data');
  let idx = await openIndex(root, data);
  try {
    await idx.reconcile();
    idx.store.setMeta('schema', '1');
    idx.close();
    idx = await openIndex(root, data);
    assert.equal(idx.status().files, 0);
    assert.equal(await idx.reconcile(), 3);
    const file = idx.store.file;
    idx.close();
    for (const f of [file + '-wal', file + '-shm']) fs.rmSync(f, { force: true });
    fs.writeFileSync(file, 'isto não é um banco sqlite'.repeat(200));
    idx = await openIndex(root, data);
    assert.equal(await idx.reconcile(), 3);
    assert.deepEqual(paths(await idx.search('loginWithGoogle')).slice(0, 1), ['src/auth.js']);
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('índice: link que sai do worktree não é lido', async (t) => {
  const { base, root } = makeRepo();
  const outside = path.join(base, 'fora.js');
  fs.writeFileSync(outside, 'function segredoDeFora() {}\n');
  try {
    fs.symlinkSync(outside, path.join(root, 'src', 'link.js'));
  } catch {
    removeTree(base);
    return t.skip('sem permissão para criar link simbólico');
  }
  git(root, '-c', 'core.symlinks=true', 'add', 'src/link.js');
  const idx = await openIndex(root, path.join(base, 'data'));
  try {
    await idx.reconcile();
    assert.deepEqual(paths(await idx.search('segredoDeFora')), []);
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('o índice rejeita arquivos rastreados sob uma pasta redirecionada para fora', async () => {
  const { base, root } = makeRepo();
  const tracked = path.join(root, 'redirected');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(tracked);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(tracked, 'index.js'), 'function arquivoRastreado() {}\n');
  git(root, 'add', 'redirected/index.js');
  fs.rmSync(path.join(tracked, 'index.js'));
  fs.rmdirSync(tracked);
  fs.writeFileSync(path.join(outside, 'index.js'), 'function segredoDaPastaExterna() {}\n');
  fs.symlinkSync(outside, tracked, process.platform === 'win32' ? 'junction' : 'dir');
  const idx = await openIndex(root, path.join(base, 'data'));
  try {
    await idx.reconcile();
    assert.equal(idx.store.files().has('redirected/index.js'), false);
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('worker: compartilhado entre clientes, recusa token errado, sobrevive a fechamento abrupto e sai sem clientes', async () => {
  const { base, root } = makeRepo();
  const data = path.join(base, 'data');
  process.env.APOTHEOSYS_INDEX_IDLE_EXIT_MS = '600';
  const opts = { dataDir: data, execPath: process.execPath };
  const a = new IndexClient(opts);
  const b = new IndexClient(opts);
  try {
    // dois clientes ao mesmo tempo sem worker: só um worker fica
    await Promise.all([a.connect(), b.connect()]);
    assert.equal(a.worker.pid, b.worker.pid);
    const pid = a.worker.pid;
    await a.call('open', { root });
    let st;
    for (let i = 0; i < 100; i++) {
      st = await a.call('status', { root });
      if (st.state === 'pronto' && !st.queued) break;
      await sleep(100);
    }
    assert.equal(st.state, 'pronto', JSON.stringify(st));
    const found = await b.call('search', { root, query: 'loginWithGoogle' });
    assert.equal(found.results[0].path, 'src/auth.js');

    // conexão sem o token certo é derrubada
    const info = readInfo(data);
    const rogue = await new Promise((resolve) => {
      const s = net.connect(info.endpoint, () => s.write(JSON.stringify({ id: 1, method: 'hello', params: { token: 'x'.repeat(64) } }) + '\n'));
      let got = '';
      s.on('data', d => { got += d; });
      s.on('close', () => resolve(got));
      s.on('error', () => resolve(got));
    });
    assert.equal(rogue, '');

    // fechamento abrupto: outro worker assume no próximo uso e o índice continua lá
    process.kill(pid, 'SIGKILL');
    await sleep(300);
    const again = await a.call('open', { root });
    assert.notEqual(a.worker.pid, pid);
    assert.ok(['abrindo', 'pronto', 'indexando'].includes(again.state));
    for (let i = 0; i < 100; i++) {
      const s = await a.call('status', { root });
      if (s.state === 'pronto' && !s.queued) break;
      await sleep(100);
    }
    assert.equal((await a.call('search', { root, query: 'loginWithGoogle' })).results[0].path, 'src/auth.js');

    // sem clientes, o worker encerra e apaga o worker.json
    const second = a.worker.pid;
    a.dispose();
    b.dispose();
    let alive = true;
    for (let i = 0; i < 60 && alive; i++) {
      await sleep(100);
      try { process.kill(second, 0); } catch { alive = false; }
    }
    assert.equal(alive, false, 'worker continuou rodando sem clientes');
    assert.equal(readInfo(data), null);
  } finally {
    a.dispose();
    b.dispose();
    await sleep(200);
    removeTree(base);
  }
});

test('store: cada worktree tem um arquivo próprio', () => {
  assert.notEqual(dbFile('/d', '/repo/main'), dbFile('/d', '/repo/wt'));
  assert.ok(IndexStore);
});

test('índice: com o modelo ainda descarregado, a busca sai só com texto e o carregamento começa', async () => {
  const { base, root } = makeRepo();
  const embedder = fakeEmbedder();
  let loaded = false;
  embedder.ready = () => loaded;
  embedder.load = async () => { loaded = true; };
  const idx = await openIndex(root, path.join(base, 'data'), embedder);
  try {
    await idx.reconcile();
    loaded = true;
    await idx.embedPending();
    loaded = false;
    const before = embedder.calls.length;
    const r = await idx.search('loginWithGoogle');
    assert.equal(r.semantic, false);
    assert.equal(r.results[0].path, 'src/auth.js');
    assert.equal(embedder.calls.length, before);
    assert.equal(loaded, true);
    assert.equal((await idx.search('loginWithGoogle')).semantic, true);
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('worker por perfil: janelas do mesmo perfil dividem o worker; perfis com exclusões diferentes não se misturam', async () => {
  const { base, root } = makeRepo();
  const { profileDir, ensureProfileDir } = require('../../lib/project-index/paths');
  const cache = path.join(base, 'cache');
  const perfilA = { storage: path.join(base, 'ide-a', 'User', 'globalStorage'), id: 'a' };
  const perfilB = { storage: path.join(base, 'ide-b', 'User', 'globalStorage'), id: 'b' };
  process.env.APOTHEOSYS_INDEX_IDLE_EXIT_MS = '600';
  const dirA = ensureProfileDir(cache, perfilA);
  const dirB = ensureProfileDir(cache, perfilB);
  assert.equal(dirA, profileDir(cache, perfilA));
  const janela1 = new IndexClient({ dataDir: dirA, execPath: process.execPath });
  const janela2 = new IndexClient({ dataDir: dirA, execPath: process.execPath });
  const outro = new IndexClient({ dataDir: dirB, execPath: process.execPath });
  const ready = async (client) => {
    for (let i = 0; i < 100; i++) {
      const s = await client.call('status', { root });
      if (s.state === 'pronto' && !s.queued) return s;
      await sleep(100);
    }
    throw new Error('índice não ficou pronto');
  };
  try {
    await Promise.all([janela1.connect(), janela2.connect(), outro.connect()]);
    assert.equal(janela1.worker.pid, janela2.worker.pid, 'o mesmo perfil divide o worker');
    assert.notEqual(janela1.worker.pid, outro.worker.pid, 'cada perfil tem o seu worker');
    // o perfil A ignora docs/, o B não
    await janela1.call('open', { root, exclude: ['docs/**'] });
    await outro.call('open', { root, exclude: [] });
    await ready(janela1);
    await ready(outro);
    assert.deepEqual(paths(await janela2.call('search', { root, query: 'pagamento no checkout' })), []);
    assert.deepEqual(paths(await outro.call('search', { root, query: 'pagamento no checkout' })).slice(0, 1), ['docs/guia.md']);
    // a segunda janela do perfil A abre com a mesma exclusão: nada muda para o B
    await janela2.call('open', { root, exclude: ['docs/**'] });
    await ready(outro);
    assert.deepEqual(paths(await outro.call('search', { root, query: 'pagamento no checkout' })).slice(0, 1), ['docs/guia.md']);
    assert.ok(fs.readdirSync(path.join(dirA, 'indexes')).length >= 1);
    assert.ok(fs.readdirSync(path.join(dirB, 'indexes')).length >= 1);
  } finally {
    janela1.dispose();
    janela2.dispose();
    outro.dispose();
    await sleep(1500);
    removeTree(base);
  }
});

test('worker: perfil cuja pasta da IDE sumiu é apagado; os outros ficam', async () => {
  const { base, root } = makeRepo();
  const { ensureProfileDir } = require('../../lib/project-index/paths');
  const cache = path.join(base, 'cache');
  const vivo = { storage: path.join(base, 'ide', 'User', 'globalStorage'), id: 'vivo' };
  fs.mkdirSync(vivo.storage, { recursive: true });
  const outroVivo = ensureProfileDir(cache, { storage: vivo.storage, id: 'outro' });
  const apagado = ensureProfileDir(cache, { storage: path.join(base, 'removida', 'User', 'globalStorage'), id: 'x' });
  const semMarca = path.join(cache, 'profiles', 'pasta-estranha');
  fs.mkdirSync(semMarca, { recursive: true });
  fs.writeFileSync(path.join(semMarca, 'profile.json'), JSON.stringify({ storage: path.join(base, 'nao-existe') }));
  process.env.APOTHEOSYS_INDEX_IDLE_EXIT_MS = '600';
  process.env.APOTHEOSYS_INDEX_SWEEP_MS = '200';
  const client = new IndexClient({ dataDir: ensureProfileDir(cache, vivo), execPath: process.execPath });
  try {
    await client.call('open', { root });
    for (let i = 0; i < 40 && fs.existsSync(apagado); i++) await sleep(100);
    assert.equal(fs.existsSync(apagado), false, 'perfil sem a pasta da IDE continuou');
    assert.equal(fs.existsSync(outroVivo), true);
    assert.equal(fs.existsSync(semMarca), true, 'pasta sem a marca do índice não pode ser apagada');
  } finally {
    delete process.env.APOTHEOSYS_INDEX_SWEEP_MS;
    client.dispose();
    await sleep(1500);
    removeTree(base);
  }
});

test('vetores: arquivos abertos e achados em buscas primeiro, histórico e dados por último; pausa maior com a IDE em uso', async () => {
  const { base, root } = makeRepo();
  write(root, 'CHANGELOG.md', '# 1.0\n\n- primeira versão com login\n');
  write(root, 'test/fixtures/dados.js', 'module.exports = { usuarios: [] };\n');
  write(root, 'src/carrinho.js', 'function somarCarrinho(itens) {\n  return itens.length;\n}\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'mais arquivos');
  const embedder = fakeEmbedder();
  const idx = await openIndex(root, path.join(base, 'data'), embedder);
  try {
    await idx.reconcile();
    idx.prioritize(['src/carrinho.js']);
    idx.prioritize(['db/schema.sql']);
    const order = [];
    const rests = [];
    let active = false;
    await idx.embedPending(null, {
      batch: 1,
      rest: () => { rests.push(active ? 'devagar' : 'normal'); return 0; },
      onBatch: (items) => { order.push(...items.map(i => i.path)); active = order.length >= 3; },
    });
    assert.deepEqual(order.slice(0, 2), ['db/schema.sql', 'src/carrinho.js'], order.join(', '));
    assert.deepEqual(order.slice(-2).sort(), ['CHANGELOG.md', 'test/fixtures/dados.js']);
    assert.equal(rests[0], 'normal');
    assert.equal(rests.at(-1), 'devagar');
    assert.equal(idx.store.pendingCount(embedder.model), 0);
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('busca: a semântica só entra com quase todos os trechos vetorizados', async () => {
  const { base, root } = makeRepo();
  for (let i = 0; i < 8; i++) write(root, `src/m${i}.js`, `function modulo${i}() { return ${i}; }\n`);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'módulos');
  const embedder = fakeEmbedder();
  const idx = await openIndex(root, path.join(base, 'data'), embedder);
  try {
    await idx.reconcile();
    await idx.embedPending(null, { batch: 1, rest: 0, shouldYield: () => true });
    const partial = await idx.search('pagamento checkout');
    assert.equal(partial.semantic, false);
    assert.ok(partial.vectorCoverage > 0 && partial.vectorCoverage < 0.9);
    await idx.embedPending();
    const full = await idx.search('pagamento checkout');
    assert.equal(full.semantic, true);
    assert.equal(full.vectorCoverage, 1);
  } finally {
    idx.close();
    removeTree(base);
  }
});

test('vetores: prioridade nova no meio da geração muda o próximo lote', async () => {
  const { base, root } = makeRepo();
  for (let i = 0; i < 6; i++) write(root, `src/m${i}.js`, `function modulo${i}() { return ${i}; }\n`);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'módulos');
  const embedder = fakeEmbedder();
  const idx = await openIndex(root, path.join(base, 'data'), embedder);
  try {
    await idx.reconcile();
    const order = [];
    let target = null;
    await idx.embedPending(null, {
      batch: 1, rest: 0,
      onBatch: (items) => {
        order.push(...items.map(i => i.path));
        if (order.length === 1) {
          target = ['docs/guia.md', 'db/schema.sql'].find(p => p !== order[0]);
          idx.prioritize([target]);
        }
      },
    });
    assert.equal(order[1], target, order.join(', '));
  } finally {
    idx.close();
    removeTree(base);
  }
});
