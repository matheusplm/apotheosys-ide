import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ideDir = path.resolve(__dirname, '..');
const repoRoot = path.resolve(ideDir, '..');
const vscodeDir = path.join(ideDir, 'vscode');

function assertExists(targetPath, label) {
	if (!fs.existsSync(targetPath)) {
		throw new Error(`${label} nao encontrado em ${targetPath}`);
	}
}

function detectEol(content) {
	return content.includes('\r\n') ? '\r\n' : '\n';
}

function mergeProductJson() {
	const targetPath = path.join(vscodeDir, 'product.json');
	const basePath = path.join(vscodeDir, 'product.base.json');
	const overridePath = path.join(ideDir, 'product.json');

	assertExists(targetPath, 'ide/vscode/product.json');
	assertExists(overridePath, 'ide/product.json');

	if (!fs.existsSync(basePath)) {
		fs.copyFileSync(targetPath, basePath);
	}

	const baseProduct = JSON.parse(fs.readFileSync(basePath, 'utf8'));
	const overrideProduct = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
	const merged = {
		...baseProduct,
		...overrideProduct
	};

	fs.writeFileSync(targetPath, `${JSON.stringify(merged, null, '\t')}\n`, 'utf8');
	return { targetPath, basePath };
}

function copyNativeSources() {
	const files = [
		{
			src: path.join(ideDir, 'src', 'apotheosys-platform', 'apotheosysBridgeMainService.ts'),
			dest: path.join(vscodeDir, 'src', 'vs', 'platform', 'apotheosys', 'electron-main', 'apotheosysBridgeMainService.ts')
		},
		{
			src: path.join(ideDir, 'src', 'apotheosys-platform', 'apotheosysBrowserExtensions.ts'),
			dest: path.join(vscodeDir, 'src', 'vs', 'platform', 'apotheosys', 'electron-main', 'apotheosysBrowserExtensions.ts')
		},
		{
			src: path.join(ideDir, 'src', 'apotheosys-platform', 'apotheosysBrowserProfiles.ts'),
			dest: path.join(vscodeDir, 'src', 'vs', 'platform', 'apotheosys', 'electron-main', 'apotheosysBrowserProfiles.ts')
		},
		{
			src: path.join(ideDir, 'src', 'apotheosys-workbench', 'apotheosysIde.contribution.ts'),
			dest: path.join(vscodeDir, 'src', 'vs', 'workbench', 'contrib', 'apotheosys', 'browser', 'apotheosysIde.contribution.ts')
		},
		{
			src: path.join(ideDir, 'src', 'apotheosys-workbench', 'apotheosysLayouts.contribution.ts'),
			dest: path.join(vscodeDir, 'src', 'vs', 'workbench', 'contrib', 'apotheosys', 'browser', 'apotheosysLayouts.contribution.ts')
		},
		{
			src: path.join(ideDir, 'src', 'apotheosys-workbench', 'media', 'apotheosysLayouts.css'),
			dest: path.join(vscodeDir, 'src', 'vs', 'workbench', 'contrib', 'apotheosys', 'browser', 'media', 'apotheosysLayouts.css')
		}
	];

	for (const entry of files) {
		assertExists(entry.src, path.basename(entry.src));
		fs.mkdirSync(path.dirname(entry.dest), { recursive: true });
		fs.copyFileSync(entry.src, entry.dest);
	}

	return files.map(f => f.dest);
}

function patchWorkbenchDesktopMain() {
	const filePath = path.join(vscodeDir, 'src', 'vs', 'workbench', 'workbench.desktop.main.ts');
	assertExists(filePath, 'workbench.desktop.main.ts');

	let content = fs.readFileSync(filePath, 'utf8');
	const eol = detectEol(content);
	const anchor = `export { main } from './electron-browser/desktop.main.js';`;
	const importLines = [
		`import './contrib/apotheosys/browser/apotheosysIde.contribution.js';`,
		`import './contrib/apotheosys/browser/apotheosysLayouts.contribution.js';`
	];
	let changed = false;

	for (const importLine of importLines) {
		if (content.includes(importLine)) {
			continue;
		}
		if (!content.includes(anchor)) {
			throw new Error(`Ancora nao encontrada em ${filePath}`);
		}
		content = content.replace(anchor, `${importLine}${eol}${eol}${anchor}`);
		changed = true;
	}

	if (changed) {
		fs.writeFileSync(filePath, content, 'utf8');
	}
	return { filePath, status: changed ? 'aplicado' : 'ja aplicado' };
}

