'use strict';
const path = require('path');
const vscode = require('vscode');
const { quickAI } = require('./ai-quick');

const PREVIEW_SCHEME = 'apotheosys-inline-preview';

function buildTargetContext(doc, range) {
  const rel = vscode.workspace.asRelativePath(doc.uri);
  const effectiveRange = range && !range.isEmpty ? range : doc.lineAt(range ? range.start.line : 0).range;
  const startLine = effectiveRange.start.line + 1;
  const endLine = effectiveRange.end.line + 1;
  const code = doc.getText(effectiveRange);
  const ctxStart = Math.max(0, effectiveRange.start.line - 5);
  const ctxEnd = Math.min(Math.max(0, doc.lineCount - 1), effectiveRange.end.line + 5);
  const surrounding = doc.getText(new vscode.Range(ctxStart, 0, ctxEnd, doc.lineAt(ctxEnd).text.length));
  return {
    rel,
    fullPath: doc.uri.fsPath,
    languageId: doc.languageId || '',
    range: effectiveRange,
    startLine,
    endLine,
    code,
    surrounding,
    ctxStartLine: ctxStart + 1,
    ctxEndLine: ctxEnd + 1,
  };
}

function buildInlineEditPrompt(ctx, instruction) {
  return `Você edita um trecho exato de código em um arquivo aberto no editor.

Arquivo: ${ctx.rel}
Linguagem: ${ctx.languageId || 'texto'}
Linhas alvo: ${ctx.startLine} até ${ctx.endLine}

Instrução do usuário:
${instruction}

Contexto ao redor (linhas ${ctx.ctxStartLine} até ${ctx.ctxEndLine}):
\`\`\`${ctx.languageId}
${ctx.surrounding}
\`\`\`

Trecho EXATO a substituir (linhas ${ctx.startLine} até ${ctx.endLine}):
\`\`\`${ctx.languageId}
${ctx.code}
\`\`\`

Regras:
- Devolva o código substituto preservando a indentação e o estilo do arquivo.
- Não escreva comentários no código.
- Responda em português do Brasil, sem travessão.

Responda SOMENTE com JSON válido:
{"codigo": "trecho substituto exato", "resumo": "uma frase curta explicando a mudança"}`;
}

async function sendToProvider(provider, promptText, label) {
  if (!provider || typeof provider.prompt !== 'function') {
    vscode.window.showWarningMessage('O provedor do Apotheosys não está disponível agora.');
    return;
  }
  if (typeof provider.focusChatSurface === 'function') {
    await provider.focusChatSurface();
  }
  if (!provider.busy && typeof provider.post === 'function') {
    provider.post({ type: 'userBubble', text: promptText, attachments: [], label: label || null });
  }
  await provider.prompt(promptText, false, label || null, []);
}

async function resolveDocAndRange(uri, range) {
  let doc = null;
  let effectiveRange = range || null;
  if (uri) {
    doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString()) || (await vscode.workspace.openTextDocument(uri));
  } else if (vscode.window.activeTextEditor) {
    doc = vscode.window.activeTextEditor.document;
    if (!effectiveRange) effectiveRange = vscode.window.activeTextEditor.selection;
  }
  if (!doc) return null;
  if (!effectiveRange) {
    const active = vscode.window.activeTextEditor;
    if (active && active.document.uri.toString() === doc.uri.toString()) {
      effectiveRange = active.selection;
    } else {
      effectiveRange = new vscode.Range(0, 0, 0, 0);
    }
  }
  return { doc, range: effectiveRange };
}

function severityLabel(sev) {
  if (sev === vscode.DiagnosticSeverity.Error) return 'erro';
  if (sev === vscode.DiagnosticSeverity.Warning) return 'aviso';
  if (sev === vscode.DiagnosticSeverity.Information) return 'info';
  if (sev === vscode.DiagnosticSeverity.Hint) return 'dica';
  return 'diagnostico';
}

