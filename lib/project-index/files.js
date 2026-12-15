'use strict';
// Quais arquivos entram no índice: texto rastreado pelo Git, dentro do worktree, sem dependências,
// artefatos gerados, binários, credenciais nem o diretório interno do Git.
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { inside } = require('./paths');

const MAX_FILE_BYTES = 768 * 1024;
const MAX_FILES = 40000;

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'bower_components', 'jspm_packages', 'vendor', 'dist', 'out', 'coverage', '.nyc_output',
  'target', 'obj', '.next', '.nuxt', '.svelte-kit', '.output', '.turbo', '.cache', '.parcel-cache', '.gradle', '.idea',
  '__pycache__', '.venv', 'venv', '.tox', '.mypy_cache', '.pytest_cache', 'site-packages', 'Pods', 'DerivedData',
  '.dart_tool', '.pub-cache', '__generated__', '.terraform', 'storybook-static', 'public/build', 'index-runtime',
]);

const BINARY_EXT = new Set(('png jpg jpeg gif bmp ico icns webp avif tif tiff psd ai sketch fig xcf heic svgz ' +
  'mp3 mp4 m4a wav ogg flac aac mov avi mkv webm wmv ' +
  'zip gz tgz bz2 xz 7z rar tar jar war ear apk aab ipa dmg iso msi exe dll so dylib lib a o obj class pyc pyo wasm node ' +
  'pdf doc docx xls xlsx ppt pptx odt ods odp key numbers pages ' +
  'ttf otf woff woff2 eot ' +
  'db sqlite sqlite3 mdb accdb parquet avro orc feather npy npz pkl pickle h5 hdf5 onnx pt pth ckpt safetensors bin dat ' +
  'vsix nupkg gem whl egg crx xpi deb rpm snap appimage').split(/\s+/));

const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'cargo.lock',
  'poetry.lock', 'pipfile.lock', 'composer.lock', 'gemfile.lock', 'go.sum', 'pubspec.lock', 'podfile.lock', 'packages.lock.json', 'flake.lock', 'mix.lock']);

// credenciais e chaves: nunca entram, mesmo rastreadas
const SECRET_NAME = /^(?:\.env(?:\..*)?|\.envrc|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|known_hosts|authorized_keys|credentials(?:\.\w+)?|secrets?(?:\.\w+)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|asc|gpg|crt|cer|der|mobileprovision|tfstate|tfvars)|service[-_]?account.*\.json|google-services\.json|GoogleService-Info\.plist|local\.properties|.*secret.*\.(?:json|ya?ml|toml|txt))$/i;

const GENERATED_NAME = /(?:\.min\.(?:js|css)|\.map|\.bundle\.js|\.chunk\.js|\.snap|\.lock|\.log|\.d\.ts\.map|-lock\.json|\.pb\.go|_pb2\.py|\.g\.dart|\.freezed\.dart|\.designer\.cs)$/i;

function globToRegExp(glob) {
  let re = '';
  const g = String(glob || '').replace(/\\/g, '/').replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        i++;
        if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end < 0) { re += '\\{'; continue; }
      re += '(?:' + g.slice(i + 1, end).split(',').map(part => part.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')';
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^(?:' + re + ')(?:/.*)?$', 'i');
}

function excluded(rel, patterns = []) {
  const parts = rel.split('/');
  const name = parts.at(-1);
  for (let i = 0; i < parts.length - 1; i++) {
    if (SKIP_DIRS.has(parts[i]) || SKIP_DIRS.has(parts.slice(i, i + 2).join('/'))) return true;
  }
  const lower = name.toLowerCase();
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  if (BINARY_EXT.has(ext) || LOCKFILES.has(lower) || SECRET_NAME.test(name) || GENERATED_NAME.test(name)) return true;
  return patterns.some(re => re.test(rel));
}

function git(cwd, args, { maxBuffer = 64 * 1024 * 1024, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], { maxBuffer, timeout, windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

// worktree (pasta de trabalho) e projeto (diretório comum do Git): separam a árvore principal dos worktrees
async function gitInfo(dir) {
  const out = await git(dir, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  const [toplevel, common] = out.split(/\r?\n/).filter(Boolean);
  if (!toplevel || !common) throw new Error('pasta sem repositório Git');
  const worktree = await fs.realpath(path.resolve(toplevel));
  const project = await fs.realpath(path.resolve(common)).catch(() => path.resolve(common));
  let head = '';
  try { head = (await git(worktree, ['rev-parse', 'HEAD'])).trim(); } catch { /* repositório sem commit */ }
  return { worktree, project, head };
}

async function trackedFiles(worktree, patterns = []) {
  const out = await git(worktree, ['ls-files', '-z', '--cached']);
  const seen = new Set();
  const list = [];
  for (const rel of out.split('\0')) {
    if (!rel || seen.has(rel) || excluded(rel, patterns)) continue;
    seen.add(rel);
    list.push(rel);
    if (list.length >= MAX_FILES) break;
  }
  return list;
}

// stat do arquivo, recusando o que sai do worktree por link, pasta (submódulo) ou tamanho
async function statInside(worktree, rel, patterns = []) {
  const abs = path.join(worktree, ...rel.split('/'));
  const real = await fs.realpath(abs).catch(() => null);
  if (!real || !inside(worktree, real)) return null;
  const target = path.relative(worktree, real).split(path.sep).join('/');
  if (excluded(target, patterns)) return null;
  const st = await fs.stat(real).catch(() => null);
  if (!st) return null;
  if (!st.isFile() || st.size > MAX_FILE_BYTES) return null;
  return { abs: real, size: st.size, mtime: st.mtimeMs };
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  let odd = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32)) odd++;
  }
  return n > 0 && odd / n > 0.1;
}

async function readText(abs) {
  const buf = await fs.readFile(abs);
  if (looksBinary(buf)) return null;
  const text = buf.toString('utf8');
  // minificado ou gerado: linhas enormes não ajudam a busca
  const lines = text.split('\n');
  if (lines.length > 2 && text.length / lines.length > 400) return null;
  if (lines.length <= 2 && text.length > 20000) return null;
  return text;
}

module.exports = { MAX_FILE_BYTES, globToRegExp, excluded, gitInfo, trackedFiles, statInside, readText, git };