function patchElectronMainApp() {
	const filePath = path.join(vscodeDir, 'src', 'vs', 'code', 'electron-main', 'app.ts');
	assertExists(filePath, 'electron-main/app.ts');

	let content = fs.readFileSync(filePath, 'utf8');
	const eol = detectEol(content);
	let changed = false;

	const importLine = `import { ApotheosysBridgeMainService } from '../../platform/apotheosys/electron-main/apotheosysBridgeMainService.js';`;
	if (!content.includes(importLine)) {
		const importAnchor = `import { UserDataProfilesHandler } from '../../platform/userDataProfile/electron-main/userDataProfilesHandler.js';`;
		if (!content.includes(importAnchor)) {
			throw new Error(`Ancora de import nao encontrada em ${filePath}`);
		}
		content = content.replace(importAnchor, `${importAnchor}${eol}${importLine}`);
		changed = true;
	}

	const registerLine = `\t\tthis._register(appInstantiationService.createInstance(ApotheosysBridgeMainService));`;
	if (!content.includes('createInstance(ApotheosysBridgeMainService)')) {
		const registerAnchor = `\t\tthis._register(appInstantiationService.createInstance(UserDataProfilesHandler));`;
		if (!content.includes(registerAnchor)) {
			throw new Error(`Ancora de inicializacao nao encontrada em ${filePath}`);
		}
		content = content.replace(registerAnchor, `${registerAnchor}${eol}${registerLine}`);
		changed = true;
	}

	if (changed) {
		fs.writeFileSync(filePath, content, 'utf8');
	}

	return { filePath, status: changed ? 'aplicado' : 'ja aplicado' };
}

function patchBrowserSession() {
	const filePath = path.join(vscodeDir, 'src', 'vs', 'platform', 'browserView', 'electron-main', 'browserSession.ts');
	assertExists(filePath, 'browserView/electron-main/browserSession.ts');

	let content = fs.readFileSync(filePath, 'utf8');
	const eol = detectEol(content);
	let changed = false;

	const importLines = [
		`import { loadApotheosysBrowserExtensions } from '../../apotheosys/electron-main/apotheosysBrowserExtensions.js';`,
		`import { getActiveBrowserProfileStoragePath } from '../../apotheosys/electron-main/apotheosysBrowserProfiles.js';`
	];
	const importAnchor = `import { ISandboxNetworkRestrictions } from '../../sandbox/common/sandboxSettingsResolutionHelper.js';`;
	for (const importLine of importLines) {
		if (content.includes(importLine)) {
			continue;
		}
		if (!content.includes(importAnchor)) {
			throw new Error(`Ancora de import nao encontrada em ${filePath}`);
		}
		content = content.replace(importAnchor, `${importAnchor}${eol}${importLine}`);
		changed = true;
	}

	const profileAnchor = `		const electronSession = session.fromPartition('persist:vscode-browser');\n		return BrowserSession._bySession.get(electronSession)\n			?? instantiationService.createInstance(BrowserSession, 'global', electronSession, BrowserViewStorageScope.Global, undefined, undefined);`.replace(/\n/g, eol);
	const profileReplacement = `		const profilePath = getActiveBrowserProfileStoragePath();\n		const electronSession = profilePath ? session.fromPath(profilePath) : session.fromPartition('persist:vscode-browser');\n		const id = profilePath ? \`global:\${profilePath}\` : 'global';\n		return BrowserSession._bySession.get(electronSession)\n			?? instantiationService.createInstance(BrowserSession, id, electronSession, BrowserViewStorageScope.Global, undefined, undefined);`.replace(/\n/g, eol);
	if (!content.includes('getActiveBrowserProfileStoragePath()') || content.includes(profileAnchor)) {
		if (!content.includes(profileAnchor)) {
			throw new Error(`Ancora do perfil global nao encontrada em ${filePath}`);
		}
		content = content.replace(profileAnchor, profileReplacement);
		changed = true;
	}

	const configureAnchor = `	private configure(): void {${eol}		this._permissions.configure(this.electronSession);`;
	const configureReplacement = `	private configure(): void {${eol}		void loadApotheosysBrowserExtensions(this.electronSession, this.storageScope === BrowserViewStorageScope.Agent);${eol}		this._permissions.configure(this.electronSession);`;
	if (!content.includes('loadApotheosysBrowserExtensions(this.electronSession')) {
		if (!content.includes(configureAnchor)) {
			throw new Error(`Ancora de configure() nao encontrada em ${filePath}`);
		}
		content = content.replace(configureAnchor, configureReplacement);
		changed = true;
	}

	if (changed) {
		fs.writeFileSync(filePath, content, 'utf8');
	}
	return changed ? 'aplicado' : 'ja aplicado';
}

