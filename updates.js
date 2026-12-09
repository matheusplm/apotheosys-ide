'use strict';
// Aviso de versão nova e "o que há de novo".
// Fonte principal: a última release PUBLICADA no GitHub (API, sem login). A release só é publicada
// depois que os instaladores sobem (ver ide/scripts/publish-release.mjs), então o aviso nunca aparece
// sem ter o que baixar. Se a API falhar (sem rede, limite de 60 consultas/hora por IP), cai para as
// tags via git: HTTPS anônimo e, por último, SSH (repositório privado com chave).

function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(String(v || '').trim());
  if (!m) return null;
  const core = [Number(m[1]), Number(m[2]), Number(m[3])];
  return m[4] ? [...core, m[4].split('.')] : core;
}

function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  if (!x[3] || !y[3]) return Number(!x[3]) - Number(!y[3]);
  for (let i = 0; i < Math.min(x[3].length, y[3].length); i++) {
    const left = x[3][i], right = y[3][i];
    if (left === right) continue;
    const leftNumeric = /^\d+$/.test(left), rightNumeric = /^\d+$/.test(right);
    if (leftNumeric && rightNumeric) return Math.sign(Number(left) - Number(right));
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return Math.sign(x[3].length - y[3].length);
}

// saída do `git ls-remote --tags`: "<sha>\trefs/tags/v2.4.0" (e "^{}" das tags anotadas)
function latestFromTags(text) {
  let best = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /refs\/tags\/(v?\d+\.\d+\.\d+)(\^\{\})?$/.exec(line.trim());
    if (m && (!best || compareVersions(m[1], best) > 0)) best = m[1];
  }
  return best ? best.replace(/^v/, '') : null;
}

// arquivo da release para quem pergunta: 'vsix' (extensão num VS Code comum), ou o sistema da
// Apotheosys IDE ('win32' instalador, 'linux' tarball); o .vsix fica como reserva
function assetFor(assets, platform) {
  const list = (Array.isArray(assets) ? assets : []).filter((a) => a && a.name && a.browser_download_url);
  const want = platform === 'vsix' ? /\.vsix$/i : platform === 'win32' ? /setup.*\.exe$/i : platform === 'linux' ? /linux.*\.tar\.gz$/i : /\.dmg$|darwin|mac/i;
  const a = list.find((x) => want.test(x.name)) || list.find((x) => /\.vsix$/i.test(x.name));
  return a ? { name: a.name, url: a.browser_download_url, size: a.size || 0 } : null;
}

// run(exe, args, opts) -> {code, out}; fetchJson(url) -> objeto ou lança
// Devolve { version, url (página da release), download (arquivo deste sistema, se houver), source }
async function latestVersion({ repo, run, fetchJson, platform = process.platform }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(String(repo || ''))) return null;
  const page = `https://github.com/${repo}/releases`;
  if (fetchJson) {
    try {
      // /releases/latest ignora rascunhos e pré-lançamentos
      const j = await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`);
      const v = j && !j.draft && !j.prerelease && parseVersion(j.tag_name) ? String(j.tag_name).replace(/^v/, '') : null;
      if (v) return { version: v, url: j.html_url || page, download: assetFor(j.assets, platform), source: 'release' };
    } catch {}
  }
  if (run) {
    const tryRemote = async (remote, env) => {
      try {
        const r = await run('git', ['-c', 'credential.helper=', 'ls-remote', '--tags', remote], { timeoutMs: 20000, env });
        return r && r.code === 0 ? latestFromTags(r.out) : null;
      } catch {
        return null;
      }
    };
    // sem prompt de senha nem janela do Git Credential Manager: quem não tem acesso só recebe "não consegui"
    const quiet = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
    const v =
      (await tryRemote(`https://github.com/${repo}.git`, quiet)) ||
      (await tryRemote(`git@github.com:${repo}.git`, { ...quiet, GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10' }));
    if (v) return { version: v, url: page, download: null, source: 'tag' };
  }
  return null;
}

// state: {lastCheck, dismissed}. Decide se confere agora (uma vez por dia).
function shouldCheck(state, now, everyMs = 24 * 3600 * 1000) {
  return !state || !state.lastCheck || now - state.lastCheck >= everyMs;
}

// Trecho do CHANGELOG.md de uma versão (de "## X.Y.Z" até o próximo "## ").
function changelogSection(text, version) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+v?(\S+)/.exec(l)?.[1] === String(version));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n').trim() || null;
}

// Na ativação: registra a versão instalada e diz se acabou de atualizar.
// saved: {version, since, previous}. Devolve {state, updatedFrom}.
// existingUser: já havia estado da extensão (versão anterior à que passou a gravar a versão)
function noteVersion(saved, current, now, existingUser = false) {
  if (!saved || !saved.version) {
    if (existingUser) return { state: { version: current, since: now, previous: 'anterior' }, updatedFrom: 'anterior' };
    return { state: { version: current, since: now, previous: null }, updatedFrom: null };
  }
  if (saved.version === current) return { state: saved, updatedFrom: null };
  const upgraded = compareVersions(saved.version, current) < 0;
  return { state: { version: current, since: now, previous: saved.version }, updatedFrom: upgraded ? saved.version : null };
}

module.exports = { parseVersion, compareVersions, latestFromTags, assetFor, latestVersion, shouldCheck, changelogSection, noteVersion };
