'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildRepoMap, formatRepoMap, clearRepoMapCache, planVerification, verificationRoots } = require('../repo-map');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'apo-repomap-'));
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

test('buildRepoMap e formatRepoMap em projeto Node/TS com pnpm', () => {
  const dir = makeTempDir();
  try {
    writeJson(path.join(dir, 'package.json'), {
      name: 'demo-ts-app',
      devDependencies: { typescript: '^5.5.0' },
      scripts: {
        test: 'node --test',
        lint: 'eslint .',
        build: 'tsc',
        typecheck: 'tsc --noEmit',
      },
    });
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.ts'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(dir, 'test', 'index.test.ts'), 'export const tested = true;\n');
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', `f${i}.js`), 'module.exports = 1;\n');
    }

    const map = buildRepoMap(dir, { force: true });
    assert.equal(map.name, 'demo-ts-app');
    assert.equal(map.packageManager, 'pnpm');
    assert.ok(map.stack.includes('TypeScript'));
    assert.ok(map.stack.includes('Node'));
    assert.deepEqual(map.topDirs, ['src', 'test']);
    assert.equal(map.scripts.test, 'pnpm test');
    assert.equal(map.scripts.lint, 'pnpm run lint');
    assert.equal(map.scripts.build, 'pnpm run build');
    assert.equal(map.scripts.typecheck, 'pnpm run typecheck');
    assert.equal(map.sizeTier, 'small');
    assert.equal(map.isGit, false);

    const formatted = formatRepoMap(map);
    assert.match(formatted, /Projeto: demo-ts-app \(small,/);
    assert.match(formatted, /Stack: TypeScript, Node/);
    assert.match(formatted, /Gerenciador: pnpm/);
    assert.match(formatted, /Pastas: src, test/);
    assert.match(formatted, /test: `pnpm test`/);
    assert.match(formatted, /lint: `pnpm run lint`/);
    assert.match(formatted, /build: `pnpm run build`/);
    assert.match(formatted, /typecheck: `pnpm run typecheck`/);
    assert.equal(formatRepoMap(null), '');
  } finally {
    clearRepoMapCache(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('classifica sizeTier entre small e medium', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(dir, 'src', `a${i}.js`), 'module.exports = 1;\n');
    }
    const smallMap = buildRepoMap(dir, { force: true });
    assert.equal(smallMap.sizeTier, 'small');
    assert.equal(smallMap.approxFiles, 5);

    for (let i = 5; i < 20; i++) {
      fs.writeFileSync(path.join(dir, 'src', `a${i}.js`), 'module.exports = 1;\n');
    }
    const mediumMap = buildRepoMap(dir, { force: true });
    assert.equal(mediumMap.sizeTier, 'medium');
    assert.equal(mediumMap.approxFiles, 20);
  } finally {
    clearRepoMapCache(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('cache por mtime, invalidacao ao alterar package.json e clearRepoMapCache', () => {
  const dir = makeTempDir();
  try {
    const pkgPath = path.join(dir, 'package.json');
    writeJson(pkgPath, {
      name: 'versao-um',
      scripts: { test: 'node --test' },
    });

    const first = buildRepoMap(dir, { ttlMs: 0 });
    const cachedSame = buildRepoMap(dir, { ttlMs: 0 });
    assert.strictEqual(cachedSame, first);
    assert.equal(first.name, 'versao-um');

    writeJson(pkgPath, {
      name: 'versao-dois',
      scripts: { test: 'node --test', lint: 'eslint .' },
    });
    const futureSec = Date.now() / 1000 + 10;
    fs.utimesSync(pkgPath, futureSec, futureSec);

    const stillCachedByTtl = buildRepoMap(dir, { ttlMs: 60000 });
    assert.strictEqual(stillCachedByTtl, first);

    const invalidated = buildRepoMap(dir, { ttlMs: 0 });
    assert.notStrictEqual(invalidated, first);
    assert.equal(invalidated.name, 'versao-dois');
    assert.equal(invalidated.scripts.lint, 'npm run lint');

    writeJson(pkgPath, {
      name: 'versao-tres',
      scripts: { test: 'node --test' },
    });
    const futureSec2 = Date.now() / 1000 + 20;
    fs.utimesSync(pkgPath, futureSec2, futureSec2);

    const cachedBeforeClear = buildRepoMap(dir, { ttlMs: 60000 });
    assert.equal(cachedBeforeClear.name, 'versao-dois');

    clearRepoMapCache(dir);
    const afterClear = buildRepoMap(dir, { ttlMs: 60000 });
    assert.equal(afterClear.name, 'versao-tres');
  } finally {
    clearRepoMapCache(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('tsconfig.json sem chave scripts em package.json detecta typecheck', () => {
  const dirNpm = makeTempDir();
  const dirPnpm = makeTempDir();
  try {
    writeJson(path.join(dirNpm, 'package.json'), { name: 'ts-sem-scripts' });
    writeJson(path.join(dirNpm, 'tsconfig.json'), { compilerOptions: { strict: true } });

    const mapNpm = buildRepoMap(dirNpm, { force: true });
    assert.ok(mapNpm.stack.includes('TypeScript'));
    assert.equal(mapNpm.scripts.typecheck, 'npx tsc --noEmit');

    writeJson(path.join(dirPnpm, 'package.json'), { name: 'ts-sem-scripts-pnpm' });
    writeJson(path.join(dirPnpm, 'tsconfig.json'), { compilerOptions: { strict: true } });
    fs.writeFileSync(path.join(dirPnpm, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');

    const mapPnpm = buildRepoMap(dirPnpm, { force: true });
    assert.ok(mapPnpm.stack.includes('TypeScript'));
    assert.equal(mapPnpm.scripts.typecheck, 'pnpm exec tsc --noEmit');
  } finally {
    clearRepoMapCache(dirNpm);
    clearRepoMapCache(dirPnpm);
    fs.rmSync(dirNpm, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(dirPnpm, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('isGit true ao apontar para subpasta src/ dentro de um repositorio git', () => {
  const dir = makeTempDir();
  const subDir = path.join(dir, 'src');
  try {
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'index.js'), 'module.exports = 1;\n');

    const map = buildRepoMap(subDir, { force: true });
    assert.equal(map.isGit, true);
  } finally {
    clearRepoMapCache(subDir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('verificação seleciona os pacotes afetados e herda o gerenciador do monorepo', () => {
  const dir = makeTempDir();
  const api = path.join(dir, 'packages', 'api');
  const web = path.join(dir, 'packages', 'web');
  try {
    fs.mkdirSync(path.join(api, 'src'), { recursive: true });
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeJson(path.join(api, 'package.json'), { name: 'api', scripts: { test: 'node --test' } });
    writeJson(path.join(web, 'package.json'), { name: 'web', scripts: { build: 'vite build' } });
    const changes = [
      { path: 'README.md' },
      { path: 'packages/api/src/index.js' },
      { path: 'packages/api/src/routes.js' },
      { path: 'packages/web/main.js' },
      { path: '../fora.js' },
    ];
    assert.deepEqual(verificationRoots(dir, changes), [api, web]);
    assert.equal(buildRepoMap(api).scripts.test, 'pnpm test');
    assert.equal(buildRepoMap(web).scripts.build, 'pnpm run build');
    assert.deepEqual(planVerification(dir, changes).checks, [
      { dir: api, cmd: 'pnpm test' },
      { dir: web, cmd: 'pnpm run build' },
    ]);
    writeJson(path.join(dir, 'package.json'), { name: 'raiz', scripts: { lint: 'eslint .' } });
    writeJson(path.join(web, 'package.json'), { name: 'web', scripts: { test: 'vitest --watch' } });
    clearRepoMapCache(web);
    assert.deepEqual(planVerification(dir, [{ path: 'packages/web/main.js' }], 'rode o lint').checks, [
      { dir, cmd: 'pnpm run lint' },
    ]);
  } finally {
    clearRepoMapCache(dir);
    clearRepoMapCache(api);
    clearRepoMapCache(web);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('mapa lista arquivos grandes de código e ignora gerados e minificados', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { buildRepoMap, formatRepoMap } = require('../repo-map');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-big-'));
  try {
    fs.writeFileSync(path.join(dir, 'grande.js'), 'const x = 1;\n'.repeat(6000));
    fs.writeFileSync(path.join(dir, 'pequeno.js'), 'ok\n');
    fs.writeFileSync(path.join(dir, 'app.min.js'), 'a'.repeat(200000));
    fs.mkdirSync(path.join(dir, 'out-build'));
    fs.writeFileSync(path.join(dir, 'out-build', 'gerado.js'), 'const y = 2;\n'.repeat(6000));
    const map = buildRepoMap(dir, { force: true });
    assert.deepEqual(map.bigFiles.map((b) => b.rel), ['grande.js']);
    assert.equal(map.bigFiles[0].lines, 6001);
    assert.match(formatRepoMap(map), /Arquivos grandes .*grande\.js \(~6001 linhas\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
