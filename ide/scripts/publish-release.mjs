// Sobe os instaladores da IDE para a release do GitHub e (com --publish) publica.
//
//   node ide/scripts/publish-release.mjs              sobe os arquivos para o rascunho
//   node ide/scripts/publish-release.mjs --publish    sobe e publica (aí o aviso chega em quem usa)
//   node ide/scripts/publish-release.mjs --dry-run    só mostra o que faria
//
// Fluxo completo em docs/RELEASE.md. Token: GITHUB_TOKEN ou GH_TOKEN (fine-grained, permissão
// "Contents: Read and write" no repositório). Sem token, pede ao Git Credential Manager.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { releaseNotes } from './release-notes.mjs';
import { installerNames } from './artifact-names.mjs';
import { verifyInstaller } from './artifact-extension.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const publish = args.includes('--publish');
const dryRun = args.includes('--dry-run');
const repoArg = (args.find((a) => a.startsWith('--repo=')) || '').slice(7);

function fail(msg) {
	console.error(`\n${msg}`);
	process.exit(1);
}

function git(...a) {
	const r = spawnSync('git', a, { cwd: root, encoding: 'utf8' });
	return r.status === 0 ? r.stdout.trim() : '';
}

function smokeLinux(archive) {
	const script = path.join(root, 'ide', 'scripts', 'smoke-linux.sh');
	let executable = 'bash';
	let args = [script, archive];
	if (process.platform === 'win32') {
		const toWslPath = (localPath) => {
			const r = spawnSync('wsl.exe', ['--exec', 'wslpath', '-a', localPath.replace(/\\/g, '/')], { encoding: 'utf8' });
			if (r.status !== 0 || !r.stdout?.trim()) fail('O teste da release Linux precisa de uma distribuição WSL disponível no Windows.');
			return r.stdout.trim();
		};
		executable = 'wsl.exe';
		args = ['--exec', 'bash', toWslPath(script), toWslPath(archive)];
	}
	console.log('\nTestando a Central e a extensão embutida no tarball Linux...');
	const result = spawnSync(executable, args, { cwd: root, stdio: 'inherit' });
	if (result.status !== 0) fail('O teste de interface do tarball Linux falhou. Confira a saída acima.');
}

function repoFromRemote() {
	const url = git('remote', 'get-url', 'origin');
	const m = /github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url);
	return m ? m[1] : '';
}

function token() {
	const env = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
	if (env) {
		return env.trim();
	}
	// Git Credential Manager: usa o login do GitHub já salvo (ou abre o login no navegador)
	const r = spawnSync('git', ['credential', 'fill'], { cwd: root, input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8' });
	const m = r.status === 0 && /^password=(.+)$/m.exec(r.stdout || '');
	return m ? m[1].trim() : '';
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const prerelease = version.includes('-');
const tag = `v${version}`;
const repo = repoArg || repoFromRemote();
if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
	fail('Não descobri o repositório pelo remote "origin". Passe --repo=dono/nome.');
}

// os instaladores precisam ter sido compilados com esta versão, senão quem baixar recebe a anterior
const dist = path.join(root, 'ide', 'dist');
const builtVersion = (dir) => {
	try {
		return JSON.parse(fs.readFileSync(path.join(root, 'ide', dir, 'resources', 'app', 'extensions', 'apotheosys', 'package.json'), 'utf8')).version;
	} catch {
		return null;
	}
};
const names = installerNames(version);
const vsixName = `apotheosys-${version}.vsix`;
const files = [
	{ name: names.user, file: path.join(dist, names.user), built: builtVersion('VSCode-win32-x64'), build: 'node ide/scripts/refresh.mjs --installer' },
	{ name: names.linux, file: path.join(dist, names.linux), built: builtVersion('VSCode-linux-x64'), build: 'node ide/scripts/installer-linux.mjs --skip-build' },
];
const problems = [];
for (const f of files) {
	if (!fs.existsSync(f.file)) {
		problems.push(`- falta ${path.relative(root, f.file)} (gere com: ${f.build})`);
		continue;
	}
	if (f.built !== version) {
		problems.push(`- ${f.name} foi compilado com a versão ${f.built || '?'}, não ${version} (gere de novo com: ${f.build})`);
	}
	try { await verifyInstaller(f.file); }
	catch (error) { problems.push(`- ${f.name}: ${error.message} (gere de novo com: ${f.build})`); }
}
if (problems.length) {
	fail(`Os arquivos da release não estão prontos:\n${problems.join('\n')}`);
}
if (!git('ls-remote', '--tags', 'origin', tag)) {
	fail(`A tag ${tag} ainda não está no GitHub. Rode: git tag ${tag} && git push origin ${tag}`);
}

console.log(`Repositório: ${repo}\nRelease:     ${tag}\nArquivos:`);
files.forEach((f) => console.log(`  ${f.name} (${(fs.statSync(f.file).size / 1048576).toFixed(1)} MB)`));
if (dryRun) {
	console.log(`\n--dry-run: nada foi enviado.${publish ? ' Com --publish a release seria publicada.' : ''}`);
	process.exit(0);
}

const auth = token();
if (!auth) {
	fail('Sem token do GitHub. Crie um token fine-grained com "Contents: Read and write" neste repositório e rode com GITHUB_TOKEN=... (ver docs/RELEASE.md).');
}
const headers = { Authorization: `Bearer ${auth}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'apotheosys-release' };

async function api(method, url, body) {
	const res = await fetch(url.startsWith('http') ? url : `https://api.github.com/repos/${repo}${url}`, {
		method,
		headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
		body: body ? JSON.stringify(body) : undefined,
	});
	if (res.status === 204) {
		return null;
	}
	const data = await res.json().catch(() => ({}));
	if (!res.ok) {
		throw new Error(`${method} ${url}: HTTP ${res.status} ${data.message || ''}`.trim());
	}
	return data;
}

