'use strict';
// Roda DENTRO da IDE (extension host), chamado por test/integration/run.js.
// As webviews não expõem o DOM para cá; o teste cobre o que a API do VS Code alcança:
// ativação, comandos, vistas e abas abrindo sem erro, e o diagnóstico sem segredos.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('node:child_process');
const vscode = require('vscode');

const EXT_ID = 'matheus-local.apotheosys';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, label) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`esperei ${ms} ms por: ${label}`);
    await wait(200);
  }
}

function tabsOf(pred) {
  return vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(pred);
}

const CASES = [
  [
    'a extensão ativa sem erro',
    async () => {
      const ext = vscode.extensions.getExtension(EXT_ID);
      if (!ext) throw new Error(`extensão ${EXT_ID} não encontrada`);
      if (process.env.APO_UI_BUILTIN === '1' && path.dirname(ext.extensionPath) !== path.join(vscode.env.appRoot, 'extensions')) {
        throw new Error('a extensão carregada não veio embutida no pacote');
      }
      await ext.activate();
      if (!ext.isActive) throw new Error('não ativou');
    },
  ],
  [
    'os comandos principais estão registrados',
    async () => {
      const all = await vscode.commands.getCommands(true);
      const want = ['apotheosys.focus', 'apotheosys.gitGraph', 'apotheosys.diagnostics', 'apotheosys.spendReport', 'apotheosys.whatsNew', 'apotheosys.checkForUpdate', 'apotheosys.models', 'apotheosys.openInEditor', 'apotheosys.newChat', 'apotheosys.openSideViewTab', 'apotheosys.usage'];
      const missing = want.filter((c) => !all.includes(c));
      if (missing.length) throw new Error(`faltam: ${missing.join(', ')}`);
    },
  ],
  [
    'a Central (barra lateral) abre',
    async () => {
      await vscode.commands.executeCommand('apotheosys.hub.focus');
      const provider = vscode.extensions.getExtension(EXT_ID).exports._provider;
      await waitFor(() => provider.hub.rendered > 0, 15000, 'a primeira renderização da Central');
      await vscode.commands.executeCommand('workbench.view.explorer');
      const before = provider.hub.rendered;
      await vscode.commands.executeCommand('apotheosys.hub.focus');
      await waitFor(() => provider.hub.view?.visible, 10000, 'a Central reabrir');
      // Força uma página nova com dados iguais, inclusive se o host reaproveitar a view.
      provider.hub.view.webview.html += '\n<!-- integração: recarregar Central -->';
      await waitFor(() => provider.hub.rendered > before, 15000, 'a Central renderizar depois de reabrir');
      const originalList = provider.store.list;
      provider.store.list = () => [{ id: 'conversa-antiga', cwd: process.env.APO_UI_WORKSPACE, updated: 'inválido' }];
      try {
        const recent = provider.hubState().recent;
        if (recent[0]?.id !== 'conversa-antiga' || recent[0].when !== '') {
          throw new Error('a Central não carregou a conversa antiga com data inválida');
        }
      } finally {
        provider.store.list = originalList;
      }
    },
  ],
  [
    'o chat abre na lateral',
    async () => {
      await vscode.commands.executeCommand('apotheosys.focus');
      // a aba abrir não basta: o script do chat precisa rodar até o fim e mandar "ready"
      const api = vscode.extensions.getExtension(EXT_ID).exports;
      await waitFor(() => api && api.webviewsReady() > 0, 20000, 'o script do chat carregar (ready)');
    },
  ],
  [
    'uma seção da Central abre em aba',
    async () => {
      await vscode.commands.executeCommand('apotheosys.openSideViewTab', 'agents');
      await waitFor(() => tabsOf((t) => /Agentes/.test(t.label)).length, 10000, 'aba Agentes');
    },
  ],
  [
    'o chat abre no editor',
    async () => {
      await vscode.commands.executeCommand('apotheosys.openInEditor');
      await waitFor(() => tabsOf((t) => t.input instanceof vscode.TabInputWebview && /Apotheosys/i.test(t.label)).length, 10000, 'aba do chat');
    },
  ],
  [
    'o chat encontra um arquivo local sem iniciar o orquestrador',
    async () => {
      const provider = vscode.extensions.getExtension(EXT_ID).exports._provider;
      const seen = [];
      const post = provider.post;
      const swapEngine = provider.swapEngine;
      provider.post = function (message) {
        seen.push(message);
        return post.call(this, message);
      };
      provider.swapEngine = async () => {
        throw new Error('a busca local tentou iniciar o orquestrador');
      };
      try {
        await provider.prompt('Onde fica o arquivo README.md?', false, null, [], { _fromOrchestrator: true });
        const end = seen.find((message) => message.type === 'turnEnd');
        const result = seen.find((message) => message.update?.sessionUpdate === 'agent_message_chunk');
        if (end?.engine !== 'local' || !result?.update.content.text.includes('README.md:1')) {
          throw new Error('o chat não respondeu com o caminho do arquivo local');
        }
      } finally {
        provider.post = post;
        provider.swapEngine = swapEngine;
      }
    },
  ],
  [
    'o Git Graph abre, recebe dados e mostra commits depois dos primeiros mil',
    async () => {
      await vscode.commands.executeCommand('apotheosys.gitGraph');
      await waitFor(() => tabsOf((t) => t.input instanceof vscode.TabInputWebview && /Git Graph/.test(t.label)).length, 10000, 'aba do Git Graph');
      const graph = vscode.extensions.getExtension(EXT_ID).exports._provider.gitGraphPanel;
      await waitFor(() => graph.graphPage?.data.commits.length >= 150, 15000, 'primeira página');
      const firstPage = graph.graphPage.data.commits;
      if (!firstPage.some((commit) => commit.isHead && commit.isMerge && commit.graph.outgoing.length === 2)) {
        throw new Error('o merge no HEAD não abriu as duas linhas');
      }
      if (!firstPage.some((commit) => commit.refs.some((ref) => ref.type === 'branch' && ref.name === 'feature/grafo'))) {
        throw new Error('a branch local com barra não apareceu como local');
      }
      for (let i = 0; i < 12 && graph.graphPage.data.hasMore; i++) await graph.onMessage({ type: 'loadMore' });
      const hashes = graph.graphPage.data.commits.filter((commit) => !commit.isUncommitted).map((commit) => commit.hash);
      if (hashes.length <= 1000 || new Set(hashes).size !== hashes.length) throw new Error(`esperava mais de mil commits únicos, vieram ${hashes.length}`);
      const originalPost = graph.post;
      const messages = [];
      graph.clearWatchers();
      graph.post = function (message) {
        if (message.type === 'graphData') messages.push(message);
        return originalPost.call(this, message);
      };
      const workspace = process.env.APO_UI_WORKSPACE;
      const pendingFile = path.join(workspace, 'alteracao-temporaria.txt');
      try {
        const history = graph.graphPage.raw;
        fs.writeFileSync(pendingFile, 'Teste da atualização do status.');
        await graph.refresh(true);
        const patch = messages.at(-1)?.rowsPatch;
        if (graph.graphPage.raw !== history || patch?.start !== 0 || patch?.rows.length !== 1 || !patch.rows[0].isUncommitted) {
          throw new Error('mudança local reprocessou o histórico ou reenviou mais que a linha de mudanças pendentes');
        }
        fs.unlinkSync(pendingFile);

        await graph.onMessage({ type: 'setFilters', filters: { branch: '__CURRENT__' } });
        await graph.onMessage({ type: 'loadMore' });
        const oldTail = graph.graphPage.raw.at(-1);
        execFileSync('git', ['-c', 'user.name=Teste', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'novo-commit'], { cwd: workspace });
        await graph.refresh(true);
        if (graph.graphPage.raw[0].subject !== 'novo-commit' || graph.graphPage.raw.at(-1) !== oldTail) {
          throw new Error('a atualização da ponta descartou os commits antigos que já estavam na memória');
        }
        await graph.onMessage({ type: 'setFilters', filters: { branch: '__ALL__' } });
      } finally {
        fs.rmSync(pendingFile, { force: true });
        graph.post = originalPost;
        await graph.watchRepo(graph.currentRepo);
      }
      await graph.onMessage({ type: 'setFilters', filters: { search: 'marco-inicial' } });
      const [earliest] = graph.graphPage.data.commits;
      if (graph.graphPage.data.commits.length !== 1 || earliest.subject !== 'marco-inicial') throw new Error('a busca não avançou até o commit mais antigo');
      await graph.onMessage({ type: 'setFilters', filters: { search: earliest.hash } });
      if (graph.graphPage.data.commits[0]?.hash !== earliest.hash || graph.graphPage.data.nextSkip !== 1) {
        throw new Error('a busca por hash completo não usou a resolução direta');
      }
      await graph.onMessage({ type: 'setFilters', filters: { search: '' } });
      await graph.onMessage({ type: 'setFilters', filters: { branch: 'refs/heads/main' } });
      if (graph.graphPage.data.status.branch !== 'main') throw new Error('filtrar o histórico alterou a branch em uso');
      await graph.onMessage({ type: 'setFilters', filters: { branch: '__ALL__' } });
      const branchCommit = graph.graphPage.data.commits.find((commit) => commit.refs.some((ref) => ref.type === 'branch' && ref.name === 'feature/grafo'));
      await graph.onMessage({ type: 'checkoutBranch', repo: graph.currentRepo, refs: branchCommit.refs.filter((ref) => ref.type === 'branch') });
      await waitFor(() => graph.graphPage.data.status.branch === 'feature/grafo', 10000, 'checkout da branch no Git Graph');
    },
  ],
  [
    'o diagnóstico abre e não leva e-mail nem a pasta do usuário',
    async () => {
      let cmdError = null;
      vscode.commands.executeCommand('apotheosys.diagnostics').then(null, (e) => (cmdError = e));
      const doc = await waitFor(
        () => {
          if (cmdError) throw new Error(`o comando falhou: ${cmdError && cmdError.stack ? cmdError.stack : cmdError}`);
          return vscode.workspace.textDocuments.find((d) => /diagnostico-.*\.md$/.test(d.fileName));
        },
        60000,
        'documento do diagnóstico'
      );
      const text = doc.getText();
      for (const sec of ['Versões', 'IAs', 'Configurações', 'Log']) if (!text.includes(sec)) throw new Error(`seção "${sec}" ausente`);
      if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(text)) throw new Error('tem e-mail no diagnóstico');
      if (/[A-Za-z]:\\Users\\[^\\~\s]+/i.test(text)) throw new Error('tem caminho da pasta do usuário');
      try {
        fs.unlinkSync(doc.fileName);
      } catch {}
    },
  ],
  [
    'o terminal integrado executa um comando na pasta de teste',
    async () => {
      const cwd = process.env.APO_UI_WORKSPACE;
      const windows = process.platform === 'win32';
      const terminal = vscode.window.createTerminal({ name: 'Teste Apotheosys', cwd, shellPath: windows ? process.env.ComSpec || 'cmd.exe' : '/bin/sh' });
      const result = path.join(cwd, 'terminal-test.txt');
      try {
        terminal.sendText(windows ? 'echo IDE_OK>terminal-test.txt' : 'printf IDE_OK > terminal-test.txt');
        await waitFor(() => fs.existsSync(result) && fs.readFileSync(result, 'utf8').trim() === 'IDE_OK', 15000, 'um comando no terminal integrado');
      } finally {
        terminal.dispose();
      }
    },
  ],
  [
    'as novidades da versão abrem com o trecho do CHANGELOG',
    async () => {
      let cmdError = null;
      vscode.commands.executeCommand('apotheosys.whatsNew').then(null, (e) => (cmdError = e));
      const doc = await waitFor(
        () => {
          if (cmdError) throw new Error(`o comando falhou: ${cmdError && cmdError.stack ? cmdError.stack : cmdError}`);
          return vscode.workspace.textDocuments.find((d) => /novidades-.*\.md$/.test(d.fileName));
        },
        30000,
        'documento das novidades'
      );
      if (!/O que há de novo no Apotheosys \d/.test(doc.getText())) throw new Error('sem título');
      if (/não tem notas no CHANGELOG/.test(doc.getText())) throw new Error('não achou o trecho do CHANGELOG');
    },
  ],
  [
    'o comando de alterações abre o painel e lista um sprite do turno',
    async () => {
      const p = vscode.extensions.getExtension(EXT_ID).exports._provider;
      const cwd = process.env.APO_UI_WORKSPACE;
      const sprite = 'sprite-revisao.svg';
      const initial = await p.checkpoints.capture(cwd);
      try {
        fs.writeFileSync(path.join(cwd, sprite), '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="blue"/></svg>');
        await p.checkpoints.finalize(initial.id, cwd);
        await vscode.commands.executeCommand('apotheosys.reviewChanges');
        const review = await waitFor(() => p.turnReview?.ready && p.turnReview, 15000, 'a interface da revisão carregar');
        if (review.selection.id !== initial.id) throw new Error('O painel abriu um checkpoint de outro turno.');
        if (!review.selection.files.some(file => file.path === sprite && file.kind === 'image')) {
          throw new Error('O sprite novo não apareceu na revisão.');
        }
      } finally {
        p.turnReview?.dispose();
        fs.rmSync(path.join(cwd, sprite), { force: true });
      }
    },
  ],
];

