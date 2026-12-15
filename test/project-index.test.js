'use strict';
// Índice interno do projeto: partes puras aqui; os cenários com SQLite rodam no runtime que tem
// node:sqlite (Node 22.13+ ou o Electron da IDE montada), em test/fixtures/project-index-sqlite.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { excluded, globToRegExp } = require('../lib/project-index/files');
const { chunkText, maskSecrets, symbolsOf } = require('../lib/project-index/chunker');
const os = require('node:os');
const { dataDir, endpoint, inside, profileId, profileDir, ensureProfileDir } = require('../lib/project-index/paths');
const { ProjectIndexManager, formatContextNote, worthSearching, relevantHit, relevantHits } = require('../lib/project-index/manager');
const { IndexClient } = require('../lib/project-index/client');
const { termsIn } = require('../lib/project-index/indexer');
const { queryTerms, exactNames } = require('../lib/project-index/store');
const { UnigramTokenizer } = require('../lib/project-index/tokenizer');
const { searchSkills } = require('../knowledge');

const ROOT = path.join(__dirname, '..');

test('o índice ignora uma abertura pendente se a sessão encerrou', async () => {
  const manager = Object.create(ProjectIndexManager.prototype);
  let resolveOpen;
  const requests = [];
  Object.assign(manager, {
    started: true, enabled: () => true, roots: () => ['/repo-a', '/repo-b'], exclude: () => [],
    statuses: new Map(), timers: new Map(), disposables: [],
    client: {
      call(method, params) {
        requests.push(params.root);
        return new Promise(resolve => { resolveOpen = resolve; });
      },
      dispose() {},
    },
  });
  const opening = manager.openAll();
  manager.dispose();
  resolveOpen({ state: 'pronto' });
  await opening;
  assert.deepEqual(requests, ['/repo-a']);
  assert.equal(manager.statuses.size, 0);
  assert.equal(manager.poll, undefined);
});

test('o cliente encerrado durante a descoberta não inicia outro worker', async () => {
  const client = new IndexClient({ dataDir: os.tmpdir() });
  let resolveDiscovery;
  client.tryInfo = () => new Promise(resolve => { resolveDiscovery = resolve; });
  client.startWorker = () => assert.fail('o worker iniciou após o encerramento');
  const connecting = client.connect();
  client.dispose();
  resolveDiscovery(false);
  await assert.rejects(connecting, /cliente do índice encerrado/);
});

test('índice: dependências, gerados, binários e credenciais ficam fora', () => {
  for (const p of ['node_modules/x/a.js', 'dist/app.js', '.env', '.env.production', 'config/secrets.yml', 'keys/server.pem', 'id_rsa',
    'app/google-services.json', 'a.min.js', 'package-lock.json', 'logo.png', 'model.onnx', 'build.log', 'index-runtime/model/tokenizer.json']) {
    assert.equal(excluded(p), true, p);
  }
  for (const p of ['src/a.js', 'README.md', 'bin/cli.js', 'db/schema.sql', 'docs/guia.md', '.github/workflows/ci.yml']) {
    assert.equal(excluded(p), false, p);
  }
  assert.equal(excluded('gen/a.generated.ts', [globToRegExp('**/*.generated.ts')]), true);
  assert.equal(excluded('docs/x/y.md', [globToRegExp('docs/**')]), true);
  assert.equal(excluded('src/docs.md', [globToRegExp('docs/**')]), false);
});

test('índice: trechos com linhas, símbolos, rotas e segredos mascarados', () => {
  const lines = Array.from({ length: 130 }, (_, i) => (i % 25 === 0 ? `function bloco${i}() {` : `  linha(${i});`));
  const chunks = chunkText(lines.join('\n'));
  assert.ok(chunks.length >= 3);
  assert.equal(chunks[0].start, 1);
  assert.equal(chunks.at(-1).end, 130);
  for (let i = 1; i < chunks.length; i++) assert.equal(chunks[i].start, chunks[i - 1].end + 1);
  assert.ok(chunks.some(c => c.symbols.includes('bloco25')));
  assert.deepEqual(symbolsOf("router.post('/api/pedidos', h)\nCREATE UNIQUE INDEX users_email_idx ON users (email);"), ['users_email_idx', 'users', '/api/pedidos']);
  const masked = maskSecrets('token = "ghp_abcdefghijklmnopqrstuvwxyz0123"\nkey: AKIAABCDEFGHIJKLMNOP\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nfim');
  assert.doesNotMatch(masked, /ghp_|AKIA|abc/);
  assert.equal(masked.split('\n').length, 6);
});

