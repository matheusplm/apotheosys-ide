'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');

const WIN = process.platform === 'win32';
const COMMANDS = [
  'python3', 'python', 'py', 'pip3', 'pip', 'uv', 'poetry', 'conda',
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'git', 'gh',
  'docker', 'podman', 'make', 'cmake', 'gcc', 'clang', 'go', 'cargo', 'java', 'mvn', 'gradle', 'dotnet',
  'dart', 'flutter', 'php', 'composer', 'ruby', 'bundle', 'pwsh', 'bash', 'flatpak', 'snap',
  'apt', 'dnf', 'pacman', 'zypper', 'brew', 'winget', 'choco',
  'libreoffice', 'soffice', 'pandoc', 'ffmpeg', 'magick', 'sqlite3', 'psql', 'rg', 'jq',
];
const PYTHON_PACKAGES = ['pandas', 'openpyxl', 'xlsxwriter', 'numpy', 'polars', 'pyarrow', 'pytest', 'ruff', 'requests', 'fastapi', 'django', 'flask'];
const LOCAL_COMMANDS = ['vite', 'vitest', 'tsc', 'eslint', 'prettier', 'playwright', 'jest'];
const ENV_NAMES = ['.venv', 'venv', 'env'];
const NAME = /^[a-z0-9][a-z0-9_.+-]{0,63}$/i;

function namesOf(value, defaults) {
  return Array.isArray(value) ? [...new Set(value.filter(name => typeof name === 'string' && NAME.test(name)))].slice(0, 80) : defaults;
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function entries(dir) {
  try { return await fs.readdir(dir, { withFileTypes: true }); } catch { return []; }
}

async function confined(dir, root) {
  try { return inside(root, await fs.realpath(dir)); } catch { return false; }
}

async function executable(file) {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || (WIN && stat.size === 0 && /[\\/]WindowsApps[\\/]/i.test(file))) return false;
    if (!WIN) await fs.access(file, constants.X_OK);
    return true;
  } catch { return false; }
}

async function commandDirectories(dirs) {
  return Promise.all(dirs.map(async dir => {
    const names = (await entries(dir)).filter(entry => entry.isFile() || entry.isSymbolicLink()).map(entry => entry.name);
    return { dir, names: new Map(names.map(name => [WIN ? name.toLowerCase() : name, name])) };
  }));
}

async function locate(name, dirs, extensions) {
  const suffixes = !WIN || extensions.includes(path.extname(name).toLowerCase()) ? [''] : extensions;
  for (const { dir, names } of dirs) {
    for (const suffix of suffixes) {
      const key = name + suffix;
      const found = names.get(WIN ? key.toLowerCase() : key);
      if (!found) continue;
      const file = path.join(dir, found);
      if (await executable(file)) return file;
    }
  }
  return null;
}

async function locatedCommands(names, dirs, extensions) {
  return Object.fromEntries(await Promise.all(names.map(async name => [name, await locate(name, dirs, extensions)])));
}

async function locateOffice(commands, env) {
  if (!Object.hasOwn(commands, 'soffice') || commands.soffice) return;
  const candidates = WIN ? [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
    .map(dir => path.join(dir, 'LibreOffice', 'program', 'soffice.exe')) :
    process.platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice'] : [];
  for (const candidate of candidates) {
    if (await executable(candidate)) {
      commands.soffice = candidate;
      return;
    }
  }
}

function commonInstallDirs(env) {
  if (WIN) {
    return [env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
      .flatMap(dir => [path.join(dir, 'nodejs'), path.join(dir, 'Git', 'cmd')]);
  }
  const system = process.platform === 'darwin' ? ['/usr/local/bin', '/opt/homebrew/bin'] : ['/usr/local/bin', '/snap/bin'];
  const user = env.HOME ? ['.local/bin', '.cargo/bin', '.bun/bin', '.dotnet/tools', '.pyenv/shims', '.asdf/shims', 'go/bin']
    .map(dir => path.join(env.HOME, dir)) : [];
  return [...user, ...system];
}

function pageOf(items, offset = 0, limit = 80) {
  const start = Math.max(0, Math.floor(Number(offset)) || 0);
  const size = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 80));
  const end = start + size;
  return { items: items.slice(start, end), total: items.length, nextOffset: end < items.length ? end : null };
}

async function pathListing(dirs, extensions, offset, limit) {
  const sources = await Promise.all(dirs.map(async ({ dir, names }) => {
    const pairs = await Promise.all([...names.values()].map(async name => {
      const ext = path.extname(name).toLowerCase();
      const command = WIN ? name.slice(0, -ext.length).toLowerCase() : name;
      if (!NAME.test(command) || (WIN && !extensions.includes(ext))) return null;
      return await executable(path.join(dir, name)) ? command : null;
    }));
    return pairs.filter(Boolean);
  }));
  return pageOf([...new Set(sources.flat())].sort(), offset, limit);
}

const packageKey = name => name.toLowerCase().replace(/[-_.]+/g, '-');

async function pythonPackages(envDir, wanted, all) {
  const library = WIN ? [] : await Promise.all(['lib', 'lib64'].map(async name => {
    const dir = path.join(envDir, name);
    if (!(await confined(dir, envDir))) return [];
    return (await entries(dir)).filter(entry => /^python\d+(?:\.\d+)?$/.test(entry.name))
      .map(entry => path.join(dir, entry.name, 'site-packages'));
  }));
  const locations = WIN ? [path.join(envDir, 'Lib', 'site-packages')] : library.flat();
  const found = new Set();
  for (const dir of locations) {
    if (!(await confined(dir, envDir))) continue;
    for (const entry of await entries(dir)) {
      const match = /^([a-z0-9][a-z0-9_.]*)(?:-[a-z0-9_.+!-]+)?\.(?:dist|egg)-info$/i.exec(entry.name);
      if (match) found.add(packageKey(match[1]));
    }
  }
  const requested = new Set(wanted.map(packageKey));
  const packages = [...found].sort().filter(name => all || requested.has(name));
  return { packages: packages.slice(0, 100), packagesTotal: found.size };
}