// Com --prompt: o caminho inteiro de um pedido, do envio do chat até a resposta e o fim do turno
if (process.env.APO_UI_PROMPT === '1') {
  CASES.push([
    'um prompt de verdade vai pelo chat, a IA responde e o turno fecha',
    async () => {
      const p = vscode.extensions.getExtension(EXT_ID).exports._provider;
      if (!p) throw new Error('provider não exposto');
      const provider = process.env.APO_UI_PROVIDER;
      if (provider) {
        await p.ensureProviders();
        const choice = p.orchestratorChoices().find(({ value }) => value.startsWith(provider + ':'));
        if (!choice) throw new Error(`Nenhum modelo disponível para ${provider}.`);
        await p.setConfig('orchestrator', choice.value);
      }
      const seen = [];
      const orig = p.post.bind(p);
      p.post = (m) => {
        seen.push(m);
        return orig(m);
      };
      try {
        const t0 = Date.now();
        p.onMessage({ type: 'send', text: 'Responda só com a palavra PONG, sem usar ferramentas.' }).catch((e) => seen.push({ type: 'error', message: e.message }));
        const end = await waitFor(() => seen.find((m) => m.type === 'turnEnd'), 360000, 'fim do turno');
        const text = seen
          .filter((m) => m.type === 'update' && m.update && m.update.sessionUpdate === 'agent_message_chunk')
          .map((m) => (m.update.content && m.update.content.text) || '')
          .join('');
        const errs = seen.filter((m) => m.type === 'error').map((m) => m.message || m.text);
        const route = seen.find((m) => m.type === 'update' && m.update && m.update.sessionUpdate === 'engine_selected');
        const info = `IA: ${end.model || '?'} (${end.engine || '?'})${route ? `, ${route.update.name} ${route.update.model || ''}, tarefa ${route.update.tierName || route.update.tier}: ${route.update.reason || ''}` : ''}; ${Math.round((Date.now() - t0) / 1000)} s; resposta: ${JSON.stringify(text.trim().slice(0, 80))}`;
        fs.writeFileSync(`${process.env.APO_UI_RESULT}.prompt.txt`, info);
        if (end.stopReason === 'error') throw new Error(`o turno terminou com erro: ${errs.join(' | ') || 'sem mensagem'}`);
        if (!/PONG/i.test(text)) throw new Error(`a resposta não veio como esperado. ${info}`);
        // no modo unificado, conversa curta tem que ir para a rota rápida (a mais barata)
        if (route && route.update.tier !== 'rapido') throw new Error(`conversa curta foi para a rota ${route.update.tier}. ${info}`);
      } finally {
        p.post = orig;
      }
    },
  ]);
}