function copyExtensionBuiltin() {
	const destDir = path.join(vscodeDir, 'extensions', 'apotheosys');
	const excludedDirs = new Set([
		'ide',
		'test',
		'docs',
		'.git',
		'node_modules',
		'.vscode-test',
		'.apotheosys',
		'.claude',
		'.agents',
		'.codex',
		'.aws',
		'.index-runtime-cache'
	]);

	fs.rmSync(destDir, { recursive: true, force: true });
	fs.mkdirSync(destDir, { recursive: true });

	let copiedFiles = 0;

	function copyTree(srcCurrent, destCurrent, isRoot) {
		const entries = fs.readdirSync(srcCurrent, { withFileTypes: true });
		for (const entry of entries) {
			if (isRoot && entry.isDirectory() && excludedDirs.has(entry.name)) {
				continue;
			}
			// o runtime do índice (index-runtime/node_modules) vai junto: é o ONNX Runtime da plataforma
			const ortModules = entry.name === 'node_modules' && path.basename(srcCurrent) === 'index-runtime' && path.dirname(srcCurrent) === repoRoot;
			if (entry.isDirectory() && (entry.name === '.git' || (entry.name === 'node_modules' && !ortModules))) {
				continue;
			}
			if (entry.isFile() && entry.name.toLowerCase().endsWith('.vsix')) {
				continue;
			}
			if (entry.isFile() && (entry.name === '.env' || entry.name.startsWith('.env.'))) continue;

			const srcPath = path.join(srcCurrent, entry.name);
			const destPath = path.join(destCurrent, entry.name);

			if (entry.isDirectory()) {
				fs.mkdirSync(destPath, { recursive: true });
				copyTree(srcPath, destPath, false);
			} else if (entry.isFile()) {
				fs.copyFileSync(srcPath, destPath);
				copiedFiles += 1;
			}
		}
	}

	copyTree(repoRoot, destDir, true);
	return { destDir, copiedFiles };
}

function pngToIco(pngBuffer) {
	const width = pngBuffer.readUInt32BE(16);
	const height = pngBuffer.readUInt32BE(20);
	const header = Buffer.alloc(22);
	header.writeUInt16LE(0, 0);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(1, 4);
	header.writeUInt8(width >= 256 ? 0 : width, 6);
	header.writeUInt8(height >= 256 ? 0 : height, 7);
	header.writeUInt8(0, 8);
	header.writeUInt8(0, 9);
	header.writeUInt16LE(1, 10);
	header.writeUInt16LE(32, 12);
	header.writeUInt32LE(pngBuffer.length, 14);
	header.writeUInt32LE(22, 18);
	return Buffer.concat([header, pngBuffer]);
}

function icoEntryCount(buffer) {
	if (buffer.length < 6 || buffer.readUInt16LE(2) !== 1) {
		return 0;
	}
	return buffer.readUInt16LE(4);
}

function applyIcons() {
	const pngSrc = path.join(repoRoot, 'media', 'logo.png');
	const svgSrc = path.join(repoRoot, 'media', 'icon.svg');
	if (!fs.existsSync(pngSrc)) {
		return null;
	}
	const assetsDir = path.join(ideDir, 'assets');
	fs.mkdirSync(assetsDir, { recursive: true });
	const icoAsset = path.join(assetsDir, 'apotheosys.ico');
	const existing = fs.existsSync(icoAsset) ? fs.readFileSync(icoAsset) : null;
	const icoBuf = existing && icoEntryCount(existing) > 1 ? existing : pngToIco(fs.readFileSync(pngSrc));
	if (icoBuf !== existing) {
		fs.writeFileSync(icoAsset, icoBuf);
	}
	const win32Dir = path.join(vscodeDir, 'resources', 'win32');
	if (fs.existsSync(win32Dir)) {
		fs.writeFileSync(path.join(win32Dir, 'code.ico'), icoBuf);
		fs.copyFileSync(pngSrc, path.join(win32Dir, 'code_150x150.png'));
		fs.copyFileSync(pngSrc, path.join(win32Dir, 'code_70x70.png'));
	}
	const linuxPng = path.join(vscodeDir, 'resources', 'linux', 'code.png');
	if (fs.existsSync(path.dirname(linuxPng))) {
		fs.copyFileSync(pngSrc, linuxPng);
	}
	if (fs.existsSync(svgSrc)) {
		const svg = fs.readFileSync(svgSrc, 'utf8').replace('<svg ', '<svg opacity="0.22" ');
		const editorMedia = path.join(vscodeDir, 'src', 'vs', 'workbench', 'browser', 'parts', 'editor', 'media');
		for (const variant of ['dark', 'light', 'hcDark', 'hcLight']) {
			const target = path.join(editorMedia, `letterpress-${variant}.svg`);
			if (fs.existsSync(target)) {
				fs.writeFileSync(target, svg, 'utf8');
			}
		}
		const codeIcon = path.join(vscodeDir, 'src', 'vs', 'workbench', 'browser', 'media', 'code-icon.svg');
		if (fs.existsSync(codeIcon)) {
			fs.writeFileSync(codeIcon, fs.readFileSync(svgSrc, 'utf8'), 'utf8');
		}
	}
	return icoAsset;
}