test('índice: termos e nomes exatos do pedido', () => {
  assert.deepEqual(queryTerms('O índice da tabela users cobre a busca?'), ['indice', 'tabela', 'users', 'cobre', 'busca']);
  assert.deepEqual(exactNames('onde `relevantSkills` chama skill_load e ApotheosysProvider.tryGate na rota /api/v1/users?'), ['relevantSkills', 'skill_load', 'tryGate', '/api/v1/users']);
  assert.equal(worthSearching('continua'), false);
  assert.equal(worthSearching('quanto é 1+1?'), false);
  assert.equal(worthSearching('corrige o loginWithGoogle'), true);
  assert.equal(worthSearching('como funciona a autenticação do painel?'), true);
});

test('índice: nota do turno respeita o orçamento e diz para abrir o arquivo atual', () => {
  const hit = (n) => ({ path: `src/f${n}.js`, startLine: 10, endLine: 17, via: ['texto'], text: 'x'.repeat(380) });
  const note = formatContextNote({ results: [1, 2, 3, 4, 5, 6, 7, 8].map(hit) });
  assert.ok(note.text.length <= 2400);
  assert.ok(note.hits >= 3 && note.hits < 8);
  assert.match(note.text, /abra o arquivo atual antes de editar/);
  assert.match(note.text, /src\/f1\.js:10-17 \(texto\)/);
  assert.equal(formatContextNote({ results: [] }), null);
  assert.equal(formatContextNote(null), null);
});

test('uma integração nomeada exige que o trecho ou caminho mencione o serviço', () => {
  const unrelated = { path: 'docs/cofre.md', text: 'Configure a chave da API', matched: 3, terms: 4, coverage: 0.75, via: ['texto', 'semântica'] };
  const actual = { ...unrelated, path: 'src/stripeClient.js' };
  const result = { semantic: true, results: [unrelated, actual] };
  const query = 'Onde fica a integração com o Stripe no checkout e como eu configuro a chave da API dele?';
  assert.deepEqual(relevantHits(result, undefined, query).results, [actual]);
  assert.deepEqual(relevantHits(result, undefined, 'Como configuro a chave da API?').results, [unrelated, actual]);
});

test('the turn index selects the closest workspace and rejects unrelated paths', () => {
  const parent = path.resolve('project');
  const nested = path.join(parent, 'nested');
  const manager = { roots: () => [parent, nested] };
  const rootFor = cwd => ProjectIndexManager.prototype.rootFor.call(manager, cwd);
  assert.equal(rootFor(path.join(nested, 'src')), nested);
  assert.equal(rootFor(path.join(parent, 'src')), parent);
  assert.equal(rootFor(path.resolve('project-other')), undefined);
});

