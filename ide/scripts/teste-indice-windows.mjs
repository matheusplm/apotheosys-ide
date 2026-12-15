#!/usr/bin/env node
// Abre a IDE do pacote do Windows (ide/VSCode-win32-x64, o mesmo conteúdo do instalador) com perfil e
// extensões novos num repositório de teste e confere, sem configuração nenhuma: o worker do perfil
// começa sozinho com o runtime da IDE, a busca por texto e a semântica funcionam com o modelo
// empacotado, e o worker sai sozinho quando a IDE fecha. Uma janela da IDE abre durante o teste.
//
//   node ide/scripts/teste-indice-windows.mjs
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ideDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exe = path.join(ideDir, 'VSCode-win32-x64', 'Apotheosys.exe');
const ext = path.join(ideDir, 'VSCode-win32-x64', 'resources', 'app', 'extensions', 'apotheosys');
const { IndexClient, readInfo, alive } = require(path.join(ext, 'lib', 'project-index', 'client.js'));
const { dataDir } = require(path.join(ext, 'lib', 'project-index', 'paths.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? 'ok    ' : 'FALHOU'} ${name}${detail ? ` (${detail})` : ''}`); };
async function waitFor(seconds, fn) {
  for (let i = 0; i < seconds * 2; i++) {
    try { const v = await fn(); if (v) return v; } catch { /* ainda não */ }
    await sleep(500);
  }
  return null;
}

const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'apo-indice-win-')));
const proj = path.join(work, 'projeto');
fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
fs.writeFileSync(path.join(proj, 'src', 'frete.js'), 'function calcularFrete(peso, distancia) {\n  // valor cobrado para entregar a encomenda\n  return peso * 2 + distancia * 0.5;\n}\nmodule.exports = { calcularFrete };\n');
const git = (...args) => execFileSync('git', ['-C', proj, '-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { windowsHide: true });
git('init', '-q', '-b', 'main');
git('add', '.');
git('commit', '-qm', 'inicial');

const root = dataDir();
const profilesBefore = new Set(fs.existsSync(path.join(root, 'profiles')) ? fs.readdirSync(path.join(root, 'profiles')) : []);
const ide = spawn(exe, ['--user-data-dir', path.join(work, 'dados'), '--extensions-dir', path.join(work, 'extensoes'), '--disable-gpu', '--new-window', proj], { stdio: 'ignore', windowsHide: false });

const profile = await waitFor(90, () => {
  const names = fs.existsSync(path.join(root, 'profiles')) ? fs.readdirSync(path.join(root, 'profiles')).filter(n => !profilesBefore.has(n)) : [];
  return names.map(n => path.join(root, 'profiles', n)).find(d => readInfo(d));
});
check('o worker do perfil novo começa sozinho', !!profile, profile || 'nenhum perfil novo com worker');
let pid = 0;
if (profile) {
  pid = readInfo(profile).pid;
  const cmd = spawnSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8' }).stdout;
  check('o worker roda com o executável da IDE', /Apotheosys\.exe/i.test(cmd) && /project-index[\\/]worker\.js/.test(cmd));
  check('a pasta do perfil tem a marca e o profile.json', fs.existsSync(path.join(profile, '.apotheosys-index')) && fs.existsSync(path.join(profile, 'profile.json')) && fs.existsSync(path.join(root, '.apotheosys-index')));
  const client = new IndexClient({ dataDir: profile, spawnWorker: false });
  const text = await waitFor(60, async () => (await client.call('search', { root: proj, query: 'calcularFrete' })).results.some(r => r.path === 'src/frete.js'));
  check('a busca por texto acha o símbolo', !!text);
  const semantic = await waitFor(120, async () => (await client.call('search', { root: proj, query: 'quanto custa enviar a encomenda?' })).semantic);
  check('a busca semântica funciona com o modelo empacotado', !!semantic);
  client.dispose();
}

// fecha a IDE como o usuário (sem matar a árvore: o worker é desanexado e precisa sair sozinho)
spawnSync('taskkill', ['/PID', String(ide.pid)], { windowsHide: true });
await waitFor(20, () => !alive(ide.pid));
if (alive(ide.pid)) spawnSync('taskkill', ['/F', '/PID', String(ide.pid)], { windowsHide: true });
if (pid) {
  check('sem janelas, o worker sai sozinho', !!(await waitFor(60, () => !alive(pid))));
  check('o worker.json some com o worker', !readInfo(profile));
}

// limpeza: só o perfil criado pelo teste; a raiz do índice sai se ficou vazia
spawnSync('taskkill', ['/F', '/T', '/PID', String(ide.pid)], { windowsHide: true });
await sleep(1000);
if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
try {
  if (!fs.readdirSync(path.join(root, 'profiles')).length) fs.rmSync(root, { recursive: true, force: true });
  fs.rmdirSync(path.dirname(root));
} catch { /* há outros perfis ou outras pastas */ }
fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
const failed = results.filter(ok => !ok).length;
console.log(failed ? `${failed} verificação(ões) falharam` : `todas as ${results.length} verificações passaram`);
process.exit(failed ? 1 : 0);