function copyThemeBuiltin() {
	const srcDir = path.join(ideDir, 'src', 'apotheosys-theme');
	const destDir = path.join(vscodeDir, 'extensions', 'apotheosys-theme');
	const baseThemes = path.join(vscodeDir, 'extensions', 'theme-defaults', 'themes');
	assertExists(srcDir, 'ide/src/apotheosys-theme');
	fs.rmSync(destDir, { recursive: true, force: true });
	fs.cpSync(srcDir, destDir, { recursive: true });
	for (const file of ['2026-dark.json', 'dark_modern.json', 'dark_plus.json', 'dark_vs.json']) {
		fs.copyFileSync(path.join(baseThemes, file), path.join(destDir, 'themes', file));
	}
	return destDir;
}

function replaceOnce(filePath, search, replacement, marker) {
	assertExists(filePath, path.basename(filePath));
	const content = fs.readFileSync(filePath, 'utf8');
	if (content.includes(marker)) {
		return 'ja aplicado';
	}
	if (!content.includes(search)) {
		throw new Error(`Ancora nao encontrada em ${filePath}`);
	}
	fs.writeFileSync(filePath, content.replace(search, replacement), 'utf8');
	return 'aplicado';
}

// O desinstalador encerra o worker do índice interno e apaga só a pasta de dados dele, que é
// recriável e marcada com .apotheosys-index (o mesmo caminho de lib/project-index/paths.js).
const UNINSTALL_INDEX_PROC = [
	'// Apotheosys: encerra os workers do indice interno e apaga so a pasta de dados dele (dados recriaveis)',
	'procedure ApotheosysKillIndexWorker(InfoFile: String);',
	'var',
	'  Pid: String;',
	'  Content: AnsiString;',
	'  P, I, ResultCode: Integer;',
	'begin',
	'  if not LoadStringFromFile(InfoFile, Content) then',
	'    exit;',
	"  P := Pos('\"pid\":', Content);",
	'  if P = 0 then',
	'    exit;',
	'  I := P + 6;',
	"  Pid := '';",
	"  while (I <= Length(Content)) and (Content[I] >= '0') and (Content[I] <= '9') do begin",
	'    Pid := Pid + Content[I];',
	'    I := I + 1;',
	'  end;',
	'  // so encerra se o PID ainda for um processo da IDE (o worker roda com o executavel dela)',
	"  if Pid <> '' then",
	"    Exec(ExpandConstant('{sys}\\taskkill.exe'), '/F /FI \"PID eq ' + Pid + '\" /FI \"IMAGENAME eq {#ExeBasename}.exe\"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);",
	'end;',
	'',
	'procedure ApotheosysRemoveProjectIndex();',
	'var',
	'  Dir: String;',
	'  FindRec: TFindRec;',
	'begin',
	"  Dir := ExpandConstant('{localappdata}\\Apotheosys\\project-index');",
	"  ApotheosysKillIndexWorker(Dir + '\\worker.json');",
	'  // um worker por perfil da IDE',
	"  if FindFirst(Dir + '\\profiles\\*', FindRec) then begin",
	'    try',
	'      repeat',
	"        if (FindRec.Name <> '.') and (FindRec.Name <> '..') and ((FindRec.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0) then",
	"          ApotheosysKillIndexWorker(Dir + '\\profiles\\' + FindRec.Name + '\\worker.json');",
	'      until not FindNext(FindRec);',
	'    finally',
	'      FindClose(FindRec);',
	'    end;',
	'  end;',
	'  // repositorios, worktrees, conversas e configuracoes ficam fora desta pasta e nao sao tocados',
	"  if FileExists(Dir + '\\.apotheosys-index') then",
	'    DelTree(Dir, True, True, True);',
	'  // a pasta Apotheosys do LOCALAPPDATA sai só se ficou vazia',
	"  RemoveDir(ExpandConstant('{localappdata}\\Apotheosys'));",
	'end;',
	'',
].join('\n');

function patchUninstallProjectIndex() {
	const iss = path.join(vscodeDir, 'build', 'win32', 'code.iss');
	// versão anterior do bloco do índice (um worker só, ou sem limpar a pasta-mãe): troca pelo atual
	const content = fs.readFileSync(iss, 'utf8');
	const start = content.search(/\/\/ Apotheosys: encerra (o worker|os workers) do indice interno/);
	if (start >= 0 && !content.includes(UNINSTALL_INDEX_PROC)) {
		const end = content.indexOf('procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);', start);
		if (end < 0) {
			throw new Error(`Bloco antigo do indice sem fim em ${iss}`);
		}
		fs.writeFileSync(iss, content.slice(0, start) + UNINSTALL_INDEX_PROC + '\n' + content.slice(end), 'utf8');
	}
	return [
		replaceOnce(iss, 'procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);', UNINSTALL_INDEX_PROC + '\nprocedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);', 'procedure ApotheosysKillIndexWorker('),
		replaceOnce(iss, '  if CurUninstallStep <> usUninstall then begin\n    exit;\n  end;\n', '  if CurUninstallStep <> usUninstall then begin\n    exit;\n  end;\n  ApotheosysRemoveProjectIndex();\n', '  ApotheosysRemoveProjectIndex();\n'),
	].join(', ');
}

