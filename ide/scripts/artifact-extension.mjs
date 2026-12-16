import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const files = [
	'package.json',
	'extension.js',
	'diagnostics.js',
	'gate.js',
	'ai-quick.js',
	'providers.js',
	'sessions.js',
	'checkpoints.js',
	'turn-review.js',
	'lib/file-lock.js',
	'lib/gate-context.js',
	'lib/model-benchmarks.js',
	'lib/model-policy.js',
	'lib/model-policy-store.js',
	'lib/codex-policy.js',
	'lib/codex-agents.js',
	'lib/delegation.js',
	'lib/project-environment.js',
	'lib/project-index/chunker.js',
	'lib/project-index/client.js',
	'lib/project-index/embedder.js',
	'lib/project-index/files.js',
	'lib/project-index/indexer.js',
	'lib/project-index/manager.js',
	'lib/project-index/paths.js',
	'lib/project-index/store.js',
	'lib/project-index/tokenizer.js',
	'lib/project-index/worker.js',
	'knowledge.js',
	'engines/agy-subagents.js',
	'engines/claude.js',
	'engines/codex.js',
	'engines/gemini.js',
	'engines/unified.js',
	'mcp/apotheosys-server.mjs',
	'mcp/claude-bridge.mjs',
	'mcp/codex-bridge.mjs',
	'mcp/gemini-agy.mjs',
	'mcp/lib/agent-writes.mjs',
	'mcp/lib/delegation-tree.mjs',
	'mcp/lib/server.mjs',
	'orchestrator/prompt.js',
	'media/main.js',
	'media/main.css',
	'media/chat/flow-graph.js',
	'media/chat/model-picker.js',
	'media/turn-review.js',
	'media/turn-review.css',
	'media/hub.js',
	'media/side.js',
	'media/shared/utils.js',
];

async function digest(file) {
	const hash = createHash('sha256');
	for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
	return hash.digest('hex');
}

async function extensionDigests(dir) {
	return Object.fromEntries(await Promise.all(files.map(async file => [file, await digest(path.join(dir, file))])));
}

export async function verifyExtension(dir) {
	const [expected, actual] = await Promise.all([extensionDigests(root), extensionDigests(dir)]);
	for (const file of files) {
		if (actual[file] !== expected[file]) throw new Error(`A extensão em ${dir} tem ${file} de outra compilação.`);
	}
	return actual;
}

export async function recordInstaller(file, extension) {
	const sha256 = await digest(file);
	fs.writeFileSync(`${file}.build.json`, JSON.stringify({ sha256, extension }, null, 2));
}

export async function verifyInstaller(file) {
	const record = JSON.parse(fs.readFileSync(`${file}.build.json`, 'utf8'));
	const [sha256, extension] = await Promise.all([digest(file), extensionDigests(root)]);
	if (record.sha256 !== sha256 || files.some(name => record.extension?.[name] !== extension[name])) {
		throw new Error(`${path.basename(file)} foi gerado com outro código ou foi alterado depois da compilação.`);
	}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	await verifyExtension(path.resolve(process.argv[2]));
}
