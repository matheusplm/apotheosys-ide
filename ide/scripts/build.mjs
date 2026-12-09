import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolchain, runPnpm } from './toolchain.mjs';
import { installerNames } from './artifact-names.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ideDir = path.resolve(__dirname, '..');
const vscodeDir = path.join(ideDir, 'vscode');

const args = process.argv.slice(2);
const targetIndex = args.indexOf('--target');
const skipApply = args.includes('--skip-apply');
const buildInstaller = args.includes('--installer');

function defaultTarget() {
	const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
	if (process.platform === 'win32') {
		return `vscode-win32-${arch}-min`;
	}
	if (process.platform === 'darwin') {
		return `vscode-darwin-${arch}-min`;
	}
	return `vscode-linux-${arch}-min`;
}

const target = targetIndex !== -1 ? args[targetIndex + 1] : defaultTarget();
const tc = resolveToolchain(vscodeDir);

function runOrExit(result) {
	if (result.error) {
		console.error(result.error.message);
		process.exit(1);
	}
	if (result.status !== 0) {
		process.exit(result.status ?? 1);
	}
}

function run(command, commandArgs, cwd) {
	runOrExit(spawnSync(command, commandArgs, {
		cwd,
		env: tc.env,
		stdio: 'inherit',
		shell: false
	}));
}

if (!fs.existsSync(vscodeDir)) {
	console.error('Diretorio ide/vscode nao encontrado. Execute node ide/scripts/clone-vscode.mjs primeiro.');
	process.exit(1);
}

if (!skipApply) {
	run(tc.nodeBin, [path.join(__dirname, 'apply-apotheosys.mjs')], ideDir);
}

if (!fs.existsSync(path.join(vscodeDir, 'node_modules'))) {
	console.log('Instalando dependencias do Code-OSS via pnpm...');
	runOrExit(runPnpm(tc, ['install'], vscodeDir));
}

console.log(`Empacotando Apotheosys IDE para target ${target}...`);
runOrExit(runPnpm(tc, ['run', 'gulp', target], vscodeDir));

const setupMatch = target.match(/^vscode-win32-(x64|arm64)-(user|system)-setup$/);
if (setupMatch) {
	const [, setupArch, setupKind] = setupMatch;
	const builtExe = path.join(vscodeDir, '.build', `win32-${setupArch}`, `${setupKind}-setup`, 'VSCodeSetup.exe');
	const distDir = path.join(ideDir, 'dist');
	fs.mkdirSync(distDir, { recursive: true });
	const { version } = JSON.parse(fs.readFileSync(path.join(ideDir, `VSCode-win32-${setupArch}`, 'resources', 'app', 'extensions', 'apotheosys', 'package.json'), 'utf8'));
	const outName = installerNames(version, setupArch)[setupKind];
	const destExe = path.join(distDir, outName);
	fs.copyFileSync(builtExe, destExe);
	console.log(`Instalador gerado em: ${destExe}`);
} else {
	const outputDirName = target.replace(/^vscode-/, 'VSCode-').replace(/-min(-ci)?$/, '').replace(/-ci$/, '');
	fs.rmSync(path.join(ideDir, outputDirName, 'resources', 'app', 'extensions', 'copilot'), { recursive: true, force: true });
	console.log(`Build concluido. Saida esperada em: ${path.join(ideDir, outputDirName)}`);
	if (buildInstaller && process.platform === 'win32') {
		run(tc.nodeBin, [path.join(__dirname, 'installer.mjs'), '--skip-apply'], ideDir);
	}
}
