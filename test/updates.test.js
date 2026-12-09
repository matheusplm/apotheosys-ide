'use strict';
const test = require('node:test');
const assert = require('node:assert');
const u = require('../updates');

test('compara versões e escolhe a tag mais nova', () => {
  assert.equal(u.compareVersions('2.4.0', '2.10.0'), -1);
  assert.equal(u.compareVersions('v2.4.0', '2.4.0'), 0);
  assert.equal(u.compareVersions('3.0.0', '2.9.9'), 1);
  assert.ok(u.compareVersions('2.20.0-beta.1', '2.19.0') > 0);
  assert.ok(u.compareVersions('2.20.0-beta.2', '2.20.0-beta.10') < 0);
  assert.ok(u.compareVersions('2.20.0-beta.10', '2.20.0') < 0);
  const tags = 'aaa\trefs/tags/v2.3.0\nbbb\trefs/tags/v2.10.0\nccc\trefs/tags/v2.10.0^{}\nddd\trefs/tags/teste\n';
  assert.equal(u.latestFromTags(tags), '2.10.0');
  assert.equal(u.latestFromTags(''), null);
});

test('latestVersion: release publicada primeiro (com o arquivo deste sistema); tags por HTTPS e SSH como reserva', async () => {
  const assets = [
    { name: 'ApotheosysIDE-Setup-x64.exe', browser_download_url: 'https://d/setup.exe', size: 230e6 },
    { name: 'ApotheosysIDE-linux-x64.tar.gz', browser_download_url: 'https://d/linux.tar.gz', size: 317e6 },
    { name: 'apotheosys-9.2.0.vsix', browser_download_url: 'https://d/ext.vsix', size: 5e5 },
  ];
  const api = async (url) => {
    assert.equal(url, 'https://api.github.com/repos/dono/repo/releases/latest');
    return { tag_name: 'v9.2.0', html_url: 'https://h', draft: false, prerelease: false, assets };
  };
  const win = await u.latestVersion({ repo: 'dono/repo', fetchJson: api, platform: 'win32' });
  assert.deepEqual(win, { version: '9.2.0', url: 'https://h', download: { name: 'ApotheosysIDE-Setup-x64.exe', url: 'https://d/setup.exe', size: 230e6 }, source: 'release' });
  assert.equal((await u.latestVersion({ repo: 'dono/repo', fetchJson: api, platform: 'linux' })).download.url, 'https://d/linux.tar.gz');
  assert.equal((await u.latestVersion({ repo: 'dono/repo', fetchJson: api, platform: 'vsix' })).download.url, 'https://d/ext.vsix');
  // rascunho ou pré-lançamento não contam; cai para as tags
  const calls = [];
  const run = async (exe, args, o) => {
    calls.push([args, o.env]);
    return args.includes('https://github.com/dono/repo.git') ? { code: 128, out: '' } : { code: 0, out: 'x\trefs/tags/v9.3.0\n' };
  };
  const viaTag = await u.latestVersion({ repo: 'dono/repo', fetchJson: async () => ({ tag_name: 'v9.9.9', draft: true }), run });
  assert.deepEqual(viaTag, { version: '9.3.0', url: 'https://github.com/dono/repo/releases', download: null, source: 'tag' });
  // HTTPS anônimo primeiro, sem prompt de senha nem janela de credenciais; SSH em modo lote depois
  assert.deepEqual(calls[0][0], ['-c', 'credential.helper=', 'ls-remote', '--tags', 'https://github.com/dono/repo.git']);
  assert.equal(calls[0][1].GIT_TERMINAL_PROMPT, '0');
  assert.equal(calls[0][1].GCM_INTERACTIVE, 'never');
  assert.equal(calls[1][0][4], 'git@github.com:dono/repo.git');
  assert.match(calls[1][1].GIT_SSH_COMMAND, /BatchMode=yes/);
  assert.equal(await u.latestVersion({ repo: 'dono/repo', run: async () => { throw new Error('x'); }, fetchJson: async () => { throw new Error('404'); } }), null);
  assert.equal(await u.latestVersion({ repo: 'nada; rm -rf', run: async () => ({ code: 0, out: 'refs/tags/v1.0.0' }) }), null);
});

test('confere no máximo uma vez por dia', () => {
  assert.equal(u.shouldCheck(null, 1000), true);
  assert.equal(u.shouldCheck({ lastCheck: 1000 }, 1000 + 3600e3), false);
  assert.equal(u.shouldCheck({ lastCheck: 1000 }, 1000 + 25 * 3600e3), true);
});

test('noteVersion só avisa quando a versão sobe', () => {
  const first = u.noteVersion(undefined, '2.4.0', 10);
  assert.equal(first.updatedFrom, null);
  assert.deepEqual(first.state, { version: '2.4.0', since: 10, previous: null });
  assert.equal(u.noteVersion(first.state, '2.4.0', 20).state.since, 10);
  const up = u.noteVersion(first.state, '2.5.0', 30);
  assert.equal(up.updatedFrom, '2.4.0');
  assert.deepEqual(up.state, { version: '2.5.0', since: 30, previous: '2.4.0' });
  assert.equal(u.noteVersion(up.state, '2.4.0', 40).updatedFrom, null);
  // quem vem de uma versão que ainda não gravava a versão também vê as novidades
  const legacy = u.noteVersion(undefined, '2.5.1', 50, true);
  assert.equal(legacy.updatedFrom, 'anterior');
  assert.equal(legacy.state.previous, 'anterior');
});

test('changelogSection pega só o trecho da versão', () => {
  const md = '# Changelog\n\n## 2.4.0\n\n**A**\n- um\n\n## 2.1.0\n\n- velho\n';
  assert.equal(u.changelogSection(md, '2.4.0'), '**A**\n- um');
  assert.equal(u.changelogSection(md, '2.1.0'), '- velho');
  assert.equal(u.changelogSection(md, '9.9.9'), null);
  const real = require('fs').readFileSync(require('path').join(__dirname, '..', 'CHANGELOG.md'), 'utf8');
  assert.match(u.changelogSection(real, require('../package.json').version) || '', /\S/);
});