function patchLowMemoryBuild() {
	const buildDir = path.join(vscodeDir, 'build');
	return [
		replaceOnce(
			path.join(buildDir, 'next', 'index.ts'),
			'\tif (mobile) {\n\t\tfor (const entryPoint of allEntryPoints) {',
			`\tif (mobile || process.env['APOTHEOSYS_LOW_MEMORY_BUNDLE'] === '1') {\n\t\tfor (const entryPoint of allEntryPoints) {`,
			'APOTHEOSYS_LOW_MEMORY_BUNDLE'
		),
		replaceOnce(
			path.join(buildDir, 'next', 'bundle.ts'),
			`\t\tsourcemap: 'linked',`,
			`\t\tsourcemap: process.env['APOTHEOSYS_NO_SOURCEMAPS'] === '1' ? false : 'linked',`,
			'APOTHEOSYS_NO_SOURCEMAPS'
		),
		replaceOnce(
			path.join(buildDir, 'lib', 'esbuild.ts'),
			`\t\t\targs.push('--mangle-privates');`,
			`\t\t\tif (process.env['APOTHEOSYS_NO_MANGLE'] !== '1') {\n\t\t\t\targs.push('--mangle-privates');\n\t\t\t}`,
			'APOTHEOSYS_NO_MANGLE'
		),
		replaceOnce(
			path.join(buildDir, 'gulpfile.vscode.ts'),
			`\t\tif (platform === 'win32') {\n\t\t\tpackageTasks.push(patchWin32DependenciesTask(destinationFolderName));`,
			`\t\tif (platform === 'win32' && process.env['APOTHEOSYS_SKIP_WIN32_SIGNING'] !== '1') {\n\t\t\tpackageTasks.push(patchWin32DependenciesTask(destinationFolderName));`,
			'APOTHEOSYS_SKIP_WIN32_SIGNING'
		)
	].join(', ');
}