function registerInlineEdit(context, provider) {
  let ctxObj = context;
  let prov = provider;
  if (!prov && ctxObj && ctxObj.context && typeof ctxObj.prompt === 'function') {
    prov = ctxObj;
    ctxObj = prov.context;
  }

  const previewContents = new Map();
  const previewEmitter = new vscode.EventEmitter();
  let previewSeq = 0;

  const previewRegistration = vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, {
    onDidChange: previewEmitter.event,
    provideTextDocumentContent(uri) {
      return previewContents.get(uri.toString()) || '';
    },
  });

  async function runInlineEdit(uri, range) {
    const resolved = await resolveDocAndRange(uri, range);
    if (!resolved) {
      vscode.window.showWarningMessage('Abra um arquivo no editor para usar a edição inline.');
      return;
    }
    const target = buildTargetContext(resolved.doc, resolved.range);
    const sourceVersion = resolved.doc.version;
    const sourceEditor = vscode.window.visibleTextEditors.find((editor) => editor.document === resolved.doc);
    const originalSelection = sourceEditor?.selection || resolved.range;
    const originalViewport = sourceEditor?.visibleRanges[0];
    const instruction = await vscode.window.showInputBox({
      title: 'Apotheosys: Edição inline',
      prompt: `O que mudar em ${target.rel} (linhas ${target.startLine} a ${target.endLine})?`,
      placeHolder: 'Ex.: extrair função, adicionar validação, corrigir lógica...',
      ignoreFocusOut: true,
    });
    if (!instruction || !instruction.trim()) return;
    const trimmed = instruction.trim();

    const chatFallbackText =
      `Edição inline solicitada para \`${target.rel}\` (linhas ${target.startLine} a ${target.endLine}):\n` +
      `Instrução: ${trimmed}\n\n` +
      `Trecho atual:\n\`\`\`${target.languageId}\n${target.code}\n\`\`\``;

    if (!prov || typeof prov.quickAiExes !== 'function') {
      await sendToProvider(prov, chatFallbackText, `${target.rel}:${target.startLine}-${target.endLine}`);
      return;
    }

    let proposal = null;
    try {
      proposal = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Apotheosys: preparando edição em ${path.basename(target.rel)}...`,
          cancellable: true,
        },
        async (_, token) => {
          const controller = new AbortController();
          const listener = token.onCancellationRequested(() => controller.abort());
          try {
            const exes = await prov.quickAiExes();
            if (token.isCancellationRequested) return { cancelled: true };
            return await quickAI(buildInlineEditPrompt(target, trimmed), { ...exes, signal: controller.signal });
          } catch (error) {
            if (controller.signal.aborted) return { cancelled: true };
            throw error;
          } finally {
            listener.dispose();
          }
        }
      );
    } catch {
      proposal = null;
    }

    if (proposal?.cancelled) return;
    if (!proposal || typeof proposal.codigo !== 'string') {
      await sendToProvider(prov, chatFallbackText, `${target.rel}:${target.startLine}-${target.endLine}`);
      return;
    }

    if (resolved.doc.version !== sourceVersion) {
      vscode.window.showWarningMessage('O trecho mudou enquanto a edição era preparada. Rode a edição inline de novo.');
      return;
    }
    const originalFull = resolved.doc.getText();
    const startOffset = resolved.doc.offsetAt(target.range.start);
    const endOffset = resolved.doc.offsetAt(target.range.end);
    const eol = resolved.doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const replacement = proposal.codigo.replace(/\r?\n/g, eol);
    const proposedFull = originalFull.slice(0, startOffset) + replacement + originalFull.slice(endOffset);

    const baseName = path.basename(target.fullPath || target.rel);
    const previewUri = vscode.Uri.from({
      scheme: PREVIEW_SCHEME,
      path: `/${++previewSeq}/${baseName}`,
      query: 'inline-edit',
    });
    previewContents.set(previewUri.toString(), proposedFull);
    previewEmitter.fire(previewUri);

    const diffTitle = `${baseName} (Apotheosys: linhas ${target.startLine} a ${target.endLine})`;
    try {
      await vscode.commands.executeCommand('vscode.diff', resolved.doc.uri, previewUri, diffTitle);

      const summary = proposal.resumo ? ` ${proposal.resumo}` : '';
      const choice = await vscode.window.showInformationMessage(
        `Apotheosys: proposta pronta para ${baseName}.${summary}`,
        'Aplicar alteração',
        'Enviar para o chat',
        'Cancelar'
      );

      if (choice === 'Aplicar alteração' && resolved.doc.version !== sourceVersion) {
        vscode.window.showWarningMessage(`${baseName} mudou desde a proposta. Rode a edição inline de novo para revisar o trecho atualizado.`);
      } else if (choice === 'Aplicar alteração') {
        const edit = new vscode.WorkspaceEdit();
        edit.replace(resolved.doc.uri, target.range, replacement);
        const ok = await vscode.workspace.applyEdit(edit);
        if (ok) {
          vscode.window.showInformationMessage(`Alteração aplicada em ${baseName}.`);
        } else {
          vscode.window.showErrorMessage(`Não foi possível aplicar a alteração em ${baseName}.`);
        }
      } else if (choice === 'Enviar para o chat') {
        await sendToProvider(prov, chatFallbackText, `${target.rel}:${target.startLine}-${target.endLine}`);
      }
      if (choice !== 'Enviar para o chat' && !resolved.doc.isClosed) {
        const editor = await vscode.window.showTextDocument(resolved.doc, { viewColumn: sourceEditor?.viewColumn, selection: originalSelection, preview: false });
        if (originalViewport) editor.revealRange(originalViewport, vscode.TextEditorRevealType.AtTop);
      }
    } finally {
      previewContents.delete(previewUri.toString());
    }
  }

  async function runFixDiagnostic(uri, range, diagnostics) {
    const resolved = await resolveDocAndRange(uri, range);
    if (!resolved) {
      vscode.window.showWarningMessage('Abra um arquivo com diagnósticos para corrigir com IA.');
      return;
    }
    const target = buildTargetContext(resolved.doc, resolved.range);
    let diags = Array.isArray(diagnostics) && diagnostics.length ? diagnostics : [];
    if (!diags.length) {
      const all = vscode.languages.getDiagnostics(resolved.doc.uri);
      diags = all.filter((d) => d.range.intersection(target.range));
      if (!diags.length && all.length) {
        const distance = (d) => Math.abs(d.range.start.line - target.range.start.line);
        const nearest = [...all].sort((a, b) => distance(a) - distance(b))[0];
        diags = all.filter((d) => distance(d) <= distance(nearest) + 2 && d.source === nearest.source);
      }
    }
    if (!diags.length) {
      vscode.window.showInformationMessage('Nenhum diagnóstico encontrado neste trecho.');
      return;
    }
    const diagLines = diags
      .slice(0, 15)
      .map((d) => {
        const line = d.range.start.line + 1;
        const src = d.source ? `[${d.source}] ` : '';
        return `- Linha ${line} (${severityLabel(d.severity)}): ${src}${d.message}`;
      })
      .join('\n');
    const promptText =
      `Corrija os diagnósticos abaixo em \`${target.rel}\` (linhas ${target.startLine} a ${target.endLine}):\n\n` +
      `${diagLines}\n\n` +
      `Contexto do código (linhas ${target.ctxStartLine} a ${target.ctxEndLine}):\n` +
      `\`\`\`${target.languageId}\n${target.surrounding}\n\`\`\``;
    await sendToProvider(prov, promptText, `Corrigir ${target.rel}:${target.startLine}`);
  }

  async function runExplainSelection(uri, range) {
    const resolved = await resolveDocAndRange(uri, range);
    if (!resolved) {
      vscode.window.showWarningMessage('Selecione um trecho no editor para explicar.');
      return;
    }
    const target = buildTargetContext(resolved.doc, resolved.range);
    const promptText =
      `Explique de forma clara e objetiva o trecho abaixo em \`${target.rel}\` (linhas ${target.startLine} a ${target.endLine}):\n\n` +
      `\`\`\`${target.languageId}\n${target.code}\n\`\`\``;
    await sendToProvider(prov, promptText, `Explicar ${target.rel}:${target.startLine}-${target.endLine}`);
  }

  async function runRefactorSelection(uri, range) {
    const resolved = await resolveDocAndRange(uri, range);
    if (!resolved) {
      vscode.window.showWarningMessage('Selecione um trecho no editor para refatorar.');
      return;
    }
    const target = buildTargetContext(resolved.doc, resolved.range);
    const direction = await vscode.window.showInputBox({
      title: 'Apotheosys: Refatorar seleção',
      prompt: `Como refatorar ${target.rel} (linhas ${target.startLine} a ${target.endLine})? Deixe vazio para melhoria geral.`,
      placeHolder: 'Ex.: reduzir duplicação, melhorar legibilidade, extrair helper...',
      ignoreFocusOut: true,
    });
    if (direction === undefined) return;
    const goal = direction.trim() ? `Objetivo: ${direction.trim()}\n\n` : '';
    const promptText =
      `Refatore o trecho abaixo em \`${target.rel}\` (linhas ${target.startLine} a ${target.endLine}) mantendo o comportamento existente.\n` +
      `${goal}` +
      `\`\`\`${target.languageId}\n${target.code}\n\`\`\``;
    await sendToProvider(prov, promptText, `Refatorar ${target.rel}:${target.startLine}-${target.endLine}`);
  }

  const codeActionProvider = {
    provideCodeActions(document, range, actionContext) {
      const actions = [];
      const diags = (actionContext && actionContext.diagnostics) || [];
      if (diags.length > 0) {
        const fix = new vscode.CodeAction('Apotheosys: Corrigir com IA', vscode.CodeActionKind.QuickFix);
        fix.diagnostics = [...diags];
        fix.command = {
          command: 'apotheosys.fixDiagnostic',
          title: 'Apotheosys: Corrigir com IA',
          arguments: [document.uri, range, diags],
        };
        actions.push(fix);
      }
      if (range && !range.isEmpty) {
        const explain = new vscode.CodeAction('Apotheosys: Explicar seleção', vscode.CodeActionKind.Refactor);
        explain.command = {
          command: 'apotheosys.explainSelection',
          title: 'Apotheosys: Explicar seleção',
          arguments: [document.uri, range],
        };
        const refactor = new vscode.CodeAction('Apotheosys: Refatorar seleção', vscode.CodeActionKind.Refactor);
        refactor.command = {
          command: 'apotheosys.refactorSelection',
          title: 'Apotheosys: Refatorar seleção',
          arguments: [document.uri, range],
        };
        actions.push(explain, refactor);
      }
      return actions;
    },
  };

  const safe = (fn) => (...args) =>
    Promise.resolve(fn(...args)).catch((err) => {
      if (prov && typeof prov.postError === 'function') prov.postError(err);
      else vscode.window.showErrorMessage(`Apotheosys: ${(err && err.message) || String(err)}`);
    });

  const disposables = [
    previewEmitter,
    previewRegistration,
    vscode.commands.registerCommand('apotheosys.inlineEdit', safe(runInlineEdit)),
    vscode.commands.registerCommand('apotheosys.fixDiagnostic', safe(runFixDiagnostic)),
    vscode.commands.registerCommand('apotheosys.explainSelection', safe(runExplainSelection)),
    vscode.commands.registerCommand('apotheosys.refactorSelection', safe(runRefactorSelection)),
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      codeActionProvider,
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Refactor] }
    ),
  ];

  if (ctxObj && Array.isArray(ctxObj.subscriptions)) {
    ctxObj.subscriptions.push(...disposables);
  }
  return disposables;
}

module.exports = { registerInlineEdit };
