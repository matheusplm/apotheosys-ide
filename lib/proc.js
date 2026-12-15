'use strict';
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const WIN = process.platform === 'win32';
const shimCache = new Map();

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function onPath(name, accept = () => true) {
  if (!name) return null;
  if (path.isAbsolute(name)) return accept(name) && isFile(name) ? name : null;
  const exts = WIN ? ['', ...(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())] : [''];
  for (const dir of (process.env.PATH || process.env.Path || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      if (WIN && !ext && !/\.[a-z0-9]+$/i.test(name)) continue;
      const p = path.join(dir, name + ext);
      if (accept(p) && isFile(p)) return p;
    }
  }
  return null;
}

function shimTarget(file) {
  if (shimCache.has(file)) return shimCache.get(file);
  let target = null;
  try {
    const text = fs.readFileSync(file, 'utf8');
    const dir = path.dirname(file);
    const re = /"%~?dp0%?\\?([^"%]+?\.(?:c|m)?js)"/gi;
    let m;
    while ((m = re.exec(text))) {
      const candidate = path.join(dir, m[1].replace(/^[\\/]+/, ''));
      if (isFile(candidate)) {
        target = candidate;
        break;
      }
    }
  } catch {
    target = null;
  }
  shimCache.set(file, target);
  return target;
}

function nodeExec() {
  return { command: process.execPath, env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {} };
}

// The npm entrypoint spawns codex.exe without windowsHide. Resolve its own native
// dependency instead, so hiding applies to the actual console process as well.
// Inspect package metadata only: never execute a wrapper to discover its target.
function nativeCodexTarget(entrypoint, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || !['x64', 'arm64'].includes(arch)) return null;
  try {
    const js = fs.realpathSync(entrypoint);
    const root = path.dirname(path.dirname(js));
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (pkg.name !== '@openai/codex' || js !== fs.realpathSync(path.join(root, 'bin', 'codex.js'))) return null;
    const triple = arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    let vendor;
    try {
      vendor = path.join(path.dirname(createRequire(js).resolve(`@openai/codex-win32-${arch}/package.json`)), 'vendor');
    } catch {
      vendor = path.join(root, 'vendor');
    }
    const command = path.join(vendor, triple, 'bin', 'codex.exe');
    if (!isFile(command)) return null;
    const manager = /[\\/]\.bun[\\/]/.test(root) ? 'BUN' : /[\\/]\.pnpm[\\/]/.test(root) ? 'PNPM' : 'NPM';
    return { command, env: { CODEX_MANAGED_PACKAGE_ROOT: root, CODEX_MANAGED_BY_NPM: undefined, CODEX_MANAGED_BY_BUN: undefined, CODEX_MANAGED_BY_PNPM: undefined, CODEX_MANAGED_BY_VITE_PLUS: undefined, [`CODEX_MANAGED_BY_${manager}`]: '1' } };
  } catch {
    return null;
  }
}

function resolveCommand(exe) {
  const raw = String(exe || '');
  const found = onPath(raw) || raw;
  if (WIN && /\.(cmd|bat)$/i.test(found)) {
    const js = shimTarget(found);
    if (js) {
      const native = nativeCodexTarget(js);
      if (native) return { ...native, prefix: [], viaCmd: false, resolved: found };
      const node = nodeExec();
      return { command: node.command, prefix: [js], env: node.env, viaCmd: false, resolved: found };
    }
    return { command: found, prefix: [], env: {}, viaCmd: true, resolved: found };
  }
  if (WIN && /\.js$/i.test(found)) {
    const native = nativeCodexTarget(found);
    if (native) return { ...native, prefix: [], viaCmd: false, resolved: found };
  }
  return { command: found, prefix: [], env: {}, viaCmd: false, resolved: found, missing: !path.isAbsolute(found) && !onPath(found) };
}