function patchEditorDropTarget() {
	const filePath = path.join(vscodeDir, 'src', 'vs', 'workbench', 'browser', 'parts', 'editor', 'editorDropTarget.ts');
	const eol = detectEol(fs.readFileSync(filePath, 'utf8'));
	return [
		replaceOnce(
			filePath,
			`import { DraggedEditorGroupIdentifier, DraggedEditorIdentifier, extractTreeDropData, InputDropTargetHints, isContentDropTarget, isInputDropTarget, isPassThroughModifierHeld, PASS_THROUGH_MODIFIER_LABEL, registerPassThroughDropTarget, ResourcesDropHandler } from '../../dnd.js';`,
			`import { DraggedCompositeIdentifier, DraggedEditorGroupIdentifier, DraggedEditorIdentifier, DraggedViewIdentifier, extractTreeDropData, InputDropTargetHints, isContentDropTarget, isInputDropTarget, isPassThroughModifierHeld, PASS_THROUGH_MODIFIER_LABEL, registerPassThroughDropTarget, ResourcesDropHandler } from '../../dnd.js';${eol}import { ICommandService } from '../../../../platform/commands/common/commands.js';`,
			'DraggedViewIdentifier'
		),
		replaceOnce(
			filePath,
			`class DropOverlay extends Themable {`,
			`const APOTHEOSYS_CHAT_VIEW_ID = 'apotheosys.chat';${eol}const APOTHEOSYS_CHAT_CONTAINER_ID = 'workbench.view.extension.apotheosys';${eol}const APOTHEOSYS_TAB_MIME = 'application/vnd.apotheosys.tab';${eol}${eol}function isApotheosysTabDrag(e: DragEvent): boolean {${eol}\treturn containsDragType(e, APOTHEOSYS_TAB_MIME);${eol}}${eol}${eol}function isApotheosysChatDrag(${eol}\tviewTransfer: LocalSelectionTransfer<DraggedViewIdentifier>,${eol}\tcompositeTransfer: LocalSelectionTransfer<DraggedCompositeIdentifier>${eol}): boolean {${eol}\tif (viewTransfer.hasData(DraggedViewIdentifier.prototype)) {${eol}\t\tconst data = viewTransfer.getData(DraggedViewIdentifier.prototype);${eol}\t\tif (Array.isArray(data) && data.some(d => d.id === APOTHEOSYS_CHAT_VIEW_ID)) {${eol}\t\t\treturn true;${eol}\t\t}${eol}\t}${eol}\tif (compositeTransfer.hasData(DraggedCompositeIdentifier.prototype)) {${eol}\t\tconst data = compositeTransfer.getData(DraggedCompositeIdentifier.prototype);${eol}\t\tif (Array.isArray(data) && data.some(d => d.id === APOTHEOSYS_CHAT_CONTAINER_ID)) {${eol}\t\t\treturn true;${eol}\t\t}${eol}\t}${eol}\treturn false;${eol}}${eol}${eol}class DropOverlay extends Themable {`,
			'APOTHEOSYS_TAB_MIME'
		),
		replaceOnce(
			filePath,
			`\tprivate readonly treeItemsTransfer = LocalSelectionTransfer.getInstance<DraggedTreeItemsIdentifier>();`,
			`\tprivate readonly treeItemsTransfer = LocalSelectionTransfer.getInstance<DraggedTreeItemsIdentifier>();${eol}\tprivate readonly viewTransfer = LocalSelectionTransfer.getInstance<DraggedViewIdentifier>();${eol}\tprivate readonly compositeTransfer = LocalSelectionTransfer.getInstance<DraggedCompositeIdentifier>();`,
			'private readonly compositeTransfer'
		),
		replaceOnce(
			filePath,
			`\t\tif (!isDraggingEditor && !isDraggingGroup && e.dataTransfer) {${eol}\t\t\te.dataTransfer.dropEffect = 'copy';${eol}\t\t}`,
			`\t\tconst isDraggingApotheosys = isApotheosysTabDrag(e) || isApotheosysChatDrag(this.viewTransfer, this.compositeTransfer);${eol}\t\tif (isDraggingApotheosys && e.dataTransfer) {${eol}\t\t\te.dataTransfer.dropEffect = 'move';${eol}\t\t} else if (!isDraggingEditor && !isDraggingGroup && e.dataTransfer) {${eol}\t\t\te.dataTransfer.dropEffect = 'copy';${eol}\t\t}`,
			'isDraggingApotheosys'
		),
		replaceOnce(
			filePath,
			`\t\t\tthis.treeItemsTransfer.clearData(DraggedTreeItemsIdentifier.prototype);${eol}\t\t}`,
			`\t\t\tthis.treeItemsTransfer.clearData(DraggedTreeItemsIdentifier.prototype);${eol}\t\t}${eol}${eol}\t\telse if (isApotheosysTabDrag(event)) {${eol}\t\t\tconst tabId = event.dataTransfer?.getData(APOTHEOSYS_TAB_MIME) || '';${eol}\t\t\tconst targetGroup = ensureTargetGroup();${eol}\t\t\tthis.editorGroupService.activateGroup(targetGroup);${eol}\t\t\tvoid this.instantiationService.invokeFunction(accessor => accessor.get(ICommandService).executeCommand('apotheosys.openInEditor', { channelId: tabId }));${eol}\t\t}${eol}${eol}\t\telse if (isApotheosysChatDrag(this.viewTransfer, this.compositeTransfer)) {${eol}\t\t\tthis.viewTransfer.clearData(DraggedViewIdentifier.prototype);${eol}\t\t\tthis.compositeTransfer.clearData(DraggedCompositeIdentifier.prototype);${eol}\t\t\tconst targetGroup = ensureTargetGroup();${eol}\t\t\tthis.editorGroupService.activateGroup(targetGroup);${eol}\t\t\tvoid this.instantiationService.invokeFunction(accessor => accessor.get(ICommandService).executeCommand('apotheosys.openInEditor'));${eol}\t\t}`,
			'channelId: tabId'
		),
		replaceOnce(
			filePath,
			`\tprivate counter = 0;${eol}${eol}\tprivate readonly editorTransfer = LocalSelectionTransfer.getInstance<DraggedEditorIdentifier>();${eol}\tprivate readonly groupTransfer = LocalSelectionTransfer.getInstance<DraggedEditorGroupIdentifier>();`,
			`\tprivate counter = 0;${eol}${eol}\tprivate readonly editorTransfer = LocalSelectionTransfer.getInstance<DraggedEditorIdentifier>();${eol}\tprivate readonly groupTransfer = LocalSelectionTransfer.getInstance<DraggedEditorGroupIdentifier>();${eol}\tprivate readonly viewTransfer = LocalSelectionTransfer.getInstance<DraggedViewIdentifier>();${eol}\tprivate readonly compositeTransfer = LocalSelectionTransfer.getInstance<DraggedCompositeIdentifier>();`,
			`\tprivate counter = 0;${eol}${eol}\tprivate readonly editorTransfer = LocalSelectionTransfer.getInstance<DraggedEditorIdentifier>();${eol}\tprivate readonly groupTransfer = LocalSelectionTransfer.getInstance<DraggedEditorGroupIdentifier>();${eol}\tprivate readonly viewTransfer`
		),
		replaceOnce(
			filePath,
			`\t\tif (${eol}\t\t\t!this.editorTransfer.hasData(DraggedEditorIdentifier.prototype) &&${eol}\t\t\t!this.groupTransfer.hasData(DraggedEditorGroupIdentifier.prototype) &&${eol}\t\t\tevent.dataTransfer${eol}\t\t) {`,
			`\t\tif (${eol}\t\t\t!this.editorTransfer.hasData(DraggedEditorIdentifier.prototype) &&${eol}\t\t\t!this.groupTransfer.hasData(DraggedEditorGroupIdentifier.prototype) &&${eol}\t\t\t!isApotheosysTabDrag(event) &&${eol}\t\t\t!isApotheosysChatDrag(this.viewTransfer, this.compositeTransfer) &&${eol}\t\t\tevent.dataTransfer${eol}\t\t) {`,
			'!isApotheosysTabDrag(event)'
		),
		replaceOnce(
			filePath,
			`\tif (!isDraggingGroup && !this.editorTransfer.hasData(DraggedEditorIdentifier.prototype)) {`,
			`\tif (!isDraggingGroup && !this.editorTransfer.hasData(DraggedEditorIdentifier.prototype) && !isApotheosysTabDrag(event) && !isApotheosysChatDrag(this.viewTransfer, this.compositeTransfer)) {`,
			'!isApotheosysTabDrag(event) && !isApotheosysChatDrag'
		)
	].join(', ');
}