test('índice: pasta de dados própria por sistema e canal local sem rede', () => {
  assert.equal(dataDir({ LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' }, 'win32', 'C:\\Users\\a'), path.join('C:\\Users\\a\\AppData\\Local', 'Apotheosys', 'project-index'));
  assert.equal(dataDir({}, 'linux', '/home/a'), path.join('/home/a', '.cache', 'apotheosys', 'project-index'));
  assert.equal(dataDir({ XDG_CACHE_HOME: '/x/cache' }, 'linux', '/home/a'), path.join('/x/cache', 'apotheosys', 'project-index'));
  assert.equal(dataDir({ APOTHEOSYS_INDEX_DIR: '/tmp/i' }, 'linux'), path.resolve('/tmp/i'));
  assert.match(endpoint('C:\\dados', 'win32'), /^\\\\\.\\pipe\\apotheosys-index-[0-9a-f]{16}$/);
  assert.equal(endpoint('/home/a/.cache/apotheosys/project-index', 'linux'), path.join('/home/a/.cache/apotheosys/project-index', 'worker.sock'));
  assert.equal(inside('/a/b', '/a/b/c'), true);
  assert.equal(inside('/a/b', '/a/bc'), false);
  assert.equal(inside('/a/b', '/a'), false);
});

test('índice: cada perfil da IDE tem pasta, worker e canal próprios', () => {
  const root = path.resolve('/cache/project-index');
  const a = { storage: '/u/.apotheosys/User/globalStorage/x', id: 'perfil-a' };
  const b = { storage: '/u/.apotheosys/User/globalStorage/x', id: 'perfil-b' };
  const c = { storage: '/outro/User/globalStorage/x', id: 'perfil-a' };
  assert.match(profileId(a), /^[0-9a-f]{16}$/);
  assert.equal(profileId(a), profileId({ ...a }));
  assert.notEqual(profileId(a), profileId(b));
  assert.notEqual(profileId(a), profileId(c));
  assert.equal(path.dirname(profileDir(root, a)), path.join(root, 'profiles'));
  assert.notEqual(endpoint(profileDir(root, a), 'win32'), endpoint(profileDir(root, b), 'win32'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-profile-'));
  try {
    const dir = ensureProfileDir(tmp, a);
    assert.ok(fs.existsSync(path.join(tmp, '.apotheosys-index')), 'a raiz precisa da marca para a remoção');
    assert.ok(fs.existsSync(path.join(dir, '.apotheosys-index')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8')).storage, path.resolve(a.storage));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  // socket Unix com caminho longo demais vai para a pasta de runtime do usuário
  const deep = '/home/a/' + 'x'.repeat(90) + '/project-index/profiles/0123456789abcdef';
  assert.equal(endpoint(deep, 'linux').startsWith(deep), false);
  assert.match(endpoint(deep, 'linux'), /apotheosys-index-[0-9a-f]{16}\.sock$/);
});

test('índice: a nota do turno leva só trechos com relação clara com o pedido', () => {
  const hit = (extra) => ({ path: 'a.js', startLine: 1, endLine: 2, text: 'x', via: ['texto'], similarity: 0, matched: 0, terms: 4, coverage: 0, ...extra });
  assert.equal(relevantHit(hit({ via: ['símbolo'] })), true);
  assert.equal(relevantHit(hit({ via: ['caminho', 'texto'] })), true);
  // semelhança alta sozinha não basta: o e5 dá 0,88 para pedidos sem nada no projeto
  assert.equal(relevantHit(hit({ via: ['semântica'], similarity: 0.9 })), false);
  assert.equal(relevantHit(hit({ via: ['texto', 'semântica'], similarity: 0.86, matched: 2, coverage: 0.5 })), true);
  // boa parte dos termos sem a confirmação semântica: só passa com quase todos
  assert.equal(relevantHit(hit({ matched: 3, coverage: 0.6, terms: 5 })), false);
  assert.equal(relevantHit(hit({ matched: 3, coverage: 0.75 })), true);
  assert.equal(relevantHit(hit({ matched: 1, coverage: 0.25 })), false);
  // pedido de um termo só: o termo no trecho basta
  assert.equal(relevantHit(hit({ matched: 1, terms: 1, coverage: 1 })), true);
  const filtered = relevantHits({ semantic: true, results: [hit({ via: ['símbolo'] }), hit({ matched: 3, coverage: 0.6, terms: 5 })] });
  assert.equal(filtered.results.length, 1);
  assert.equal(filtered.semantic, true);
  // sem semântica (modelo fora ou vetores incompletos) a cobertura de termos decide sozinha
  assert.equal(relevantHits({ semantic: false, results: [hit({ matched: 3, coverage: 0.6, terms: 5 })] }).results.length, 1);
  assert.equal(formatContextNote(relevantHits({ results: [hit({})] })), null);
  assert.equal(termsIn('A porta decide responder direto', ['porta', 'decidir', 'cache']), 2);
});

test('índice: com a nota automática desligada, o turno segue sem trechos', async () => {
  const manager = Object.create(ProjectIndexManager.prototype);
  Object.assign(manager, { started: true, enabled: () => true, autoContext: () => false });
  assert.equal(await manager.contextFor('/repo', 'onde fica o loginWithGoogle?'), null);
});

test('índice: o desinstalador e o install.sh apagam a mesma pasta, só com a marca do índice', () => {
  const apply = fs.readFileSync(path.join(ROOT, 'ide', 'scripts', 'apply-apotheosys.mjs'), 'utf8');
  // no fonte do apply as barras do Pascal aparecem escapadas (duas barras)
  assert.ok(apply.includes("{localappdata}\\\\Apotheosys\\\\project-index"));
  assert.ok(apply.includes("FileExists(Dir + '\\\\.apotheosys-index') then"));
  assert.match(apply, /IMAGENAME eq \{#ExeBasename\}\.exe/);
  // um worker por perfil: o desinstalador percorre profiles/
  assert.ok(apply.includes("FindFirst(Dir + '\\\\profiles\\\\*', FindRec)"));
  const sh = fs.readFileSync(path.join(ROOT, 'install.sh'), 'utf8');
  assert.match(sh, /apotheosys\/project-index/);
  assert.match(sh, /-f "\$index\/\.apotheosys-index"/);
  assert.match(sh, /project-index\/worker\.js/);
  assert.match(sh, /"\$index"\/profiles\/\*\//);
});

test('skills: busca por nome e descrição para o orquestrador', () => {
  const list = [
    { name: 'gemini-design', description: 'Pede ao Gemini propostas de design, layout, UI e paleta.' },
    { name: 'publicar-release', description: 'Publica uma versão nova com os instaladores.' },
    { name: 'outra', description: 'Nada a ver.' },
  ];
  assert.deepEqual(searchSkills(list, 'quero publicar a versão nova').map(s => s.name), ['publicar-release']);
  assert.deepEqual(searchSkills(list, 'melhorar o layout da tela').map(s => s.name), ['gemini-design']);
  assert.deepEqual(searchSkills(list, 'gemini-design').map(s => s.name)[0], 'gemini-design');
  assert.deepEqual(searchSkills(list, ''), []);
});

test('tokenizer do e5: especiais, prefixo de palavra e corte preservando </s>', (t) => {
  const file = path.join(ROOT, 'index-runtime', 'model', 'tokenizer.json');
  if (!fs.existsSync(file)) return t.skip('rode node scripts/index-runtime.mjs para baixar o tokenizer');
  const tok = UnigramTokenizer.fromFile(file);
  // valores conferidos com a biblioteca tokenizers (Python) para o mesmo tokenizer.json
  assert.deepEqual(tok.encode('quanto é 1+1?'), [0, 7045, 393, 179898, 32, 2]);
  assert.deepEqual(tok.encode(''), [0, 2]);
  const long = tok.encode('palavra '.repeat(1000), 64);
  assert.equal(long.length, 64);
  assert.equal(long[0], 0);
  assert.equal(long.at(-1), 2);
});

// runtime com node:sqlite: o próprio Node, um indicado em APOTHEOSYS_INDEX_RUNTIME ou o Electron da IDE
function sqliteRuntime() {
  try {
    require('node:sqlite');
    return { exe: process.execPath, env: {} };
  } catch { /* Node sem SQLite embutido */ }
  const candidates = [
    process.env.APOTHEOSYS_INDEX_RUNTIME,
    path.join(ROOT, 'ide', 'VSCode-win32-x64', 'Apotheosys.exe'),
    path.join(ROOT, 'ide', 'VSCode-linux-x64', 'apotheosys'),
  ].filter(Boolean);
  const exe = candidates.find(f => fs.existsSync(f));
  return exe ? { exe, env: { ELECTRON_RUN_AS_NODE: '1' } } : null;
}

test('índice com SQLite: arquivos, invalidação, worktrees, reconstrução e ciclo do worker', (t) => {
  const runtime = sqliteRuntime();
  if (!runtime) return t.skip('sem runtime com node:sqlite (Node 22.13+ ou a IDE montada em ide/)');
  const env = { ...process.env, ...runtime.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(runtime.exe, ['--test', path.join(__dirname, 'fixtures', 'project-index-sqlite.js')], {
    cwd: ROOT, encoding: 'utf8', env, timeout: 240000, windowsHide: true,
  });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`.slice(-6000));
  assert.match(r.stdout, /tests\s+[1-9]\d*/);
});
