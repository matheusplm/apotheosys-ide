'use strict';
// Onde o índice guarda os dados (só dados recriáveis) e onde ficam modelo e runtime empacotados.
// O desinstalador do Windows e o "install.sh --remove" apagam exatamente esta pasta, e só se ela
// tiver o arquivo-marca: qualquer mudança aqui precisa ser repetida neles.
//
//   project-index/                 marca .apotheosys-index
//     profiles/<id>/               um por perfil da IDE (user-data-dir + perfil): worker, canal, token e bancos
//       worker.json, worker.log, profile.json, indexes/*.sqlite
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const MARKER = '.apotheosys-index';
const PROTOCOL = 2;

function dataDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.APOTHEOSYS_INDEX_DIR) return path.resolve(env.APOTHEOSYS_INDEX_DIR);
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Apotheosys', 'project-index');
  if (platform === 'darwin') return path.join(home, 'Library', 'Caches', 'Apotheosys', 'project-index');
  return path.join(env.XDG_CACHE_HOME || path.join(home, '.cache'), 'apotheosys', 'project-index');
}

// identidade do perfil: a pasta de dados da IDE (user-data-dir) e um id guardado no estado do perfil.
// Perfis diferentes têm exclusões e configurações próprias, então não dividem worker nem banco.
function profileId(profile = {}) {
  const storage = profile.storage ? path.resolve(profile.storage) : '';
  const key = (process.platform === 'win32' ? storage.toLowerCase() : storage) + '\n' + String(profile.id || '');
  return require('node:crypto').createHash('sha256').update(key).digest('hex').slice(0, 16);
}

function profileDir(root, profile) {
  return path.join(root, 'profiles', profileId(profile));
}

// cria a pasta do perfil (e a raiz, ambas marcadas) e registra a quem ela pertence, para a limpeza
// de perfis que deixaram de existir
function ensureProfileDir(root, profile) {
  ensureDataDir(root);
  const dir = ensureDataDir(profileDir(root, profile));
  const file = path.join(dir, 'profile.json');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, JSON.stringify({ storage: profile?.storage ? path.resolve(profile.storage) : null, createdAt: Date.now() }), { mode: 0o600 });
  }
  return dir;
}

function runtimeDir(extensionRoot = path.resolve(__dirname, '..', '..')) {
  return path.join(extensionRoot, 'index-runtime');
}

// cria a pasta só para o usuário e marca que ela pertence ao índice
function ensureDataDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = path.join(dir, MARKER);
  if (!fs.existsSync(marker)) fs.writeFileSync(marker, 'Dados recriáveis do índice interno do Apotheosys. Pode apagar esta pasta.\n', { mode: 0o600 });
  return dir;
}

function infoFile(dir) {
  return path.join(dir, 'worker.json');
}

function endpoint(dir, platform = process.platform) {
  if (platform === 'win32') {
    const id = require('node:crypto').createHash('sha256').update(path.resolve(dir).toLowerCase()).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\apotheosys-index-${id}`;
  }
  const sock = path.join(dir, 'worker.sock');
  // sockets Unix aceitam ~107 bytes de caminho: pasta de cache muito longa usa a pasta de runtime do usuário
  if (Buffer.byteLength(sock) <= 100) return sock;
  const id = require('node:crypto').createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 16);
  return path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `apotheosys-index-${id}.sock`);
}

function samePath(a, b, platform = process.platform) {
  const norm = (p) => (platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

module.exports = { MARKER, PROTOCOL, dataDir, profileId, profileDir, ensureProfileDir, runtimeDir, ensureDataDir, infoFile, endpoint, samePath, inside };
