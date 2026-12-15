import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveToolchain, runPnpm } from './toolchain.mjs';
import { installerNames } from './artifact-names.mjs';
import { writeTarGz } from './tar-writer.mjs';
import { recordInstaller, verifyExtension } from './artifact-extension.mjs';
import { prepareIndexRuntime, verifyIndexRuntime } from '../../scripts/index-runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ideDir = path.resolve(__dirname, '..');
const vscodeDir = path.join(ideDir, 'vscode');
const args = process.argv.slice(2);

const arch = args.includes('--arm64') ? 'arm64' : 'x64';
const skipApply = args.includes('--skip-apply');
const skipBuild = args.includes('--skip-build');

const pkgDir = path.join(ideDir, `VSCode-linux-${arch}`);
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
			fs.rmSync(dest, { recursive: true, force: true });
			fs.cpSync(src, dest, { recursive: true });
		}
	}
	fs.rmSync(path.join(appDir, 'extensions', 'copilot'), { recursive: true, force: true });
}

function checkNativeFiles() {
	const unpacked = path.join(appDir, 'node_modules.asar.unpacked');
	const machine = arch === 'arm64' ? 183 : 62;
	const hasNative = (base, files) => files.some((file) => {
		const target = path.join(base, file);
		if (!fs.existsSync(target)) return false;
		const fd = fs.openSync(target, 'r');
		try {
			const header = Buffer.alloc(20);
			const size = fs.readSync(fd, header);
			return size === header.length && header.readUInt32BE(0) === 0x7f454c46 && header[5] === 1 && header.readUInt16LE(18) === machine;
		} finally {
			fs.closeSync(fd);
		}
	});
	const expected = [
		[pkgDir, ['apotheosys']],
		[unpacked, ['@vscode/spdlog/build/Release/spdlog.node']],
		[unpacked, ['@vscode/sqlite3/build/Release/vscode-sqlite3.node']],
		[unpacked, ['node-pty/build/Release/pty.node', `node-pty/prebuilds/linux-${arch}/pty.node`]],
	];
	const invalid = expected.filter(([base, files]) => !hasNative(base, files)).map(([, files]) => files[0]);
	if (invalid.length) {
		throw new Error(`Pacote Linux ${arch} com binários nativos ausentes ou incompatíveis: ${invalid.join(', ')}. Compile o Code-OSS com dependências nativas de Linux ${arch} antes de empacotar.`);
	}
}

if (!skipBuild) {
	if (!fs.existsSync(vscodeDir)) {
		console.error('Diretorio ide/vscode nao encontrado. Execute node ide/scripts/clone-vscode.mjs primeiro.');
		process.exit(1);
	}
	if (!skipApply) {
		runOrExit(spawnSync(tc.nodeBin, [path.join(__dirname, 'apply-apotheosys.mjs')], { cwd: ideDir, env: tc.env, stdio: 'inherit', shell: false }));
	}
	if (!fs.existsSync(path.join(vscodeDir, 'node_modules'))) {
		console.log('Instalando dependencias do Code-OSS via pnpm...');
		runOrExit(runPnpm(tc, ['install'], vscodeDir));
	}
	console.log(`Empacotando Apotheosys IDE para Linux (vscode-linux-${arch}-min)...`);
	runOrExit(runPnpm(tc, ['run', 'gulp', `vscode-linux-${arch}-min`], vscodeDir));
}

if (!fs.existsSync(appDir)) {
	console.error(`Pacote ${pkgDir} nao encontrado. Rode sem --skip-build para gera-lo.`);
	process.exit(1);
}

checkNativeFiles();
syncBuiltInExtensions();
// modelo e runtime do índice interno da plataforma alvo, fixados por versão e SHA-256
const indexRuntime = path.join(appDir, 'extensions', 'apotheosys', 'index-runtime');
await prepareIndexRuntime({ target: indexRuntime, platform: 'linux', arch });
verifyIndexRuntime(indexRuntime, { platform: 'linux', arch });
syncProductAndChecksums();
const extension = await verifyExtension(path.join(appDir, 'extensions', 'apotheosys'));

const distDir = path.join(ideDir, 'dist');
fs.mkdirSync(distDir, { recursive: true });
const { version } = JSON.parse(fs.readFileSync(path.join(appDir, 'extensions', 'apotheosys', 'package.json'), 'utf8'));
const tarName = installerNames(version, arch).linux;
const destTar = path.join(distDir, tarName);
fs.rmSync(destTar, { force: true });

console.log(`Compactando tarball portatil (${tarName})...`);
// o tar do Windows nao grava permissao de execucao; o writer marca ELF e scripts com #! como 755
const { execCount } = await writeTarGz(ideDir, `VSCode-linux-${arch}`, destTar);
console.log(`${execCount} arquivos executaveis marcados.`);

if (!fs.existsSync(destTar)) {
	console.error(`Tarball esperado nao encontrado em ${destTar}`);
	process.exit(1);
}
await recordInstaller(destTar, extension);

const sizeMb = (fs.statSync(destTar).size / (1024 * 1024)).toFixed(1);
console.log(`Tarball Linux gerado em: ${destTar} (${sizeMb} MB)`);
console.log('Para instalar no Linux: extraia e rode ./bin/apotheosys (ou o binario na raiz da pasta).');