function patchAuxiliaryBarPart() {
	const filePath = path.join(vscodeDir, 'src', 'vs', 'workbench', 'browser', 'parts', 'auxiliarybar', 'auxiliaryBarPart.ts');
	const eol = detectEol(fs.readFileSync(filePath, 'utf8'));
	return [
		replaceOnce(
			filePath,
			`\t\t\t{${eol}\t\t\t\thasTitle: true,${eol}\t\t\t\ttrailingSeparator: true,${eol}\t\t\t\tborderWidth: () => (this.getColor(SIDE_BAR_BORDER) || this.getColor(contrastBorder)) ? 1 : 0,${eol}\t\t\t},`,
			`\t\t\t{${eol}\t\t\t\thasTitle: true,${eol}\t\t\t\ttrailingSeparator: true,${eol}\t\t\t\tborderWidth: () => (this.getColor(SIDE_BAR_BORDER) || this.getColor(contrastBorder)) ? 1 : 0,${eol}\t\t\t\ttitleHeight: () => (this.getActiveComposite()?.getId() === 'workbench.view.extension.apotheosys' && !(this.shouldShowCompositeBar() && this.getCompositeBarPosition() === CompositeBarPosition.TITLE)) ? 0 : undefined,${eol}\t\t\t},`,
			'titleHeight: () => (this.getActiveComposite()'
		),
		replaceOnce(
			filePath,
			`\t\tthis._register(this.visibleViewContainersTracker.onDidChange((e) => this.onDidChangeAutoHideViewContainers(e)));`,
			`\t\tthis._register(this.visibleViewContainersTracker.onDidChange((e) => this.onDidChangeAutoHideViewContainers(e)));${eol}\t\tthis._register(this.onDidPaneCompositeOpen(() => {${eol}\t\t\tthis.updateCompositeBar();${eol}\t\t\tconst d = this.getRelayoutDimension();${eol}\t\t\tif (d && this.contentPosition) {${eol}\t\t\t\tthis.layout(d.width, d.height, this.contentPosition.top, this.contentPosition.left);${eol}\t\t\t}${eol}\t\t}));`,
			'this.onDidPaneCompositeOpen'
		),
		replaceOnce(
			filePath,
			`\tprivate onDidChangeAutoHideViewContainers(e: { before: number; after: number }): void {${eol}\t\tconst autoHide = this.configurationService.getValue<boolean>(LayoutSettings.ACTIVITY_BAR_AUTO_HIDE);${eol}\t\tif (autoHide && this.configuration.position !== ActivityBarPosition.HIDDEN) {`,
			`\tprivate onDidChangeAutoHideViewContainers(e: { before: number; after: number }): void {${eol}\t\tif (this.configuration.position !== ActivityBarPosition.HIDDEN) {`,
			`\tprivate onDidChangeAutoHideViewContainers(e: { before: number; after: number }): void {${eol}\t\tif (this.configuration.position !== ActivityBarPosition.HIDDEN) {`
		),
		replaceOnce(
			filePath,
			`\t\tif (this.configurationService.getValue<boolean>(LayoutSettings.ACTIVITY_BAR_AUTO_HIDE) && this.visibleViewContainersTracker.visibleCount <= 1) {${eol}\t\t\treturn false;${eol}\t\t}`,
			`\t\tif (this.visibleViewContainersTracker.visibleCount <= 1) {${eol}\t\t\treturn false;${eol}\t\t}`,
			`\t\tif (this.visibleViewContainersTracker.visibleCount <= 1) {`
		)
	].join(', ');
}

