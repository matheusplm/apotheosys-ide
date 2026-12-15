import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolchain } from './toolchain.mjs';
import { installerNames } from './artifact-names.mjs';
import { recordInstaller, verifyExtension } from './artifact-extension.mjs';
import { ORT_VERSION, prepareIndexRuntime, verifyIndexRuntime } from '../../scripts/index-runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ideDir = path.resolve(__dirname, '..');
const vscodeDir = path.join(ideDir, 'vscode');
const args = process.argv.slice(2);

const arch = args.includes('--arm64') ? 'arm64' : 'x64';
const setupKind = args.includes('--system') ? 'system' : 'user';
const skipApply = args.includes('--skip-apply');

const pkgDir = path.join(ideDir, `VSCode-win32-${arch}`);
const appDir = path.join(pkgDir, 'resources', 'app');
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

function syncProductAndChecksums() {
	const productPath = path.join(appDir, 'product.json');
	const overridePath = path.join(ideDir, 'product.json');
	const current = JSON.parse(fs.readFileSync(productPath, 'utf8'));
	const override = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
	const merged = {
		...current,
		...override,
		checksums: { ...(current.checksums ?? {}) }
	};
	for (const file of Object.keys(merged.checksums)) {
		const targetFile = path.join(appDir, 'out', file);
		if (fs.existsSync(targetFile)) {
			const content = fs.readFileSync(targetFile);
			merged.checksums[file] = crypto.createHash('sha256').update(content).digest('base64').replace(/=+$/, '');
		}
	}
	fs.writeFileSync(productPath, `${JSON.stringify(merged, null, '\t')}\n`, 'utf8');
}

function syncBuiltInExtensions() {
	for (const name of ['apotheosys', 'apotheosys-theme']) {
		const src = path.join(vscodeDir, 'extensions', name);
		const dest = path.join(appDir, 'extensions', name);
		if (fs.existsSync(src)) {
			fs.mkdirSync(dest, { recursive: true });
			for (const entry of fs.readdirSync(dest)) {
				if (entry !== 'index-runtime') fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
			}
			for (const entry of fs.readdirSync(src)) {
				if (entry !== 'index-runtime') fs.cpSync(path.join(src, entry), path.join(dest, entry), { recursive: true });
			}
		}
	}
	fs.rmSync(path.join(appDir, 'extensions', 'copilot'), { recursive: true, force: true });
}

if (process.platform !== 'win32') {
	console.error('O instalador Inno Setup so pode ser gerado no Windows.');
	process.exit(1);
}

if (!fs.existsSync(appDir)) {
	console.error(`Pacote ${pkgDir} nao encontrado. Rode node ide/scripts/build.mjs primeiro.`);
	process.exit(1);
}

if (!skipApply) {
	runOrExit(spawnSync(tc.nodeBin, [path.join(__dirname, 'apply-apotheosys.mjs')], {
		cwd: ideDir,
		env: tc.env,
		stdio: 'inherit',
		shell: false
	}));
}

syncBuiltInExtensions();
// modelo e runtime do índice interno da plataforma alvo, fixados por versão e SHA-256
const indexRuntime = path.join(appDir, 'extensions', 'apotheosys', 'index-runtime');
try {
	const manifest = verifyIndexRuntime(indexRuntime, { platform: 'win32', arch });
	if (manifest.onnxruntime !== ORT_VERSION) throw new Error(`ONNX Runtime diferente da versão fixada (${ORT_VERSION})`);
} catch {
	await prepareIndexRuntime({ target: indexRuntime, platform: 'win32', arch });
	verifyIndexRuntime(indexRuntime, { platform: 'win32', arch });
}
syncProductAndChecksums();
const extension = await verifyExtension(path.join(appDir, 'extensions', 'apotheosys'));

const gulpTarget = `vscode-win32-${arch}-${setupKind}-setup`;
console.log(`Compilando instalador Inno Setup (${gulpTarget})...`);
runOrExit(spawnSync(tc.nodeBin, [
	'--experimental-strip-types', '--max-old-space-size=8192',
	path.join(vscodeDir, 'node_modules', 'gulp', 'bin', 'gulp.js'), gulpTarget
], { cwd: vscodeDir, env: tc.env, stdio: 'inherit' }));

const builtExe = path.join(vscodeDir, '.build', `win32-${arch}`, `${setupKind}-setup`, 'VSCodeSetup.exe');
if (!fs.existsSync(builtExe)) {
	console.error(`Instalador esperado nao encontrado em ${builtExe}`);
	process.exit(1);
}

const distDir = path.join(ideDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const { version } = JSON.parse(fs.readFileSync(path.join(appDir, 'extensions', 'apotheosys', 'package.json'), 'utf8'));
const outFileName = installerNames(version, arch)[setupKind];
const destExe = path.join(distDir, outFileName);
fs.copyFileSync(builtExe, destExe);
await recordInstaller(destExe, extension);

const sizeMb = (fs.statSync(destExe).size / (1024 * 1024)).toFixed(1);
console.log(`Instalador atualizado em: ${destExe} (${sizeMb} MB)`);
