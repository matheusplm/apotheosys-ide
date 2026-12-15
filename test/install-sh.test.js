'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const script = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');

test('install.sh: fins de linha do Linux e nada roda antes de o arquivo chegar inteiro', () => {
  assert.ok(!script.includes('\r'), 'CRLF quebra o bash');
  assert.ok(script.trimEnd().endsWith('main "$@"'));
});

test('install.sh: só troca pasta que é instalação do Apotheosys e nunca usa sudo sozinho', () => {
  assert.match(script, /! is_apotheosys "\$dest"/);
  assert.ok(!script.split('\n').some((l) => /^\s*sudo\s/.test(l)));
});

test('install.sh --remove: apaga programa, cache marcado do índice e atalhos, e preserva data/ e o resto', (t) => {
  const { spawnSync } = require('child_process');
  const os = require('os');
  const probe = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' });
  if (probe.status !== 0) return t.skip('bash indisponível');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-remove-'));
  const toBash = (p) => (process.platform === 'win32' ? spawnSync('bash', ['-c', `cygpath -u '${p.replace(/'/g, "'\\''")}'`], { encoding: 'utf8' }).stdout.trim() : p);
  try {
    const dest = path.join(home, '.local', 'share', 'apotheosys-ide');
    fs.mkdirSync(path.join(dest, 'resources', 'app'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'resources', 'app', 'product.json'), '{ "applicationName": "apotheosys" }');
    fs.mkdirSync(path.join(dest, 'data', 'user-data'), { recursive: true });
    fs.writeFileSync(path.join(dest, 'data', 'user-data', 'conversa.json'), '{}');
    const index = path.join(home, '.cache', 'apotheosys', 'project-index');
    fs.mkdirSync(path.join(index, 'indexes'), { recursive: true });
    fs.writeFileSync(path.join(index, '.apotheosys-index'), 'marca');
    fs.writeFileSync(path.join(index, 'worker.json'), '{"pid":999999999,"endpoint":"x"}');
    // um worker por perfil da IDE
    fs.mkdirSync(path.join(index, 'profiles', '0123456789abcdef', 'indexes'), { recursive: true });
    fs.writeFileSync(path.join(index, 'profiles', '0123456789abcdef', 'worker.json'), '{"pid":999999998,"endpoint":"x"}');
    const unrelated = path.join(home, '.cache', 'apotheosys', 'outra-coisa');
    fs.mkdirSync(unrelated, { recursive: true });
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo);
    const r = spawnSync('bash', [toBash(path.join(__dirname, '..', 'install.sh')), '--remove'], {
      encoding: 'utf8', env: { ...process.env, HOME: toBash(home), XDG_CACHE_HOME: '', XDG_DATA_HOME: '', APOTHEOSYS_DIR: '' },
    });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(fs.existsSync(index), false);
    assert.equal(fs.existsSync(path.join(dest, 'resources')), false);
    assert.equal(fs.existsSync(path.join(dest, 'data', 'user-data', 'conversa.json')), true);
    assert.equal(fs.existsSync(unrelated), true);
    assert.equal(fs.existsSync(repo), true);

    // sem a marca do índice, a pasta de cache fica onde está
    fs.mkdirSync(index, { recursive: true });
    fs.writeFileSync(path.join(index, 'qualquer.txt'), 'x');
    const again = spawnSync('bash', [toBash(path.join(__dirname, '..', 'install.sh')), '--remove'], {
      encoding: 'utf8', env: { ...process.env, HOME: toBash(home), XDG_CACHE_HOME: '', XDG_DATA_HOME: '', APOTHEOSYS_DIR: '' },
    });
    assert.equal(again.status, 0, again.stderr);
    assert.equal(fs.existsSync(path.join(index, 'qualquer.txt')), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