if (process.env.APO_UI_TEAM === '1') {
  CASES.push([
    'Claude coordena Gemini e GPT pelas pontes e consolida o resultado',
    async () => {
      const provider = vscode.extensions.getExtension(EXT_ID).exports._provider;
      await provider.ensureProviders();
      const missing = ['claude', 'gemini', 'gpt'].filter((id) => !provider.connected(id));
      if (missing.length) throw new Error('Contas indisponíveis: ' + missing.join(', '));
      await provider.setConfig('orchestrator', 'unified:auto');
      const updates = [];
      const messages = [];
      const originalPost = provider.post;
      provider.post = function (message) {
        messages.push(message);
        if (message.type === 'update' && message.update) updates.push(message.update);
        return originalPost.call(this, message);
      };
      try {
        const start = Date.now();
        const readAnswer = () => updates.filter((update) => update.sessionUpdate === 'agent_message_chunk').map((update) => update.content?.text || '').join('');
        await provider.onMessage({
          type: 'send',
          text: '@claude Valide a coordenação do time. Faça duas consultas independentes em paralelo com ask_gemini e ask_gpt, ambas em modo plan. Peça ao Gemini para calcular 37 + 11 e ao GPT para calcular 29 - 8. Aguarde as duas respostas e devolva GEMINI=<resultado> e GPT=<resultado>. Use as ferramentas de agentes para obter os resultados. Apenas cálculo, sem ler ou escrever arquivos e sem executar comandos.',
        });
        const selected = updates.find((update) => update.sessionUpdate === 'engine_selected');
        const calls = updates.filter((update) => update.sessionUpdate === 'tool_call' && /ask_(gemini|gpt)\b/.test(update.name || ''));
        const finished = calls.map((call) => updates.findIndex((update) =>
          update.toolCallId === call.toolCallId && update.status === 'completed'));
        const overlap = calls.length === 2 && finished.every((index) => index >= 0)
          && Math.max(...calls.map((call) => updates.indexOf(call))) < Math.min(...finished);
        const final = messages.findIndex((message) => message.type === 'turnEnd');
        const finalAfterAgents = final >= 0 && finished.every((index) => index >= 0 &&
          messages.findIndex((message) => message.update === updates[index]) < final);
        const answer = readAnswer();
        const info = `Time real: líder ${selected?.engine || '?'}; ${Math.round((Date.now() - start) / 1000)} s; ferramentas ${calls.map((call) => call.name).join(', ')}; chamadas sobrepostas: ${overlap}; resposta após agentes: ${finalAfterAgents}; respostas: ${/GEMINI\s*=\s*48/i.test(answer) && /GPT\s*=\s*21/i.test(answer)}`;
        fs.appendFileSync(`${process.env.APO_UI_RESULT}.prompt.txt`, `\n${info}`);
        if (selected?.engine !== 'claude' || !calls.some((call) => /ask_gemini\b/.test(call.name)) || !calls.some((call) => /ask_gpt\b/.test(call.name))
          || !finalAfterAgents || !/GEMINI\s*=\s*48/i.test(answer) || !/GPT\s*=\s*21/i.test(answer)) throw new Error(info);
        updates.length = 0;
        await provider.onMessage({ type: 'send', text: '@gpt Repita os dois resultados do turno anterior com os nomes GEMINI e GPT. Sem ferramentas.' });
        const next = updates.find((update) => update.sessionUpdate === 'engine_selected');
        const resumed = readAnswer();
        if (next?.engine !== 'codex' || !/48\b/.test(resumed) || !/21\b/.test(resumed)) {
          throw new Error('a troca de Claude para GPT não reaproveitou as respostas do turno anterior');
        }
        fs.appendFileSync(`${process.env.APO_UI_RESULT}.prompt.txt`, '\nContexto preservado ao trocar de Claude para GPT.');
      } finally {
        provider.post = originalPost;
      }
    },
  ]);
  CASES.push([
    'Haiku pede um esclarecimento pela porta de entrada antes de chamar o orquestrador',
    async () => {
      const provider = vscode.extensions.getExtension(EXT_ID).exports._provider;
      await provider.setConfig('gate', 'haiku');
      if (!provider.gateConfig().enabled) throw new Error('Haiku indisponível para a porta de entrada');
      const messages = [];
      const originalPost = provider.post;
      provider.post = function (message) {
        messages.push(message);
        return originalPost.call(this, message);
      };
      try {
        await provider.onMessage({ type: 'send', text: 'Altere o fluxo do checkout para aplicar a política de cancelamento que eu decidi hoje.' });
        const question = messages.find((message) => message.update?.sessionUpdate === 'gate_status' && message.update.state === 'perguntar');
        const end = messages.find((message) => message.type === 'turnEnd');
        if (!question || end?.engine !== 'gate' || !end.gateClarification) throw new Error('a porta de entrada encaminhou um pedido incompleto');
        fs.appendFileSync(`${process.env.APO_UI_RESULT}.prompt.txt`, `\nPorta de entrada: esclarecimento do Haiku em ${question.update.ms} ms.`);
      } finally {
        provider.post = originalPost;
        await provider.setConfig('gate', '');
      }
    },
  ]);
}