function patchSidebarPart() {
	const filePath = path.join(vscodeDir, 'src', 'vs', 'workbench', 'browser', 'parts', 'sidebar', 'sidebarPart.ts');
	const eol = detectEol(fs.readFileSync(filePath, 'utf8'));
	return [
		replaceOnce(
			filePath,
			`\t\t\t{ hasTitle: true, trailingSeparator: false, borderWidth: () => (this.getColor(SIDE_BAR_BORDER) || this.getColor(contrastBorder)) ? 1 : 0 },`,
			`\t\t\t{${eol}\t\t\t\thasTitle: true,${eol}\t\t\t\ttrailingSeparator: false,${eol}\t\t\t\tborderWidth: () => (this.getColor(SIDE_BAR_BORDER) || this.getColor(contrastBorder)) ? 1 : 0,${eol}\t\t\t\ttitleHeight: () => (this.getActiveComposite()?.getId() === 'workbench.view.extension.apotheosys' && !(this.shouldShowCompositeBar() && this.getCompositeBarPosition() === CompositeBarPosition.TITLE)) ? 0 : undefined,${eol}\t\t\t},`,
			'titleHeight: () => (this.getActiveComposite()'
		),
		replaceOnce(
			filePath,
			`\t\tthis._register(this.visibleViewContainersTracker.onDidChange((e) => this.onDidChangeAutoHideViewContainers(e)));`,
			`\t\tthis._register(this.visibleViewContainersTracker.onDidChange((e) => this.onDidChangeAutoHideViewContainers(e)));${eol}\t\tthis._register(this.onDidPaneCompositeOpen(() => {${eol}\t\t\tconst d = this.getRelayoutDimension();${eol}\t\t\tif (d && this.contentPosition) {${eol}\t\t\t\tthis.layout(d.width, d.height, this.contentPosition.top, this.contentPosition.left);${eol}\t\t\t}${eol}\t\t}));`,
			'this.onDidPaneCompositeOpen'
		)
	].join(', ');
}

function main() {
	assertExists(vscodeDir, 'Diretorio ide/vscode');

	const product = mergeProductJson();
	const copiedSources = copyNativeSources();
	const workbenchPatch = patchWorkbenchDesktopMain();
	const appPatch = patchElectronMainApp();
	const dropTargetPatch = patchEditorDropTarget();
	const auxBarPatch = patchAuxiliaryBarPart();
	const sideBarPatch = patchSidebarPart();
	const browserSessionPatch = patchBrowserSession();
	const extResult = copyExtensionBuiltin();
	const icoAsset = applyIcons();
	const themeDir = copyThemeBuiltin();
	const lowMemoryPatch = patchLowMemoryBuild();
	const installerPatch = replaceOnce(
		path.join(vscodeDir, 'build', 'win32', 'code.iss'),
		'Excludes: "\\CodeSignSummary*.md,',
		'Excludes: "\\debug.log,\\resources\\app\\.apotheosys-backup-*,\\resources\\app\\.apotheosys-backup-*\\*,\\CodeSignSummary*.md,',
		'\\resources\\app\\.apotheosys-backup-*'
	);

	const uninstallIndexPatch = patchUninstallProjectIndex();

	console.log('Patches da Apotheosys IDE aplicados com sucesso:');
	console.log(`- product.json mesclado (base preservada em ${path.basename(product.basePath)})`);
	for (const dest of copiedSources) {
		console.log(`- copiado: ${path.relative(vscodeDir, dest)}`);
	}
	console.log(`- workbench.desktop.main.ts: ${workbenchPatch.status}`);
	console.log(`- electron-main/app.ts: ${appPatch.status}`);
	console.log(`- editorDropTarget.ts: ${dropTargetPatch}`);
	console.log(`- auxiliaryBarPart.ts: ${auxBarPatch}`);
	console.log(`- sidebarPart.ts: ${sideBarPatch}`);
	console.log(`- browserSession.ts: ${browserSessionPatch}`);
	console.log(`- extensao built-in copiada: ${extResult.copiedFiles} arquivos em extensions/apotheosys`);
	console.log(`- tema built-in: ${path.relative(vscodeDir, themeDir)}`);
	console.log(`- build com pouca memoria: ${lowMemoryPatch}`);
	console.log(`- exclusoes do instalador: ${installerPatch}`);
	console.log(`- desinstalador remove o indice do projeto: ${uninstallIndexPatch}`);
	if (icoAsset) {
		console.log(`- icone aplicado: ${path.relative(ideDir, icoAsset)} -> resources/win32/code.ico`);
	}
}

main();
