// Notas da release a partir do CHANGELOG.md: cabeçalho, o trecho da versão e a seção de download.
//   node ide/scripts/release-notes.mjs            versão do package.json, imprime no terminal
//   node ide/scripts/release-notes.mjs 2.6.0 notas.md
//   node ide/scripts/release-notes.mjs 2.6.1 notas.md 2.5.1   junta tudo depois da 2.5.1 (a última publicada)
// Sai com erro se o CHANGELOG não tiver a seção "## <versão>" (a release não sai sem notas).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { installerNames } from './artifact-names.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const { changelogSection, compareVersions, parseVersion } = require(path.join(root, 'updates.js'));

// since: a última versão PUBLICADA. As notas juntam todas as seções depois dela até esta, para quem
// pula versões (ou quando uma tag saiu sem release) ver tudo o que mudou.
function sectionsSince(changelog, version, since) {
	const versions = [...String(changelog || '').matchAll(/^##\s+v?(\S+)/gm)].map((m) => m[1]).filter(parseVersion);
	// sem a última publicada (ou inválida): só a seção desta versão
	const from = since && parseVersion(since) ? since : null;
	const wanted = versions.filter((v) => (from ? compareVersions(v, version) <= 0 && compareVersions(v, from) > 0 : v === version));
	if (!wanted.includes(version)) {
		return null;
	}
	if (wanted.length === 1) {
		return changelogSection(changelog, version);
	}
	return wanted.map((v) => `#### ${v}\n\n${changelogSection(changelog, v) || ''}`).join('\n\n');
}

export function releaseNotes(version, changelog, since) {
	const section = sectionsSince(changelog, version, since);
	if (!section) {
		return null;
	}
	const beta = version.includes('-');
	const names = installerNames(version);
	return [
		`## Apotheosys v${version}`,
		'',
		'IDE própria baseada no Code-OSS (e extensão para o VS Code), com Claude, Gemini e GPT trabalhando juntos como uma IA só.',
		'',
		'### Novidades',
		'',
		section,
		'',
		'### Download',
		'',
		'| Você usa | Baixe | Como instalar |',
		'|---|---|---|',
		`| Windows | \`${names.user}\` | Rode o instalador (não precisa de administrador). |`,
		beta
			? `| Linux x64 | \`${names.linux}\` | Extraia o pacote e execute \`./bin/apotheosys\`. |`
			: '| Linux x64 | nada: é um comando só | `curl -fsSL https://raw.githubusercontent.com/matheusplm/apotheosys-ide/main/install.sh \\| bash` (sem sudo; rodar de novo atualiza). |',
		`| Só a extensão, no seu VS Code | \`apotheosys-${version}.vsix\` | Comando "Extensions: Install from VSIX..." e recarregue a janela. |`,
		'',
		beta ? 'Prévia para teste com instalação manual.' : 'Quem já usa recebe o aviso dentro do Apotheosys, com o botão Baixar.',
		'',
	].join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const version = process.argv[2] || JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
	const notes = releaseNotes(version, fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), process.argv[4] || null);
	if (!notes) {
		console.error(`O CHANGELOG.md não tem a seção "## ${version}". Escreva as novidades antes de lançar.`);
		process.exit(1);
	}
	if (process.argv[3]) {
		fs.writeFileSync(process.argv[3], notes);
	} else {
		process.stdout.write(notes);
	}
}
