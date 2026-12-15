#!/usr/bin/env node
// Testa no Windows o trecho do desinstalador que encerra os workers do índice interno e apaga a pasta
// de dados dele, sem mexer na IDE instalada: compila com o ISCC do build um instalador mínimo, com
// AppId próprio, que leva o bloco Pascal exatamente como está no code.iss já corrigido pelo apply.
//
//   node ide/scripts/teste-desinstalador-indice.mjs
//
// Usa a pasta real %LOCALAPPDATA%\Apotheosys\project-index (o desinstalador não aceita outra): o
// conteúdo dela é cache recriável e é apagado no fim. Precisa da IDE montada em ide/VSCode-win32-x64
// e de nenhuma janela da IDE aberta usando o índice.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ideDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(ideDir, '..');
const iscc = path.join(ideDir, 'vscode', 'node_modules', 'innosetup', 'bin', 'ISCC.exe');
const codeIss = path.join(ideDir, 'vscode', 'build', 'win32', 'code.iss');
const ideExe = path.join(ideDir, 'VSCode-win32-x64', 'Apotheosys.exe');
const { IndexClient } = require(path.join(repoRoot, 'lib', 'project-index', 'client.js'));
const { ensureProfileDir, dataDir } = require(path.join(repoRoot, 'lib', 'project-index', 'paths.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'ok    ' : 'FALHOU'} ${name}${detail ? ` (${detail})` : ''}`); };

if (process.platform !== 'win32') throw new Error('só no Windows');
for (const f of [iscc, codeIss, ideExe]) if (!fs.existsSync(f)) throw new Error(`não encontrei ${f}`);

// bloco do code.iss: do comentário do índice até o CurUninstallStepChanged
const iss = fs.readFileSync(codeIss, 'utf8');
const start = iss.indexOf('// Apotheosys: encerra os workers do indice interno');
const end = iss.indexOf('procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);', start);
if (start < 0 || end < 0) throw new Error('o code.iss não tem o bloco do índice; rode o apply-apotheosys.mjs');
const block = iss.slice(start, end);

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-desinstalador-'));
fs.writeFileSync(path.join(work, 'leia.txt'), 'instalador de teste do índice interno do Apotheosys\n');
fs.writeFileSync(path.join(work, 'teste.iss'), [
  '#define ExeBasename "Apotheosys"',
  '[Setup]',
  'AppId=ApotheosysTesteDesinstaladorIndice',
  'AppName=Apotheosys teste do desinstalador do indice',
  'AppVersion=1.0',
  'DefaultDirName={localappdata}\\ApotheosysTesteDesinstaladorIndice',
  'PrivilegesRequired=lowest',
  'DisableProgramGroupPage=yes',
  'DisableDirPage=yes',
  'OutputDir=.',
  'OutputBaseFilename=teste-desinstalador',
  '[Files]',
  'Source: "leia.txt"; DestDir: "{app}"',
  '[Code]',
  block,
  'procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);',
  'begin',
  '  if CurUninstallStep <> usUninstall then begin',
  '    exit;',
  '  end;',
  '  ApotheosysRemoveProjectIndex();',
  'end;',
  '',
].join('\r\n'));

const compiled = spawnSync(iscc, ['/Q', path.join(work, 'teste.iss')], { cwd: work, encoding: 'utf8', windowsHide: true });
check('o bloco Pascal do code.iss compila no Inno Setup', compiled.status === 0, (compiled.stderr || compiled.stdout || '').trim().slice(-300));
if (compiled.status !== 0) process.exit(1);
const installed = spawnSync(path.join(work, 'teste-desinstalador.exe'), ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { windowsHide: true });
const appDir = path.join(process.env.LOCALAPPDATA, 'ApotheosysTesteDesinstaladorIndice');
check('instalador de teste instalado', installed.status === 0 && fs.existsSync(path.join(appDir, 'unins000.exe')));

// cenário: dois perfis com worker vivo, um worker.json apontando para um processo que não é da IDE,
// e uma pasta vizinha que não pertence ao índice
const root = dataDir();
const clients = [];
const pids = [];
for (const id of ['perfil-a', 'perfil-b']) {
  const dir = ensureProfileDir(root, { storage: path.join(work, id), id });
  const client = new IndexClient({ dataDir: dir, execPath: ideExe });
  await client.connect();
  clients.push(client);
  pids.push(client.worker.pid);
}
check('dois workers de perfis diferentes rodando', pids.length === 2 && pids[0] !== pids[1] && pids.every(alive), pids.join(', '));
const decoy = spawn(process.env.ComSpec || 'cmd.exe', ['/c', 'ping -n 120 127.0.0.1 > nul'], { windowsHide: true, stdio: 'ignore' });
await sleep(500);
const decoyPid = Number(spawnSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${decoy.pid} and Name='PING.EXE'").ProcessId`], { encoding: 'utf8' }).stdout.trim()) || decoy.pid;
const decoyDir = ensureProfileDir(root, { storage: path.join(work, 'falso'), id: 'falso' });
fs.writeFileSync(path.join(decoyDir, 'worker.json'), JSON.stringify({ pid: decoyPid, endpoint: 'x', token: 'x' }));
const neighbor = path.join(path.dirname(root), 'nao-e-do-indice');
fs.mkdirSync(neighbor, { recursive: true });
fs.writeFileSync(path.join(neighbor, 'manter.txt'), 'esta pasta não pertence ao índice\n');

const uninstalled = spawnSync(path.join(appDir, 'unins000.exe'), ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { windowsHide: true });
// o unins000 copia a si mesmo para a pasta temporária e sai; espera o trabalho terminar
for (let i = 0; i < 60 && (fs.existsSync(root) || pids.some(alive)); i++) await sleep(500);
check('desinstalador terminou', uninstalled.status === 0);
check('os workers dos dois perfis foram encerrados', !pids.some(alive), pids.filter(alive).join(', '));
check('o processo de outro programa com o PID no worker.json continua', alive(decoyPid), String(decoyPid));
check('a pasta do índice foi apagada', !fs.existsSync(root), root);
check('a pasta vizinha sem a marca do índice continua', fs.existsSync(path.join(neighbor, 'manter.txt')));

for (const c of clients) c.dispose();
try { process.kill(decoyPid); } catch { /* já saiu */ }
try { decoy.kill(); } catch { /* já saiu */ }
fs.rmSync(neighbor, { recursive: true, force: true });
try { fs.rmdirSync(path.dirname(root)); } catch { /* a pasta Apotheosys tem outras coisas */ }
fs.rmSync(work, { recursive: true, force: true });
fs.rmSync(appDir, { recursive: true, force: true });
const failed = results.filter(r => !r.ok).length;
console.log(failed ? `${failed} verificação(ões) falharam` : `todas as ${results.length} verificações passaram`);
process.exit(failed ? 1 : 0);
