'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { onPath } = require('../lib/proc');

const WIN = process.platform === 'win32';
const EDITOR_DIRS = ['.vscode', '.vscode-insiders', '.cursor', '.windsurf', '.vscode-oss', '.vscode-server'];

function exists(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function claudeFromEditors() {
  for (const ed of EDITOR_DIRS) {
    const base = path.join(os.homedir(), ed, 'extensions');
    let dirs = [];
    try {
      dirs = fs
        .readdirSync(base)
        .filter((d) => d.startsWith('anthropic.claude-code-'))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    } catch {
      continue;
    }
    for (const d of dirs) {
      for (const exe of WIN ? ['claude.exe'] : ['claude']) {
        const p = path.join(base, d, 'resources', 'native-binary', exe);
        if (exists(p)) return p;
      }
    }
  }
  return null;
}

function findClaude(configured) {
  if (configured) return configured;
  const home = os.homedir();
  const known = WIN
    ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(home, '.claude', 'local', 'claude.exe')]
    : [path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  return claudeFromEditors() || known.find(exists) || onPath('claude') || 'claude';
}

function findAgy(configured) {
  if (configured) return configured;
  const home = os.homedir();
  const known = WIN
    ? [path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')]
    : [path.join(home, '.local', 'bin', 'agy'), path.join(home, '.agy', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  return known.find(exists) || onPath('agy') || 'agy';
}

// além do PATH, as pastas do usuário onde o botão Instalar (sem administrador) grava o npm -g
function findOnPath(name, configured) {
  if (configured) return configured;
  const home = os.homedir();
  const user = WIN
    ? [path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm', `${name}.cmd`)]
    : [path.join(home, '.local', 'bin', name), path.join(home, '.npm-global', 'bin', name)];
  if (!WIN && /^(codex|codex-acp)$/.test(name)) {
    const wsl = !!(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || /microsoft/i.test(os.release()));
    const native = (file) => {
      if (wsl && /^\/mnt\/[a-z]\//i.test(file)) return false;
      try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
    };
    return user.find(file => exists(file) && native(file)) || onPath(name, native) || user[0];
  }
  const found = onPath(name);
  // WSL inherits the Windows PATH. Prefer a native installation over an npm shim on /mnt/c.
  if (!WIN && process.env.WSL_DISTRO_NAME && found && /^\/mnt\/[a-z]\//i.test(found)) return user.find(exists) || found;
  return found || user.find(exists) || name;
}

module.exports = { findClaude, findAgy, findOnPath, onPath };
