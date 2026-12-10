'use strict';
// Teste de ponta a ponta na IDE de verdade: abre a Apotheosys IDE (ou o VS Code indicado em
// APO_IDE_EXE) com esta pasta como extensão em desenvolvimento e roda test/integration/suite.js
// dentro dela. Abre uma janela por alguns segundos e fecha sozinha.
//   node test/integration/run.js
// Não faz parte de `node test/run.js` (precisa de interface gráfica).
//   node test/integration/run.js --prompt   também manda um prompt de verdade pelo chat (gasta um pouco de cota)
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_EXE = process.platform === 'linux'
  ? path.join(ROOT, 'ide', `VSCode-linux-${process.arch}`, 'apotheosys')
  : path.join(ROOT, 'ide', 'VSCode-win32-x64', 'Apotheosys.exe');
const exe = process.env.APO_IDE_EXE || DEFAULT_EXE;
const testBuiltin = process.argv.includes('--builtin');
let extensionPath = process.env.APO_UI_EXTENSION || ROOT;

if (!fs.existsSync(exe)) {
  console.error(`Não achei a IDE em ${exe}. Rode node ide/scripts/refresh.mjs ou aponte APO_IDE_EXE para um Code.exe.`);
  process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-ui-'));
if (testBuiltin) {
  // O driver roda a suíte sem sobrepor a extensão que veio dentro da IDE.
  extensionPath = path.join(tmp, 'driver');
  fs.mkdirSync(extensionPath);
  fs.writeFileSync(path.join(extensionPath, 'package.json'), JSON.stringify({
    name: 'apotheosys-test-driver',
    publisher: 'local',
    version: '0.0.1',
    engines: { vscode: '^1.100.0' },
  }));
}
const workspace = path.join(tmp, 'projeto');
fs.mkdirSync(workspace, { recursive: true });
fs.writeFileSync(path.join(workspace, 'README.md'), '# projeto de teste\n');
// A aba do grafo só é considerada pronta depois de entregar dados, inclusive além da primeira janela de commits.
const gitEnv = { ...process.env, GIT_COMMITTER_NAME: 'Teste Apotheosys', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
const git = (args, input) => cp.execFileSync('git', args, { cwd: workspace, input, env: gitEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
git(['init', '-b', 'main']);
const linearCommits = 6218;
const history = Array.from({ length: linearCommits }, (_, index) => [
  'commit refs/heads/main',
  ...(index >= linearCommits - 2 ? [`mark :${index - linearCommits + 3}`] : []),
  'committer Teste Apotheosys <test@example.invalid> ' + (1700000000 + index) + ' +0000',
  index === 0 ? 'data 13' : 'data 5', index === 0 ? 'marco-inicial' : 'teste', '',
]).flat();
history.push(
  'commit refs/heads/feature/grafo', 'mark :3',
  'committer Teste Apotheosys <test@example.invalid> 1700006218 +0000',
  'data 13', 'linha-lateral', 'from :1', '',
  'commit refs/heads/main',
  'committer Teste Apotheosys <test@example.invalid> 1700006219 +0000',
  'data 11', 'merge-grafo', 'from :2', 'merge :3', '',
);
git(['fast-import', '--quiet'], history.join('\n') + '\n');
git(['reset', '--mixed', 'refs/heads/main']);
const result = path.join(tmp, 'resultado.json');

const args = [
  `--extensionDevelopmentPath=${extensionPath}`,
  `--extensionTestsPath=${path.join(__dirname, 'suite.js')}`,
  `--user-data-dir=${path.join(tmp, 'dados')}`,
  `--extensions-dir=${path.join(tmp, 'extensoes')}`,
  '--disable-workspace-trust',
  '--skip-welcome',
  '--skip-release-notes',
  '--disable-updates',
  '--new-window',
  workspace,
];
if (process.argv.includes('--no-sandbox')) args.unshift('--no-sandbox');

function extensionHostErrors(logsDir) {
  const out = [];
  const walk = (dir) => {
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const p = path.join(dir, it.name);
      if (it.isDirectory()) walk(p);
      else if (it.name === 'exthost.log') {
        const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
        lines.forEach((l, i) => {
          if (!/\[error\]/.test(l)) return;
          const near = lines.slice(i, i + 6).join('\n');
          if (/matheus-local\.apotheosys|[\\/]apotheosys-vscode[\\/](?!ide[\\/])/i.test(near)) out.push(l.replace(/^[\d-]+ [\d:.]+ /, '') + ' ' + (lines[i + 1] || '').trim());
        });
      }
    }
  };
  walk(logsDir);
  return out;
}

const promptProvider = process.argv.find((arg) => arg.startsWith('--prompt='))?.slice('--prompt='.length);
const withTeam = process.argv.includes('--team');
const withPrompt = process.argv.includes('--prompt') || Boolean(promptProvider);
// a ponte desta instância de teste vai para um arquivo próprio: o bridge.json padrão é o da IDE que
// o usuário tem aberta, e sobrescrever (e apagar ao fechar) deixava os agentes dela sem navegador
const env = { ...process.env, APO_UI_RESULT: result, APO_UI_WORKSPACE: workspace, APOTHEOSYS_BRIDGE_FILE: path.join(path.dirname(result), 'bridge.json') };
if (testBuiltin) env.APO_UI_BUILTIN = '1';
if (withPrompt) env.APO_UI_PROMPT = '1';
if (promptProvider) env.APO_UI_PROVIDER = promptProvider;
if (withTeam) env.APO_UI_TEAM = '1';
delete env.ELECTRON_RUN_AS_NODE;
delete env.VSCODE_IPC_HOOK_CLI;

console.log(`Abrindo ${path.basename(exe)} para o teste de interface...`);
const child = cp.spawn(exe, args, { env, stdio: 'inherit' });
const killer = setTimeout(() => {
  console.error(`Tempo esgotado (${withPrompt || withTeam ? 8 : 3} min): fechando a IDE.`);
  child.kill();
}, (withPrompt || withTeam ? 8 : 3) * 60000);

child.on('exit', (code) => {
  clearTimeout(killer);
  let report = null;
  try {
    report = JSON.parse(fs.readFileSync(result, 'utf8'));
  } catch {}
  try {
    console.log(`Prompt: ${fs.readFileSync(`${result}.prompt.txt`, 'utf8')}`);
  } catch {}
  // erros da extensão que não chegam aos casos (ex.: ao desativar, quando a IDE fecha) ficam só no log
  const hostErrors = extensionHostErrors(path.join(tmp, 'dados', 'logs'));
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  } catch {}
  if (!report) {
    console.error(`A IDE saiu (código ${code}) sem gravar o resultado do teste.`);
    process.exit(1);
  }
  if (!report.complete) {
    console.error(`A IDE saiu (código ${code}) durante: ${report.current || 'inicialização'}.`);
    report.results.push({ name: report.current || 'a suíte terminou', ok: false, error: hostErrors.slice(0, 5).join('\n       ') || 'a IDE fechou antes de concluir' });
  }
  report.results.push(
    hostErrors.length
      ? { name: 'o log do extension host não tem erros da extensão', ok: false, error: hostErrors.slice(0, 5).join('\n       ') }
      : { name: 'o log do extension host não tem erros da extensão', ok: true }
  );
  for (const r of report.results) console.log(`${r.ok ? 'ok    ' : 'FALHOU'} ${r.name}${r.ok ? '' : `\n       ${r.error}`}`);
  const failed = report.results.filter((r) => !r.ok).length;
  console.log(`\n${report.results.length - failed} ok, ${failed} falharam`);
  process.exit(failed ? 1 : 0);
});