if (process.env.APO_UI_PROVIDER === 'claude') {
  CASES.push([
    'o cartão de uso do Claude recebe as janelas de 5h e da semana',
    async () => {
      const p = vscode.extensions.getExtension(EXT_ID).exports._provider;
      await p.ensureProviders();
      const account = p.usageAccountId('claude');
      const started = Date.now();
      await p.sideAction({ type: 'refreshUsageNow' });
      const result = await waitFor(() => {
        const usage = p.subUsage.claude;
        return usage?.at >= started && usage?.account === account && usage;
      }, 45000, 'a atualização de uso do Claude');
      const summary = p.usageSummary('claude', result);
      if (!result.ok || summary.five === null || summary.week === null) {
        throw new Error(result.error || 'O comando de uso não retornou as duas janelas.');
      }
      const card = p.accountsSummary('claude').find((item) => item.id === account);
      if (card?.five !== summary.five || card?.week !== summary.week) {
        throw new Error('os valores fornecidos ao cartão não correspondem à resposta da CLI');
      }
    },
  ]);
}

async function run() {
  const results = [];
  const save = (state) => fs.writeFileSync(process.env.APO_UI_RESULT, JSON.stringify({ results, ...state }));
  for (const [name, fn] of CASES) {
    save({ current: name });
    try {
      await fn();
      results.push({ name, ok: true });
    } catch (e) {
      results.push({ name, ok: false, error: e && e.message ? e.message : String(e) });
    }
  }
  save({ complete: true });
  // a IDE fecha quando run() termina; o run.js lê o resultado
}

module.exports = { run };