// a API só lista rascunhos para quem tem acesso de escrita, então procura na lista em vez de /tags/
let release = (await api('GET', '/releases?per_page=50')).find((r) => r.tag_name === tag);
if (!release) {
	const latest = await api('GET', '/releases/latest').catch(() => null);
	const since = latest && latest.tag_name ? String(latest.tag_name).replace(/^v/, '') : null;
	const notes = releaseNotes(version, fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), since);
	if (!notes) {
		fail(`O CHANGELOG.md não tem a seção "## ${version}".`);
	}
	console.log('\nO rascunho não existia (o workflow Release não rodou?): criando agora.');
	release = await api('POST', '/releases', { tag_name: tag, name: `Apotheosys v${version}`, body: notes, draft: true, prerelease });
}

if (publish && !release.assets?.some(asset => asset.name === vsixName && asset.state === 'uploaded')) {
	fail(`O workflow Release ainda precisa anexar ${vsixName}. Rode o workflow para ${tag} antes de publicar.`);
}

smokeLinux(path.join(dist, names.linux));
for (const f of files) {
	const old = (release.assets || []).find((a) => a.name === f.name);
	if (old) {
		await api('DELETE', `/releases/assets/${old.id}`);
	}
	const size = fs.statSync(f.file).size;
	process.stdout.write(`\nEnviando ${f.name}...`);
	const t0 = Date.now();
	const res = await fetch(`https://uploads.github.com/repos/${repo}/releases/${release.id}/assets?name=${encodeURIComponent(f.name)}`, {
		method: 'POST',
		headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) },
		body: fs.createReadStream(f.file),
		duplex: 'half',
	});
	if (!res.ok) {
		const data = await res.json().catch(() => ({}));
		fail(`Falhou o envio de ${f.name}: HTTP ${res.status} ${data.message || ''}`);
	}
	process.stdout.write(` ok (${Math.round((Date.now() - t0) / 1000)} s)`);
}

if (publish) {
	release = await api('PATCH', `/releases/${release.id}`, { draft: false, prerelease, make_latest: prerelease ? 'false' : 'true' });
	const availability = prerelease ? 'Pré-release disponível para download manual.' : 'Quem usa o Apotheosys recebe o aviso na próxima checagem.';
	console.log(`\n\nPublicada: ${release.html_url}\n${availability}`);
} else {
	console.log(`\n\nArquivos no rascunho: ${release.html_url}\nConfira e publique com: node ide/scripts/publish-release.mjs --publish (ou pelo botão "Publish release" no GitHub).`);
}