async function pythonEnvironments(cwd, env, options) {
  const root = await fs.realpath(cwd).catch(() => null);
  if (!root) return [];
  const active = [env.VIRTUAL_ENV, env.CONDA_PREFIX].filter(dir => dir && path.isAbsolute(dir) && inside(cwd, dir));
  const dirs = (await entries(cwd)).filter(entry => entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules');
  const custom = await Promise.all(dirs.map(async ({ name }) => {
    const dir = path.join(cwd, name);
    const config = await fs.stat(path.join(dir, 'pyvenv.cfg')).catch(() => null);
    return config?.isFile() || /^[\w.-]*venv[\w.-]*$/i.test(name) ? dir : null;
  }));
  const candidates = [...active, ...ENV_NAMES.map(name => path.join(cwd, name)), ...custom.filter(Boolean)];
  const wanted = namesOf(options.packageNames, PYTHON_PACKAGES);
  const results = await Promise.all([...new Set(candidates)].map(async dir => {
    if (!(await confined(dir, root))) return null;
    const envDir = await fs.realpath(dir).catch(() => null);
    if (!envDir) return null;
    const interpreters = WIN ? ['Scripts/python.exe', 'python.exe'] : ['bin/python', 'bin/python3'];
    for (const rel of interpreters) {
      const python = path.join(dir, rel);
      if (await executable(python)) return { python, active: active.includes(dir), ...(await pythonPackages(envDir, wanted, options.listAll)) };
    }
    return null;
  }));
  return results.filter(Boolean);
}

async function inspectProjectEnvironment({ cwd, project = true, env = process.env, ...options }) {
  const projectDir = path.resolve(cwd);
  const workspace = path.resolve(options.projectRoot || projectDir);
  const boundary = project ? await fs.realpath(workspace).catch(() => null) : null;
  const projects = boundary && await confined(projectDir, boundary) ? [...new Set([projectDir, workspace])] : [];
  const extensions = WIN ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(ext => /^\.[a-z0-9]+$/.test(ext)) : [];
  const dirs = [...new Set((env.PATH || env.Path || '').split(path.delimiter).map(dir => dir.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
    .map(dir => path.resolve(projectDir, dir)))];
  const [systemDirs, localDirs, installedDirs] = await Promise.all([
    commandDirectories(dirs),
    commandDirectories(projects.map(dir => path.join(dir, 'node_modules', '.bin'))),
    commandDirectories(commonInstallDirs(env).filter(dir => !dirs.includes(dir))),
  ]);
  const [commands, localCommands, environments, pathCommands] = await Promise.all([
    locatedCommands(namesOf(options.commandNames, COMMANDS), systemDirs, extensions),
    localDirs.length ? locatedCommands(namesOf(options.commandNames, LOCAL_COMMANDS), localDirs, extensions) : {},
    Promise.all(projects.map(dir => pythonEnvironments(dir, env, options))),
    options.listAll ? pathListing(systemDirs, extensions, options.offset, options.limit) : undefined,
  ]);
  const known = await locatedCommands(Object.keys(commands).filter(name => !commands[name]), installedDirs, extensions);
  await locateOffice(known, env);
  const installedOutsidePath = Object.fromEntries(Object.entries(known).filter(([, file]) => file));
  const python = [...new Map(environments.flat().map(entry => [entry.python, entry])).values()];
  return { platform: process.platform, cwd: projectDir, commands, localCommands, installedOutsidePath, python, ...(pathCommands ? { pathCommands } : {}) };
}

async function projectEnvironmentNote(cwd, options = {}) {
  const result = await inspectProjectEnvironment({ cwd, ...options });
  const present = group => Object.entries(group).filter(([, file]) => file).map(([name]) => name).join(', ');
  const lines = [`[Ambiente detectado na máquina que executa as ferramentas, ${result.platform}, pasta ${JSON.stringify(result.cwd)}]`];
  const system = present(result.commands);
  const local = present(result.localCommands);
  if (system) lines.push(`Comandos encontrados no PATH: ${system}.`);
  const additional = Object.entries(result.installedOutsidePath).slice(0, 8).map(([name, file]) => `${name} em ${JSON.stringify(file)}`);
  if (additional.length) lines.push(`Instalações encontradas fora do PATH: ${additional.join('; ')}.`);
  if (local) lines.push(`Comandos em node_modules/.bin: ${local}.`);
  for (const python of result.python.slice(0, 4)) {
    lines.push(`Python do projeto: ${JSON.stringify(python.python)}${python.active ? ' (ambiente ativo)' : ''}.` +
      (python.packages.length ? ` Pacotes confirmados pelos metadados deste ambiente: ${python.packages.join(', ')}.` : ''));
  }
  lines.push(result.python.length ? 'Para scripts e dependências deste projeto, use o Python do ambiente listado e verifique os pacotes nele.' :
    'Se for rodar Python, confirme o interpretador do projeto antes de verificar ou instalar pacotes.');
  return lines.join('\n');
}

module.exports = { inspectProjectEnvironment, projectEnvironmentNote };