const META = /([()\][%!^"`<>&|;, *?])/g;

function quoteCmdArg(arg) {
  let s = String(arg);
  s = s.replace(/(\\*)"/g, '$1$1\\"');
  s = s.replace(/(\\*)$/, '$1$1');
  s = `"${s}"`;
  s = s.replace(META, '^$1');
  return s.replace(META, '^$1');
}

function quoteCmdCommand(cmd) {
  return String(cmd).replace(META, '^$1');
}

// O agy checa atualização de tempos em tempos abrindo uma cópia dele solta ("--bg-updater"), num
// console novo: é a janela de terminal que pisca na tela. Todo agy que o Apotheosys abre vai com a
// atualização automática desligada; a extensão roda o atualizador escondido uma vez por dia.
const AGY_EXE = /(^|[\\/])agy(\.exe|\.cmd)?$/i;

function spawnSafe(exe, args, opts) {
  const o = opts || {};
  const r = resolveCommand(exe);
  const env = { ...process.env, ...(o.env || {}), ...r.env };
  if ((AGY_EXE.test(String(exe || '')) || AGY_EXE.test(String(r.command || ''))) && env.AGY_CLI_DISABLE_AUTO_UPDATE === undefined) env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  const base = { cwd: o.cwd, env, windowsHide: true, stdio: o.stdio || ['pipe', 'pipe', 'pipe'] };
  if (!WIN && o.group) base.detached = true;
  const fullArgs = [...r.prefix, ...(args || []).map(String)];
  if (r.viaCmd) {
    const line = [quoteCmdCommand(r.command), ...fullArgs.map(quoteCmdArg)].join(' ');
    return cp.spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { ...base, windowsVerbatimArguments: true });
  }
  return cp.spawn(r.command, fullArgs, base);
}

function killTree(child, signal) {
  if (!child || !child.pid) return;
  const pid = child.pid;
  const exited = child.exitCode !== null && child.exitCode !== undefined;
  if (WIN) {
    if (exited) return;
    try {
      const k = cp.spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      k.on('error', () => {
        try {
          child.kill();
        } catch {}
      });
    } catch {
      try {
        child.kill();
      } catch {}
    }
    return;
  }
  const send = (sig) => {
    try {
      process.kill(-pid, sig);
    } catch {
      if (!exited) {
        try {
          child.kill(sig);
        } catch {}
      }
    }
  };
  send(signal || 'SIGTERM');
  const t = setTimeout(() => send('SIGKILL'), 3000);
  if (t.unref) t.unref();
}

function guardStreams(child) {
  if (!child) return child;
  ['stdin', 'stdout', 'stderr'].forEach((k) => child[k] && child[k].on('error', () => {}));
  return child;
}

function run(exe, args, opts) {
  const o = typeof opts === 'number' ? { timeoutMs: opts } : opts || {};
  if (o.signal?.aborted) return Promise.resolve({ code: -1, out: '', err: '', cancelled: true });
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let done = false;
    let child;
    const limit = o.maxBytes || 8 * 1024 * 1024;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (o.signal) o.signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const onAbort = () => {
      killTree(child);
      finish({ code: -1, out, err, cancelled: true });
    };
    try {
      child = guardStreams(spawnSafe(exe, args, { cwd: o.cwd, env: o.env, group: true }));
    } catch (e) {
      return resolve({ code: -1, out: '', err: e.message, missing: e.code === 'ENOENT' });
    }
    if (o.onChild) o.onChild(child);
    const timer = setTimeout(() => {
      killTree(child);
      finish({ code: -1, out, err: err || 'tempo esgotado', timedOut: true });
    }, o.timeoutMs || 60000);
    if (o.signal) {
      if (o.signal.aborted) return onAbort();
      o.signal.addEventListener('abort', onAbort);
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (out.length < limit) out += d;
      if (!done && o.onOutput) o.onOutput(d, 'stdout');
    });
    child.stderr.on('data', (d) => {
      if (err.length < limit) err += d;
      if (!done && o.onOutput) o.onOutput(d, 'stderr');
    });
    child.on('error', (e) => finish({ code: -1, out, err: e.message, missing: e.code === 'ENOENT' }));
    child.on('close', (code, sig) => {
      const missing = !out.trim() && (code === 9009 || code === 127 || /not recognized|reconhecido|command not found/i.test(err));
      finish({ code, signal: sig, out, err, missing });
    });
    if (o.input != null) child.stdin.end(String(o.input));
    else child.stdin.end();
  });
}

function writeSecretFile(dir, prefix, content) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${prefix}-${require('crypto').randomUUID()}`);
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

function removeQuietly(file) {
  if (!file) return;
  try {
    fs.unlinkSync(file);
  } catch {}
}

module.exports = { WIN, onPath, isFile, shimTarget, nativeCodexTarget, resolveCommand, spawnSafe, killTree, guardStreams, run, quoteCmdArg, nodeExec, writeSecretFile, removeQuietly };
