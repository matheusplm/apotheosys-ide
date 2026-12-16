'use strict';
const vscode = require('vscode');
const path = require('path');
const os = require('os');
const fs = require('fs');
const cp = require('child_process');
const crypto = require('crypto');
const { ClaudeEngine } = require('./engines/claude');
const { GeminiEngine } = require('./engines/gemini');
const { CodexEngine } = require('./engines/codex');
const { orchestratorPrompt } = require('./orchestrator/prompt');
const { credentialGuidance } = require('./lib/credential-policy');
const modelPolicy = require('./lib/model-policy');
const { ModelPolicyStore, legacyRules } = require('./lib/model-policy-store');
const { bridgeProviders, bridgeCall } = require('./lib/delegation');
const { projectEnvironmentNote } = require('./lib/project-environment');
const { JsonlTail, promptKey } = require('./lib/codex-agents');
const { truncateMiddle } = require('./lib/secure-exec');
const { PROVIDERS, run, fetchClaudeUsage, fetchGeminiUsage, fetchGptUsage, groupGptModels, unifiedChoice, installSteps, NO_PERMISSION } = require('./providers');
const { withModelBenchmark } = require('./lib/model-benchmarks');
const { UnifiedEngine, classify, forcedEngine } = require('./engines/unified');
const { modelLabel } = require('./engines/agy-subagents');
const { Ledger, ledgerUpdatePrompt, applyLedgerUpdate, rehydrationPack } = require('./lib/ledger');
const { AccountStore, PROVIDERS: ACCOUNT_PROVIDERS, MACHINE: MACHINE_ACCOUNT, orderQueue, activeAccount, moveInQueue } = require('./accounts');
// contas extras de Claude e GPT (uma lista para todas as janelas; a ordem de uso é de cada janela)
// sob node --test, nunca o ~/.apotheosys de quem roda os testes
const accountStore = new AccountStore(process.env.NODE_TEST_CONTEXT ? path.join(os.tmpdir(), `apo-accounts-test-${process.pid}`) : undefined);
const { QUOTA_OF, ENGINE_NAME } = require('./engines/index');
const { QUOTA_NAME, quotaOf, quotaStatus, isLimitError, pickFallback, untilText, windowsFor, MODEL_WINDOW } = require('./limits');
const { SessionStore, transcriptFromEvents } = require('./sessions');
const { RulesPanel } = require('./rules-panel');
const { GitGraphPanel, GitContentProvider, GIT_CONTENT_SCHEME } = require('./git-graph-panel');
const BEFORE_SCHEME = 'apotheosys-antes';
const AFTER_SCHEME = 'apotheosys-depois';

function turnCheckpoint(result) {
  if (!result?.ok) return null;
  const undoable = result.changes || [];
  const changes = [...undoable, ...(result.reviewOnly || [])];
  return changes.length ? { id: result.id, files: undoable.map(file => file.path), changes } : null;
}
// o que entrou no pedido (regras, memórias, skills), curto, para o rodapé da resposta
function auditSummary(a) {
  const clip = (s) => String(s || '').replace(/\s+/g, ' ').slice(0, 140);
  return {
    rules: (a.rules || []).map(clip).slice(0, 30),
    memories: (a.memories || []).map(clip).slice(0, 10),
    skills: (a.skills || []).map(clip).slice(0, 30),
  };
}
const { ProjectOrchestrator } = require('./project-orchestrator');
const { HubView } = require('./hub-view');
const { RulesStore, MemoryStore, SkillsStore, AgentsStore, normalize } = require('./knowledge');
const { quickAI, validateRulePrompt, tagMemoryPrompt, draftSkillPrompt } = require('./ai-quick');
const gate = require('./gate');
const { ProjectIndexManager } = require('./lib/project-index/manager');
const { projectContext: gateProjectContext } = require('./lib/gate-context');
const AUTO_EFFORT = { rapido: 'low', construcao: 'medium', critico: 'high' };
const workStatus = require('./work-status');
const { installErrorGuard } = require('./error-guard');
const { hygiene: kbHygiene } = require('./kb-hygiene');
const { buildRepoMap, formatRepoMap, clearRepoMapCache, verificationRoots, planVerification } = require('./repo-map');
const { CheckpointStore } = require('./checkpoints');
const { TurnReviewPanel, canDiff, formatFor } = require('./turn-review');
const { WorktreeManager } = require('./worktrees');
const { ToolStore, McpStore } = require('./toolsmith');
const { IdeBridge } = require('./ide-bridge');
const { registerInlineEdit } = require('./inline-edit');
const { UiRegistry, openPanelTab } = require('./ui-registry');
const { registerSideViews } = require('./side-views');
const { registerBrowserView } = require('./browser-view');
const { registerTerminalView } = require('./terminal-view');
const { checkAgyOnUpdate } = require('./agy-probe');
const { InflightStore, resumePrompt } = require('./inflight');
const { buildDiagnostics, recentTurnDiagnostics, asksForTurnLog, refersToTurnFailure, redactAll } = require('./diagnostics');
const { buildSpendReport, formatSpendReport } = require('./spend-report');
const updates = require('./updates');
const { QuotaForecast, forecastText } = require('./quota-forecast');
const { RouterStats } = require('./router-learning');
const proc = require('./lib/proc');

let VaultCtor = null;
try {
  ({ Vault: VaultCtor } = require('./vault'));
} catch {}

const RESERVED_MCPS = new Set(['apotheosys', 'apotheosys-ide', 'apotheosys-browser', 'claude', 'gemini', 'gpt']);
const IDE_PLAN_TOOLS = [
  'ide_state',
  'ide_editor_read',
  'ide_diagnostics',
  'ide_symbols',
  'ide_terminal_list',
  'ide_config_get',
  'ide_debug_breakpoints',
  'ide_command',
  'ide_theme',
  'ide_window',
];
const IDE_ALL_TOOLS = [
  'ide_state',
  'ide_layout',
  'ide_editor_open',
  'ide_editor_read',
  'ide_editor_edit',
  'ide_editor_diff',
  'ide_editor_close',
  'ide_diagnostics',
  'ide_symbols',
  'ide_terminal_create',
  'ide_terminal_run',
  'ide_terminal_list',
  'ide_terminal_kill',
  'ide_debug_start',
  'ide_debug_stop',
  'ide_debug_breakpoints',
  'ide_command',
  'ide_config_get',
  'ide_config_set',
  'ide_theme',
  'ide_notify',
  'ide_window',
];

function splitCommand(cmd) {
  const parts = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(cmd || '')))) {
    parts.push(m[1] != null ? m[1] : m[2] != null ? m[2] : m[3]);
  }
  return parts;
}

const USAGE_FETCHERS = { claude: fetchClaudeUsage, gemini: fetchGeminiUsage, gpt: fetchGptUsage };
const ALLOWED_IMG_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const DRIVE_ROOTS_TTL_MS = 60000;
let driveRootsCache = null;

const ACCESS_LABEL = { ask: 'pedir tudo', edits: 'edita sem pedir', auto: 'quase tudo', full: 'acesso total' };
const ACCESS_MODES = {
  ask: { claude: 'manual', gemini: 'default', gpt: 'ask' },
  edits: { claude: 'acceptEdits', gemini: 'accept-edits', gpt: 'edits' },
  auto: { claude: 'auto', gemini: 'auto', gpt: 'auto' },
  full: { claude: 'bypassPermissions', gemini: 'auto', gpt: 'full' },
};

function driveRoots() {
  if (process.platform !== 'win32') return ['/'];
  const now = Date.now();
  if (driveRootsCache && now - driveRootsCache.at < DRIVE_ROOTS_TTL_MS) return driveRootsCache.roots;
  const roots = [];
  for (let c = 67; c <= 90; c++) {
    const root = String.fromCharCode(c) + ':\\';
    try {
      if (fs.existsSync(root)) roots.push(root);
    } catch {
    }
  }
  driveRootsCache = { at: now, roots };
  return roots;
}

function detectElevated() {
  if (process.platform !== 'win32') return Promise.resolve(typeof process.getuid === 'function' && process.getuid() === 0);
  return new Promise((resolve) => {
    cp.exec('net session', { windowsHide: true }, (err) => resolve(!err));
  });
}

const VIEW_ID = 'apotheosys.chat';
const EDITOR_PANEL_ID = 'apotheosys.chatEditor';
const HUB_EVENTS = new Set(['session', 'providers', 'subUsage', 'busy', 'permission', 'permissionsCancelled', 'turnEnd', 'recent', 'settings', 'kb', 'reset']);
const DEFAULT_ORCHESTRATOR = 'unified:auto';
// o usuário dizendo que o turno anterior não resolveu (conta como falha daquela IA no roteador)
// o agy encerra qualquer chamada de ferramenta MCP em 180s (fixo no servidor dele)
const BRIDGE_CALL_DEADLINE_S = 150;
const AGENT_SILENCE_MS = 10 * 60 * 1000;
const TURN_REPLY_NOTICE_MS = 60 * 1000;
const TURN_REPLY_REPEAT_MS = 3 * 60 * 1000;
const AGENT_DEADLINE_GRACE_MS = 30 * 1000;
const AGENT_PREPARATION_MS = 90 * 1000;
const AGENT_HOLD_MS = 30 * 60 * 1000;
const AGENT_SYNTHESIS_MS = 5 * 60 * 1000;
const AGENT_INTERRUPT_MS = 15 * 1000;

function combineTurnUsage(before, after, beforeEngine, afterEngine) {
  if (!before || !after) return before || after;
  const usage = { ...before, ...after };
  for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'thought', 'durationMs', 'costUsd']) {
    if (before[key] != null || after[key] != null) usage[key] = (before[key] || 0) + (after[key] || 0);
  }
  usage.byModel = { ...before.byModel };
  for (const [model, current] of Object.entries(after.byModel || {})) {
    const previous = usage.byModel[model];
    usage.byModel[model] = previous
      ? { tokens: (previous.tokens || 0) + (current.tokens || 0), costUsd: (previous.costUsd || 0) + (current.costUsd || 0) }
      : current;
  }
  if (before.byEngine || after.byEngine || (beforeEngine && afterEngine && beforeEngine !== afterEngine)) {
    const parts = (value, engine) => value.byEngine || {
      [engine || 'desconhecida']: {
        tokens: (value.input || 0) + (value.output || 0) + (value.cacheRead || 0) + (value.cacheWrite || 0),
        cacheRead: value.cacheRead || 0,
      },
    };
    usage.byEngine = { ...parts(before, beforeEngine) };
    for (const [engine, current] of Object.entries(parts(after, afterEngine))) {
      const previous = usage.byEngine[engine];
      usage.byEngine[engine] = previous
        ? { tokens: previous.tokens + current.tokens, cacheRead: previous.cacheRead + current.cacheRead }
        : current;
    }
  }
  return usage;
}
const REDO_COMPLAINT =
  /(n[aã]o (funcionou|deu certo|resolveu|era isso|ficou bom|mudou nada)|ainda (est[aá]|t[aá]|continua) (errado|quebrado|com erro|dando erro|bugado)|continua (dando|com) (o mesmo )?erro|(t[aá]|est[aá]) errado|refa[zç]a?\b|desfaz|piorou|quebrou( tudo)?|voc[eê] (errou|quebrou))/i;

const AUTONOMY = [
  { value: 'perguntar', name: 'Perguntar antes', description: 'Mostra o plano antes de criar agentes e pede permissão para editar e rodar comandos.' },
  { value: 'auto', name: 'Automático', description: 'Decide e executa. Só pergunta antes de ações irreversíveis.' },
  { value: 'planejar', name: 'Só planejar', description: 'Lê e propõe, não edita nada.' },
];

const LEARN_RULE_RE = /\b(nunca\s+(?:fa[çc]a|use|coloque|escreva|crie|rode|fale|envie|mude|altere)|jamais\s+\w+|n[ãa]o\s+use\b|sempre\s+(?:use|fa[çc]a|escreva|responda|siga|rode|prefira)|a\s+partir\s+de\s+agora|da\s+pr[óo]xima\s+vez|pare\s+de\s+\w+)/i;
const LEARN_PREF_RE = /\b(prefiro\s+que|eu\s+prefiro|lembre(?:-se)?\s+(?:que|de)|guarde\s+(?:que|isso)|anote\s+(?:que|isso)|aqui\s+(?:usamos|a\s+gente\s+usa)|neste\s+projeto\s+(?:usamos|sempre|nunca))/i;
const LEARN_STOP = new Set([
  'para', 'como', 'quando', 'onde', 'isso', 'essa', 'esse', 'aqui', 'voce', 'mais', 'menos',
  'muito', 'pode', 'deve', 'faca', 'fazer', 'sempre', 'nunca', 'agora', 'partir', 'proxima',
  'prefiro', 'lembre', 'usamos', 'projeto', 'neste', 'sobre', 'entre', 'antes', 'depois',
]);

function detectRepos(cwd) {
  const isRepo = (d) => {
    try {
      return fs.existsSync(path.join(d, '.git'));
    } catch {
      return false;
    }
  };
  if (isRepo(cwd)) return { root: true, list: [] };
  const list = [];
  const skip = /^(node_modules|\.git|dist|build|out|\.next|coverage|vendor|\.venv|venv)$/i;
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || skip.test(e.name) || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (isRepo(full)) list.push(path.relative(cwd, full).replace(/\\/g, '/'));
      else if (depth < 2 && list.length < 30) walk(full, depth + 1);
    }
  };
  walk(cwd, 1);
  return { root: false, list };
}

function nodeRuntime() {
  const configured = vscode.workspace.getConfiguration('apotheosys').get('nodePath');
  if (configured) return { command: configured, env: {} };
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

// Arquivo de settings com o guarda de economia (hook PreToolUse do Claude Code). O hook roda sem
// shell (command + args), então funciona no Windows mesmo sem Git Bash. Sem "onFailure": esta versão
// do Claude Code ignora o hook inteiro se o valor não for aceito. Erro no guarda libera a ferramenta
// (ele mesmo trata as exceções). Desligável em apotheosys.guard.enabled.
// ledgerPtr: ponteiro do Livro da conversa deste chat, para o guarda lembrar as decisões presas a
// um arquivo antes de editá-lo (cada chat tem o seu arquivo de settings)
function cliRestricted(c) {
  return (c || vscode.workspace.getConfiguration('apotheosys')).get('cli.restrict', false) === true;
}

function cliRestrictEnv(c) {
  return cliRestricted(c) ? { APO_CLI_RESTRICT: '1' } : {};
}

function guardSettingsFile(storageDir, ledgerPtr) {
  const c = vscode.workspace.getConfiguration('apotheosys');
  if (c.get('guard.enabled', false) !== true) return null;
  try {
    const rt = nodeRuntime();
    const script = path.join(__dirname, 'mcp', 'hooks', 'guard.js');
    // orçamento de cada subagente (passos, contexto, minutos); 0 desliga aquele limite
    const big = 1e9;
    const b = (k, d) => {
      const v = Number(c.get(k, d));
      return String(v > 0 ? v : big);
    };
    const args = [script, '--agent-steps', b('agents.budget.steps', 60), '--agent-ctx', b('agents.budget.contextTokens', 120000), '--agent-min', b('agents.budget.minutes', 0)];
    if (ledgerPtr) args.push('--ledger', ledgerPtr);
    const settings = {
      hooks: {
        // todas as ferramentas: o orçamento conta cada passo do subagente
        PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: rt.command, args, timeout: 10 }] }],
      },
    };
    fs.mkdirSync(storageDir, { recursive: true });
    const file = path.join(storageDir, ledgerPtr ? `guard-settings-${path.basename(ledgerPtr, '.json')}.json` : 'guard-settings.json');
    const text = JSON.stringify(settings, null, 2);
    let cur = '';
    try {
      cur = fs.readFileSync(file, 'utf8');
    } catch {}
    if (cur !== text) fs.writeFileSync(file, text);
    return file;
  } catch {
    return null;
  }
}

function workspaceCwd() {
  const folders = vscode.workspace.workspaceFolders;
  return folders && folders.length ? folders[0].uri.fsPath : os.homedir();
}

function hasProjectWorkspace() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || !folders.length) return false;
  const first = folders[0].uri && folders[0].uri.fsPath;
  if (!first) return false;
  return path.resolve(first).toLowerCase() !== path.resolve(os.homedir()).toLowerCase();
}

function config() {
  return vscode.workspace.getConfiguration('apotheosys');
}

function normPath(p) {
  return String(p || '').replace(/^\/(?=[a-zA-Z]:)/, '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
}

function verificationFileStamp(file) {
  try {
    const st = fs.statSync(file, { bigint: true });
    return st.isFile() ? [st.size, st.mtimeNs, st.ctimeNs].join(':') : null;
  } catch {
    return null;
  }
}

function timeAgo(value) {
  const t = new Date(value).getTime();
  if (!t) return '';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'agora';
  if (s < 3600) return `há ${Math.round(s / 60)} min`;
  if (s < 86400) return `há ${Math.round(s / 3600)} h`;
  return new Date(t).toLocaleDateString('pt-BR');
}

function extractLearnTags(text, kind) {
  const words = normalize(text)
    .split(/[^a-z0-9-]+/)
    .filter((w) => w.length >= 3 && !LEARN_STOP.has(w) && !/^\d+$/.test(w));
  const tags = [...new Set(words)].slice(0, 3);
  const base = kind === 'regra' ? 'regra' : 'preferencia';
  if (!tags.includes(base)) tags.unshift(base);
  return tags.slice(0, 4);
}

// O que vai para o resumo. Antes era só o fim da conversa (~14 mil caracteres): numa conversa longa
// o pedido original e o resumo da compactação anterior eram os primeiros a cair. Agora entram
// sempre: o começo (pedido original ou resumo anterior), todos os pedidos do usuário (curtos) e o
// trecho final que couber. focus: o que o usuário pediu para preservar (/compact <foco>).
function compactPrompt(transcript, focus) {
  const MAX = 16000;
  const clip = (s, n) => (s.length > n ? s.slice(0, n) + '…' : s);
  const fmt = (t, n) => `${t.role === 'user' ? 'Usuário' : 'Orquestrador'}: ${clip(String(t.text || ''), n)}`;
  const head = transcript.length ? fmt(transcript[0], 4000) : '';
  const asks = transcript
    .slice(1)
    .filter((t) => t.role === 'user')
    .map((t) => `- ${clip(String(t.text || '').replace(/\s+/g, ' ').trim(), 300)}`);
  let asksText = asks.join('\n');
  if (asksText.length > 3000) asksText = '…\n' + asksText.slice(-3000);
  const tail = [];
  let size = head.length + asksText.length;
  for (let i = transcript.length - 1; i >= 1 && size < MAX; i--) {
    const s = fmt(transcript[i], 2500);
    tail.unshift(s);
    size += s.length;
  }
  const focusLine = focus ? `\nO usuário pediu para preservar com prioridade: ${clip(String(focus), 500)}\n` : '';
  return `Resuma a conversa abaixo para continuar o trabalho sem perder contexto.
Português do Brasil, direto, sem travessão. Preserve as decisões antigas (estão no começo) e não só as recentes.${focusLine}
Preserve os últimos comandos confirmados e seus resultados, o erro pendente e os caminhos já alterados. Informe quando uma verificação ainda está pendente.

Começo da conversa (pedido original ou resumo anterior):
${head}

Todos os pedidos do usuário, em ordem:
${asksText || '(nenhum além do primeiro)'}

Trecho final da conversa:
${tail.join('\n\n')}

Responda SOMENTE com JSON:
{"resumo": "objetivo e estado atual em 2 a 4 frases", "decisoes": ["decisões tomadas"], "arquivos": ["caminhos de arquivos relevantes"], "pendencias": ["o que ainda falta fazer"]}`;
}

function deterministicCompact(transcript) {
  const users = transcript.filter((t) => t.role === 'user').map((t) => String(t.text || '').trim()).filter(Boolean);
  const assistants = transcript.filter((t) => t.role !== 'user').map((t) => String(t.text || '').trim()).filter(Boolean);
  const joined = transcript.map((t) => String(t.text || '')).join('\n');
  const fileMatches = [...new Set((joined.match(/(?:[\w.-]+[\\/])+[\w.-]+\.[a-z0-9]{1,8}/gi) || []).slice(0, 15))];
  const parts = ['Resumo da conversa compactada:'];
  if (users.length) {
    parts.push('Pedidos recentes do usuário:');
    users.slice(-4).forEach((u) => parts.push(`- ${u.replace(/\s+/g, ' ').slice(0, 240)}`));
  }
  if (fileMatches.length) parts.push(`Arquivos citados: ${fileMatches.join(', ')}`);
  if (assistants.length) {
    const last = assistants[assistants.length - 1].replace(/\s+/g, ' ').slice(-850);
    parts.push(`Último estado reportado: ${last}`);
  }
  return parts.join('\n');
}

// Configurações que a aba Limites do chat grava (setSetting): faixa [mín, máx, padrão] das numéricas
const NUM_SETTINGS = {
  'verify.maxCycles': [1, 5, 2],
  'compact.idleMinutes': [1, 240, 10],
  'compact.threshold': [10, 95, 50],
  'compact.hardPercent': [10, 95, 75],
  'compact.failoverTurns': [0, 200, 10],
  'compact.failoverPercent': [5, 95, 25],
  'compact.maxChars': [50000, 5000000, 600000],
  'spend.alertTokens': [0, 1e10, 20000000],
};
const BOOL_SETTINGS = new Set(['routing.smart', 'verify.enabled', 'checkpoints.enabled', 'compact.auto', 'gemini.probeOnUpdate', 'updates.check']);

function clampSetting(value, [min, max, def]) {
  const v = Number(value);
  return Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : def;
}

// Compactação logo depois do turno (ver postTurnCompactReason)
// padrões; o usuário ajusta em apotheosys.compact.*
function compactLimits(c) {
  const num = (key, def, min, max) => {
    const v = Number(c.get(key, def));
    return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : def;
  };
  const maxChars = num('compact.maxChars', 600000, 50000, 5000000);
  return {
    failoverTurns: Math.round(num('compact.failoverTurns', 10, 0, 200)),
    failoverPercent: num('compact.failoverPercent', 25, 5, 95),
    // depois de um failover o teto de tamanho cai para ~40% do teto normal (250 mil no padrão)
    failoverChars: Math.round(maxChars / 2.4),
    hardPercent: num('compact.hardPercent', 75, 10, 95),
    maxChars,
  };
}

// detectRepos varre até 2 níveis de pastas; o resultado muda raramente
const REPOS_TTL_MS = 60000;
const reposCache = new Map();

function detectReposCached(cwd) {
  const key = normPath(cwd);
  const hit = reposCache.get(key);
  if (hit && Date.now() - hit.at < REPOS_TTL_MS) return hit.value;
  const value = detectRepos(cwd);
  reposCache.set(key, { at: Date.now(), value });
  if (reposCache.size > 20) reposCache.delete(reposCache.keys().next().value);
  return value;
}

const LOGIN_RE = /auth|login|credential|sign.?in|unauthenticated|not logged/i;

const DOCK_EVENTS = new Set(['busy', 'turnEnd', 'reset', 'session', 'permissionsCancelled']);

const SHARED_KEYS = [
  'output',
  'providers',
  'detecting',
  'loginPolls',
  'installing',
  'forcedLimits',
  'liveLimits',
  'autonomy',
  'efforts',
  'subUsage',
  'usageFetch',
  'usageInitialized',
  'isAdmin',
  'storageDir',
  'kbDir',
  'store',
  'checkpoints',
  'worktreeManagers',
  'rules',
  'memory',
  'skills',
  'agents',
  'tools',
  'mcps',
  'notifiedToolsmith',
  'rulesPanel',
  'hub',
  'ideBridge',
  'ideBridgeInfo',
  'ideBridgeReady',
  'uiRegistry',
  'vault',
  'agentLog',
  'sideViews',
  'projectOrchestrator',
  'channelSeq',
];

const TURN_EVENTS = new Set(['update', 'turnEnd', 'note', 'permission', 'permissionsCancelled', 'learnSuggestion', 'undoResult', 'error', 'verifyStatus', 'contextStats', 'worktrees', 'toolsmith']);

// O canal de saída do VS Code não deixa ler o que foi escrito: guarda as últimas linhas em memória
// para o diagnóstico (comando "Apotheosys: Gerar diagnóstico").
const LOG_TAIL_LINES = 3000;
function withLogTail(channel) {
  const tail = [];
  const orig = channel.appendLine.bind(channel);
  channel.appendLine = (s) => {
    String(s).split(/\r?\n/).forEach((l) => tail.push(l));
    if (tail.length > LOG_TAIL_LINES) tail.splice(0, tail.length - LOG_TAIL_LINES);
    return orig(s);
  };
  channel.tailText = () => tail.join('\n');
  return channel;
}

class ApotheosysProvider {
  constructor(context, parent) {
    this.context = context;
    this.parent = parent || null;
    this.tabs = new Set();
    this.docked = false;
    this.dockUnseen = 0;
    this.restoredTitle = '';
    if (this.parent) this.bindShared(this.parent);
    else this.initShared(context);
    if (!this.parent) {
      this.dockTabs = [this];
      this.activeDock = this;
      this.dockTimer = null;
      this.dockRestored = false;
      this.bgChats = new Set();
      this.bgStatus = null;
    }
    this.view = null;
    this.editorPanel = null;
    this.readyWebviews = new Set();
    this.lastSurface = 'sidebar';
    this._hydrateTarget = null;
    this.webviewReady = false;
    this.pendingUiAction = null;
    this.pendingHubAction = null;
    this.engine = null;
    this.starting = null;
    this.startSeq = 0;
    this.silentDepth = 0;
    this.lastResumeFrom = null;
    this.busy = false;
    this.permissions = new Map();
    this.permPayloads = new Map();
    this.remotePermPayloads = new Map();
    this.permOwners = new Map();
    this.permSeq = 0;
    this.unseen = 0;
    let saved = context.globalState.get('orchestrator', DEFAULT_ORCHESTRATOR);
    if (!/^(claude|gemini|gpt|unified):/.test(saved)) saved = DEFAULT_ORCHESTRATOR;
    this.orchestrator = saved;
    this.preferred = saved;
    this.fallback = null;
    this.transcript = [];
    this.gatePending = [];
    this.gateTier = null;
    this.turnText = '';
    this.turnFiles = new Set();
    this.activeCheckpoint = null;
    this.handoff = null;
    this.helperNoteKey = '';
    this.runningAgents = new Map();
    this.agySubs = [];
    this.subMeta = new Map();
    this.subWarned = new Set();
    this.pendingKills = new Set();
    this.pendingProviderChanges = new Map();
    this.pendingModelConfig = new Map();
    this.pendingAccessRestart = false;
    this.queue = [];
    this.pendingSteer = null;
    this.steerNote = null;
    this.verifyCycle = 0;
    this.pendingVerifyFix = null;
    this.verifyAbort = null;
    this.disposePromise = null;
    this.rulesKey = '';
    this.sentMemoryIds = new Set();
    this.saveTimer = null;
    this.session = null;
    this.pendingResume = null;
    this.resumedFrom = null;
    this.lastSystemPromptLen = 0;
    this.lastRepoMap = null;
    this.lastUsageCtx = null;
    this.turnAudit = null;
    this.lastEditor = vscode.window.activeTextEditor;
    this._activeSink = null;
    this._bgSink = null;
    this._activeRequester = null;
    this._activeChannelId = null;
    this._activeChannelNote = '';
    this.idleCompactTimer = null;
    this.compacting = null;
    // Troca de engine dentro de um turno (failover, sessão perdida, primeira subida): stop() não
    // pode zerar busy nessa janela, senão um prompt novo roda em paralelo.
    this.swapDepth = 0;
    // turno rodando na engine desta instância (inclui turnos de outros chats no orquestrador único)
    this.turnRunning = false;
    // Parar pedido enquanto não havia engine para receber o cancel: aplicado antes do próximo envio
    this.cancelPending = false;
    this.turnsSinceCompact = 0;
    this.postTurnCompactTimer = null;
    this.compactBackground = false;
    this.compactAbandoned = false;
    this.channelSeq = (this.channelSeq || 0) + 1;
    this.channelNumber = this.channelSeq;
    this.channelId = `chat-${this.channelSeq}`;
    this.channelLabel = this.parent ? `Chat #${this.channelSeq}` : 'Chat #1 (Principal)';
    if (this.projectOrchestrator) {
      this.projectOrchestrator.registerChannel(
        this.channelId,
        { label: this.channelLabel },
        { post: (msg) => this.postLocal(msg), focus: () => this.focusChatSurface() }
      );
      if (!this.parent && this.singlePerProjectEnabled()) {
        this.projectOrchestrator.ensureRole().catch((e) => {
          this.output.appendLine(`[orquestrador-projeto] falha na eleição: ${e.message}`);
        });
      }
    }

    this.disposables = [
      ...(this.parent ? [] : [this.output]),
      vscode.window.onDidChangeActiveTextEditor((ed) => {
        if (ed) this.lastEditor = ed;
        this.postActiveFile();
      }),
      vscode.window.onDidChangeTextEditorSelection((ev) => {
        if (ev.textEditor === vscode.window.activeTextEditor) {
          this.lastEditor = ev.textEditor;
          this.postActiveFile();
        }
      }),
      vscode.workspace.onDidCloseTextDocument(() => this.postActiveFile()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!this.parent && e.affectsConfiguration('apotheosys.models.policy')) this.syncLegacyModelPolicy();
        if ((e.affectsConfiguration('apotheosys.access') || e.affectsConfiguration('apotheosys.security.allowChatCredentials')) && !this.applyingAccess) this.onAccessChanged().catch((err) => this.postError(err));
        if (e.affectsConfiguration('apotheosys.limits') || e.affectsConfiguration('apotheosys.subagents')) {
          this.postSettings();
          this.postSession();
        }
        if (e.affectsConfiguration('apotheosys.routing') || e.affectsConfiguration('apotheosys.verify') || e.affectsConfiguration('apotheosys.checkpoints') || e.affectsConfiguration('apotheosys.compact')) {
          this.postSettings();
        }
        if (e.affectsConfiguration('apotheosys.routing') || e.affectsConfiguration('apotheosys.verify')) {
          if (this.engine && !this.engineBusy()) this.restartKeepingChat().catch((err) => this.postError(err));
          else if (this.engine) this.pendingAccessRestart = true;
        }
      }),
    ];
    if (typeof vscode.workspace.onDidGrantWorkspaceTrust === 'function') {
      this.disposables.push(
        vscode.workspace.onDidGrantWorkspaceTrust(() => {
          this.onAccessChanged().catch((err) => this.postError(err));
        })
      );
    }
    if (!this.parent) {
      this.watchModelPolicy();
      detectElevated().then((v) => {
        this.isAdmin = v;
        this.postSettings();
      });
    }
  }

  initShared(context) {
    this.output = withLogTail(vscode.window.createOutputChannel('Apotheosys'));
    this.quotaForecast = new QuotaForecast(context.globalState.get('apotheosys.quotaForecast'));
    this.routerStats = new RouterStats(context.globalState.get('apotheosys.routerStats'));
    this.providers = {};
    this.detecting = null;
    this.loginPolls = {};
    this.installing = {};
    this.forcedLimits = {};
    this.liveLimits = {};
    this.storageDir = context.globalStorageUri.fsPath;
    const modelPolicyHome = process.env.APO_UI_RESULT ? path.dirname(process.env.APO_UI_RESULT) : accountStore.home;
    this.modelPolicyStore = new ModelPolicyStore(modelPolicyHome);
    this.modelPolicySource = crypto.createHash('sha256').update(this.storageDir).digest('hex');
    this.store = new SessionStore(path.join(this.storageDir, 'sessions'), { version: context.extension?.packageJSON?.version });
    this.checkpoints = new CheckpointStore(this.storageDir);
    this.inflight = new InflightStore(this.storageDir);
    this.worktreeManagers = new Map();
    this.kbDir = path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'Apotheosys');
    if (!fs.existsSync(this.kbDir)) fs.mkdirSync(this.kbDir, { recursive: true });
    for (const f of ['memory.json', 'memory-hits.json', 'rules.json']) {
      const oldF = path.join(this.storageDir, f);
      const newF = path.join(this.kbDir, f);
      if (fs.existsSync(oldF) && !fs.existsSync(newF)) try { fs.copyFileSync(oldF, newF); } catch {}
    }
    this.rules = new RulesStore(this.kbDir);
    this.memory = new MemoryStore(this.kbDir);
    this.skills = new SkillsStore();
    this.agents = new AgentsStore();
    this.tools = new ToolStore(this.storageDir);
    this.mcps = new McpStore(this.storageDir);
    this.notifiedToolsmith = new Set();
    this.rulesPanel = new RulesPanel(this);
    this.gitGraphPanel = new GitGraphPanel(this);
    this.hub = new HubView(this);
    this.channelSeq = 0;
    this.projectOrchestrator = hasProjectWorkspace()
      ? new ProjectOrchestrator({
          cwd: workspaceCwd(),
          executor: (req, sink, ctxNote) => this.executeProjectTurn(req, sink, ctxNote),
          onCancelActive: () => (this._projectExecutor || this).cancelLocalEngine(),
          onAnswerPermission: (reqId, optionId) => (this._projectExecutor || this).answerLocalPermission(reqId, optionId),
          getOrchestratorLabel: () => this.orchestratorName(),
          onStateChange: () => this.scheduleSideViews(),
        })
      : null;
    this.ideBridge = new IdeBridge({
      getAccessLevel: () => this.effectiveAccessLevel(),
      getCwd: () => workspaceCwd(),
      provider: this,
    });
    this.ideBridgeInfo = null;
    this.ideBridgeReady = null;
    this.uiRegistry = new UiRegistry(context);
    this.vault = null;
    try {
      if (VaultCtor) this.vault = new VaultCtor(context);
    } catch (e) {
      this.output.appendLine(`[cofre] não consegui iniciar: ${e.message}`);
    }
    this.ideBridge.setUiRegistry(this.uiRegistry);
    this.ideBridge.setVault(this.vault);
    this.agentLog = new Map();
    this.sideViews = null;
    this.autonomy = context.globalState.get('autonomy', 'perguntar');
    this.efforts = context.globalState.get('efforts', {});
    this.subUsage = context.globalState.get('subUsage', {});
    this.usageFetch = {};
    this.usageInitialized = false;
    this.isAdmin = false;
  }

  bindShared(parent) {
    SHARED_KEYS.forEach((key) => {
      Object.defineProperty(this, key, {
        configurable: true,
        enumerable: true,
        get: () => parent[key],
        set: (v) => {
          parent[key] = v;
        },
      });
    });
  }

  clearSaveTimer() {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
  }

  dockHost() {
    return this.parent || this;
  }

  isDockActive() {
    const host = this.dockHost();
    return !!host.view && host.activeDock === this;
  }

  chatWebviews() {
    const out = [];
    const host = this.dockHost();
    // ao fechar a IDE a vista/painel pode já ter sido descartado: ler .webview lança "Webview is disposed"
    const take = (holder) => {
      try {
        if (holder && holder.webview) out.push(holder.webview);
      } catch {}
    };
    if (host.view && host.activeDock === this) take(host.view);
    take(this.editorPanel);
    return out;
  }

  hasVisibleChat() {
    const host = this.dockHost();
    return !!((host.view && host.view.visible && host.activeDock === this) || (this.editorPanel && this.editorPanel.visible));
  }

  editorTitle(title) {
    const t = String(title || '').trim();
    return t ? `Apotheosys: ${t.length > 42 ? t.slice(0, 42) + '…' : t}` : 'Apotheosys';
  }

  async focusChatSurface() {
    if (this.editorPanel && (this.lastSurface === 'editor' || !this.view)) {
      this.editorPanel.reveal(undefined, false);
      return;
    }
    if (this.docked || !this.parent) this.dockHost().selectDock(this);
    await vscode.commands.executeCommand(VIEW_ID + '.focus');
  }

  openInEditor(column) {
    this.lastSurface = 'editor';
    if (this.editorPanel) {
      this.editorPanel.reveal(column || vscode.ViewColumn.Active, false);
      this.clearBadge();
      return;
    }
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel(
      EDITOR_PANEL_ID,
      this.editorTitle(this.session && this.session.title),
      column || vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] }
    );
    panel.iconPath = vscode.Uri.joinPath(media, 'logo.png');
    panel.webview.html = this.html(panel.webview, media, { isEditor: true });
    panel.webview.onDidReceiveMessage((m) => this.onMessage(m, panel.webview).catch((e) => this.postError(e)));
    panel.onDidChangeViewState((ev) => {
      if (ev.webviewPanel.visible) {
        this.lastSurface = 'editor';
        this.clearBadge();
      }
    });
    // guardado agora: depois do descarte, ler panel.webview lança "Webview is disposed"
    const panelWebview = panel.webview;
    panel.onDidDispose(() => {
      this.readyWebviews.delete(panelWebview);
      if (this.editorPanel === panel) this.editorPanel = null;
      this.webviewReady = this.readyWebviews.size > 0;
      if (this.parent) {
        if (this.isWorking()) {
          this.parent.sendToBackground(this);
          return;
        }
        this.parent.tabs.delete(this);
        this.dispose();
        return;
      }
      if (!this.view && this.isWorking()) this.notifyKeepsRunning();
    });
    this.editorPanel = panel;
    this.clearBadge();
  }

  activeChat() {
    return [this, ...this.tabs].find((x) => x.editorPanel && x.editorPanel.active) || this.activeDock || this;
  }

  dockLabel() {
    const t = (this.session && this.session.title) || this.restoredTitle || '';
    if (t) return t;
    return this.parent ? 'Nova conversa' : 'Principal';
  }

  tabsPayload() {
    return {
      type: 'tabs',
      active: this.activeDock ? this.activeDock.channelId : this.channelId,
      tabs: this.dockTabs.map((p) => ({
        id: p.channelId,
        label: p.dockLabel(),
        pinned: p === this,
        busy: !!p.busy,
        unseen: p === this.activeDock ? 0 : p.dockUnseen,
        waiting: p.permissions.size + p.remotePermPayloads.size,
      })),
    };
  }

  postTabs() {
    if (this.parent) return this.parent.scheduleTabs();
    if (this.dockTimer) {
      clearTimeout(this.dockTimer);
      this.dockTimer = null;
    }
    if (this.view) {
      try {
        this.view.webview.postMessage(this.tabsPayload());
      } catch {} // vista descartada ao fechar a IDE
    }
    this.saveDockState();
  }

  scheduleTabs() {
    if (this.parent) return this.parent.scheduleTabs();
    if (this.dockTimer) return;
    this.dockTimer = setTimeout(() => {
      this.dockTimer = null;
      this.postTabs();
    }, 60);
  }

  saveDockState() {
    if (this.parent || !this.dockRestored) return;
    const list = this.dockTabs
      .filter((p) => p !== this)
      .map((p) => ({ id: (p.session && p.session.id) || (p.pendingHubAction && p.pendingHubAction.kind === 'openSession' ? p.pendingHubAction.id : null), title: p.dockLabel(), ch: p.channelId }))
      .filter((x) => x.id);
    const act = this.activeDock && this.activeDock !== this ? list.find((x) => x.ch === this.activeDock.channelId) : null;
    this.context.workspaceState.update('chatDockTabs', { list: list.map(({ id, title }) => ({ id, title })), activeId: act ? act.id : null }).then(undefined, () => {});
  }

  restoreDockState() {
    if (this.parent || this.dockRestored) return;
    this.dockRestored = true;
    const st = this.context.workspaceState.get('chatDockTabs');
    if (!st || !Array.isArray(st.list)) return;
    for (const item of st.list.slice(0, 20)) {
      if (!item || !item.id || !fs.existsSync(this.store.file(String(item.id)))) continue;
      const child = this.createDockChild();
      child.pendingHubAction = { kind: 'openSession', id: String(item.id) };
      child.restoredTitle = String(item.title || '');
      if (st.activeId && String(item.id) === String(st.activeId)) this.activeDock = child;
    }
  }

  createDockChild(afterIdx) {
    const child = new ApotheosysProvider(this.context, this);
    child.docked = true;
    this.tabs.add(child);
    const idx = Number.isInteger(afterIdx) ? afterIdx + 1 : this.dockTabs.length;
    this.dockTabs.splice(Math.max(1, Math.min(idx, this.dockTabs.length)), 0, child);
    return child;
  }

  newDockTab(opts) {
    const o = opts || {};
    const child = this.createDockChild(this.dockTabs.indexOf(this.activeDock));
    if (o.conversationId) child.pendingHubAction = { kind: 'openSession', id: String(o.conversationId) };
    this.selectDock(child);
    vscode.commands.executeCommand(VIEW_ID + '.focus').then(undefined, () => {});
    return child;
  }

  selectDock(p) {
    if (this.parent) return this.parent.selectDock(p);
    if (!p || !this.dockTabs.includes(p)) return;
    if (this.activeDock === p) {
      this.postTabs();
      return;
    }
    this.activeDock = p;
    p.dockUnseen = 0;
    this.postTabs();
    const wv = this.view && this.view.webview;
    if (wv) {
      wv.postMessage({ type: 'reset', keepDraft: true });
      this.view.description = (p.session && p.session.title) || '';
      if (p.readyWebviews.has(wv)) {
        p.hydrateWebview(wv);
        p.drainPendingUiAction();
      } else {
        p.onMessage({ type: 'ready' }, wv).catch((e) => p.postError(e));
      }
    }
    p.updateBadge();
  }

  isWorking() {
    return !!(this.busy || this.turnRunning || this.verifyAbort || this.queue.length || this.pendingVerifyFix);
  }

  workingCount() {
    if (this.parent) return this.parent.workingCount();
    return [this, ...this.tabs].filter((p) => p.isWorking()).length;
  }

  syncWorkingGuard() {
    if (this.parent) return this.parent.syncWorkingGuard();
    if (this.guardTimer) return;
    this.guardTimer = setTimeout(() => {
      this.guardTimer = null;
      this.renderWorkStatus();
      const n = this.workingCount();
      if (n === this.lastWorkingCount) return;
      this.lastWorkingCount = n;
      vscode.commands.executeCommand('setContext', 'apotheosys.working', n).then(undefined, () => {});
      if (!isApotheosysIde()) setCloseConfirm(this.context, n > 0).catch(() => {});
    }, 150);
  }

  // Barra de status da IDE e aviso do sistema: o mesmo estado para todas as conversas da janela
  renderWorkStatus() {
    if (this.parent) return this.parent.renderWorkStatus();
    const st = workStatus.workState(
      [this, ...this.tabs].map((p) => ({
        working: p.isWorking(),
        waiting: (p.permissions ? p.permissions.size : 0) + (p.remotePermPayloads ? p.remotePermPayloads.size : 0) > 0,
      }))
    );
    const prev = this.workState || 'idle';
    if (st.state !== prev) {
      if (st.state === 'working' && prev === 'idle') this.workSince = Date.now();
      const focused = !vscode.window.state || vscode.window.state.focused !== false;
      const msg = config().get('notify.enabled', true) !== false ? workStatus.notice(prev, st.state, focused) : null;
      if (msg) {
        vscode.window.showInformationMessage(`Apotheosys: ${msg}`, 'Abrir o chat').then((pick) => {
          if (pick) vscode.commands.executeCommand('apotheosys.focus');
        }, () => {});
      }
      this.workState = st.state;
    }
    if (!this.workBar) {
      this.workBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
      this.workBar.command = 'apotheosys.focus';
      this.context.subscriptions.push(this.workBar);
    }
    clearTimeout(this.workDoneTimer);
    clearInterval(this.workTick);
    this.workTick = null;
    const shown = st.state === 'idle' && this.workSince ? { state: 'done' } : st;
    const t = workStatus.statusText(shown, this.workSince, Date.now());
    if (!t) {
      this.workBar.hide();
      return;
    }
    this.workBar.text = t.text;
    this.workBar.tooltip = t.tooltip;
    this.workBar.backgroundColor = st.state === 'waiting' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    this.workBar.show();
    if (st.state === 'working') {
      this.workTick = setInterval(() => this.renderWorkStatus(), 60000);
      if (this.workTick.unref) this.workTick.unref();
    } else if (shown.state === 'done') {
      // "pronto" fica 10 minutos e some
      this.workDoneTimer = setTimeout(() => {
        this.workSince = 0;
        if (this.workBar) this.workBar.hide();
      }, 600000);
      if (this.workDoneTimer.unref) this.workDoneTimer.unref();
    }
  }

  notifyKeepsRunning() {
    vscode.window
      .showInformationMessage('Apotheosys: a conversa continua rodando mesmo com o chat fechado. Ela só para se você mandar parar.', 'Abrir chat', 'Parar agora')
      .then((a) => {
        if (a === 'Abrir chat') this.focusChatSurface().catch(() => {});
        else if (a === 'Parar agora') this.cancel();
      });
  }

  async closeDock(p, confirmed) {
    if (this.parent) return this.parent.closeDock(p, confirmed);
    if (!p || p === this || !this.dockTabs.includes(p)) return;
    let keepRunning = false;
    if (p.isWorking() && !confirmed) {
      const keep = 'Fechar e deixar rodando';
      const stopIt = 'Parar e fechar';
      const ok = await vscode.window.showWarningMessage(
        `"${p.dockLabel()}" ainda está trabalhando.`,
        { modal: true, detail: 'Se você fechar a aba, o trabalho continua em segundo plano até terminar e você recebe um aviso. Ele só para se você escolher parar.' },
        keep,
        stopIt
      );
      if (!ok) return;
      keepRunning = ok === keep;
    }
    const idx = this.dockTabs.indexOf(p);
    if (idx < 1) return;
    this.dockTabs.splice(idx, 1);
    if (this.activeDock === p) this.selectDock(this.dockTabs[Math.min(idx, this.dockTabs.length - 1)] || this);
    if (keepRunning) {
      this.sendToBackground(p);
      this.postTabs();
      return;
    }
    p.failPermissions();
    if (this.singlePerProjectEnabled()) this.projectOrchestrator.cancelChannel(p.channelId).catch(() => {});
    await p.dispose();
    this.postTabs();
  }

  sendToBackground(p) {
    if (this.parent) return this.parent.sendToBackground(p);
    if (!p || p === this) return;
    const di = this.dockTabs.indexOf(p);
    if (di > 0) this.dockTabs.splice(di, 1);
    p.docked = false;
    p.bgHidden = true;
    this.bgChats.add(p);
    this.updateBgStatus();
    this.postTabs();
    vscode.window
      .showInformationMessage(`Apotheosys: "${p.dockLabel()}" continua rodando em segundo plano. Ela só para se você mandar parar.`, 'Ver', 'Parar')
      .then((a) => {
        if (a === 'Ver') this.reopenBackground(p);
        else if (a === 'Parar') this.stopBackground(p);
      });
  }

  reopenBackground(p) {
    if (!p || !this.bgChats.has(p)) return;
    this.bgChats.delete(p);
    p.bgHidden = false;
    p.docked = true;
    this.dockTabs.push(p);
    this.updateBgStatus();
    this.selectDock(p);
    vscode.commands.executeCommand(VIEW_ID + '.focus').then(undefined, () => {});
  }

  async stopBackground(p) {
    if (!p || !this.bgChats.has(p)) return;
    this.bgChats.delete(p);
    this.updateBgStatus();
    p.failPermissions();
    await p.dispose();
  }

  backgroundDone(p) {
    if (!p || !this.bgChats.has(p) || p.isWorking()) return;
    this.bgChats.delete(p);
    this.updateBgStatus();
    p.saveSession();
    const id = p.session && p.session.id;
    const title = p.dockLabel();
    p.dispose();
    vscode.window.showInformationMessage(`Apotheosys: "${title}" terminou em segundo plano.`, ...(id ? ['Abrir'] : [])).then((a) => {
      if (a === 'Abrir' && id) this.newDockTab({ conversationId: id });
    });
  }

  backgroundNeedsYou(p) {
    vscode.window.showWarningMessage(`Apotheosys: "${p.dockLabel()}" está esperando sua permissão.`, 'Abrir').then((a) => {
      if (a === 'Abrir') this.reopenBackground(p);
    });
  }

  updateBgStatus() {
    if (this.parent) return this.parent.updateBgStatus();
    const n = this.bgChats.size;
    if (!n) {
      if (this.bgStatus) this.bgStatus.hide();
      return;
    }
    if (!this.bgStatus) {
      this.bgStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 91);
      this.bgStatus.command = 'apotheosys.backgroundChats';
    }
    this.bgStatus.text = `$(sync~spin) ${n} ${n === 1 ? 'conversa' : 'conversas'} em segundo plano`;
    this.bgStatus.tooltip = `Apotheosys: rodando até terminar, mesmo com o chat fechado.\n${[...this.bgChats].map((p) => '• ' + p.dockLabel()).join('\n')}\nClique para ver ou parar.`;
    this.bgStatus.show();
  }

  async pickBackground() {
    const items = [...this.bgChats].map((p) => ({ label: `$(sync~spin) ${p.dockLabel()}`, description: p.busy ? 'trabalhando' : 'na fila', p }));
    if (!items.length) {
      vscode.window.showInformationMessage('Apotheosys: nenhuma conversa rodando em segundo plano.');
      return;
    }
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Conversas rodando em segundo plano' });
    if (!picked) return;
    const a = await vscode.window.showQuickPick(['Abrir', 'Parar'], { placeHolder: picked.p.dockLabel() });
    if (a === 'Abrir') this.reopenBackground(picked.p);
    else if (a === 'Parar') await this.stopBackground(picked.p);
  }

  moveDock(p, to) {
    if (!p || p === this) return;
    const from = this.dockTabs.indexOf(p);
    if (from < 1) return;
    this.dockTabs.splice(from, 1);
    const dest = Math.max(1, Math.min(Number(to) || 1, this.dockTabs.length));
    this.dockTabs.splice(dest, 0, p);
    this.postTabs();
  }

  undockToEditor(p) {
    if (!p || !this.dockTabs.includes(p)) return;
    if (p === this) {
      p.openInEditor(vscode.ViewColumn.Active);
      if (this.dockTabs.length > 1) {
        this.selectDock(this.dockTabs[1]);
      } else {
        vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar').then(undefined, () => {});
      }
      return;
    }
    const idx = this.dockTabs.indexOf(p);
    this.dockTabs.splice(idx, 1);
    p.docked = false;
    if (this.activeDock === p) this.selectDock(this.dockTabs[Math.min(idx, this.dockTabs.length - 1)] || this);
    p.openInEditor(vscode.ViewColumn.Active);
    this.postTabs();
  }

  async onDockMessage(m, wv) {
    const find = (id) => this.dockTabs.find((x) => x.channelId === id);
    const active = this.activeDock || this;
    switch (m && m.type) {
      case 'tabNew':
        this.newDockTab();
        return;
      case 'tabSelect':
        this.selectDock(find(m.id));
        return;
      case 'tabClose':
        await this.closeDock(find(m.id));
        return;
      case 'tabCloseOthers': {
        const keep = find(m.id);
        for (const p of this.dockTabs.filter((x) => x !== this && x !== keep)) await this.closeDock(p);
        return;
      }
      case 'tabMove':
        this.moveDock(find(m.id), m.to);
        return;
      case 'tabToEditor':
        this.undockToEditor(find(m.id) || active);
        return;
      case 'tabPointerDrag':
        await this.handlePointerDrag(m, 'apotheosys.chat');
        return;
      case 'tabClear': {
        const t = find(m.id) || active;
        await t.newChat();
        return;
      }
      case 'tabAction': {
        if (m.action === 'accounts') return active.openOverlay('accounts');
        if (m.action === 'settings') return active.openOverlay('settings');
        if (m.action === 'rules') return this.openRules();
        if (m.action === 'popOut') return this.popOutChat();
        if (m.action === 'history') return active.pickHistory();
        if (m.action === 'restart') return active.restart();
        if (m.action === 'export') return active.exportSession();
        // o chat fica na barra lateral secundária: fechar o painel não para a conversa
        if (m.action === 'closePanel') return vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
        return;
      }
      case 'tabsReady':
        this.postTabs();
        return;
    }
    if (m && m.type === 'ready') this.postTabs();
    await active.onMessage(m, wv);
  }

  async handlePointerDrag(m, sourceView) {
    if (!m || !m.phase) return;
    try {
      await vscode.commands.executeCommand('_apotheosys.tabDrag', {
        phase: m.phase,
        id: String(m.id || ''),
        label: String(m.label || 'Apotheosys'),
        clientX: Number(m.clientX) || 0,
        clientY: Number(m.clientY) || 0,
        sourceView: String(sourceView || 'apotheosys.chat'),
      });
      return;
    } catch {}
    if (m.phase === 'end') {
      const x = Number(m.clientX) || 0;
      const y = Number(m.clientY) || 0;
      const w = Number(m.innerW) || 0;
      const h = Number(m.innerH) || 0;
      if (x < -16 || (w > 0 && x > w + 16) || (h > 0 && y > h + 16)) {
        await vscode.commands.executeCommand('apotheosys.openInEditor', { channelId: String(m.id || '') });
      }
    }
  }

  openChatTab(args) {
    const o = args && typeof args === 'object' ? args : {};
    const child = new ApotheosysProvider(this.context, this);
    this.tabs.add(child);
    if (o.conversationId) child.pendingHubAction = { kind: 'openSession', id: String(o.conversationId) };
    const column = Number.isInteger(o.viewColumn) && o.viewColumn !== 0 ? o.viewColumn : vscode.ViewColumn.Active;
    child.openInEditor(column);
    return child;
  }

  async popOutChat(args) {
    const chId = args && typeof args === 'object' ? String(args.channelId || '') : '';
    let target = chId && !chId.startsWith('session:') ? this.dockTabs.find((x) => x.channelId === chId) : null;
    if (target) {
      if (target.docked || target === this) this.undockToEditor(target);
      else target.openInEditor();
    } else if (chId.startsWith('session:')) {
      target = this.openChatTab({ conversationId: chId.slice(8) });
    } else {
      target = [this, ...this.tabs].find((x) => x.editorPanel && x.editorPanel.active);
      if (!target) {
        if (args && args.conversationId) {
          target = this.openChatTab(args);
        } else if (this.activeDock && this.activeDock !== this) {
          target = this.activeDock;
          this.undockToEditor(target);
        } else {
          target = this;
          target.openInEditor();
        }
      }
    }
    target.editorPanel.reveal(undefined, false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
  }

  async promptInChat(text) {
    if (!this.parent && this.activeDock && this.activeDock !== this) return this.activeDock.promptInChat(text);
    if (!this.webviewReady) {
      this.pendingHubAction = { kind: 'prompt', text };
      await this.focusChatSurface();
      return;
    }
    await this.focusChatSurface();
    if (!this.busy) this.post({ type: 'userBubble', text, attachments: [], label: null });
    await this.prompt(text, false, null, []);
  }

  // Conectar é pela interface: instalar, fazer login ou adicionar outra conta. O chat só entra se
  // o usuário pedir ajuda.
  async connectOtherAi() {
    const items = [];
    Object.values(PROVIDERS).forEach((pv) => {
      const st = (this.providers[pv.id] || {}).status || 'checking';
      if (st === 'missing') items.push({ label: `$(cloud-download) Instalar ${pv.name}`, description: pv.via, run: () => this.install(pv.id) });
      else if (st === 'disconnected') items.push({ label: `$(sign-in) Conectar ${pv.name}`, description: `abre o login do ${pv.via}`, run: () => this.login(pv.id) });
      else if (st === 'connected') {
        const extra = ACCOUNT_PROVIDERS.includes(pv.id);
        items.push({
          label: `$(check) ${pv.name}`,
          description: extra ? `conectado · conta: ${this.accountLabel(pv.id)}` : 'conectado',
          run: extra ? () => this.manageAccounts(pv.id) : null,
        });
        if (extra) items.push({ label: `$(person-add) Adicionar outra conta de ${pv.name}`, description: 'fica na fila de contas desta janela', run: () => this.addAccount(pv.id) });
      } else items.push({ label: `$(sync~spin) ${pv.name}`, description: 'verificando…', run: null });
    });
    items.push(
      { label: '', kind: vscode.QuickPickItemKind.Separator },
      { label: '$(account) Ver todas as IAs e contas', run: () => this.openOverlay('accounts') },
      { label: '$(comment-discussion) Pedir ajuda no chat', description: 'a IA explica o passo a passo', run: () => this.promptInChat('Quero conectar outra IA') }
    );
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Conectar uma IA ou adicionar outra conta' });
    if (pick && pick.run) return pick.run();
  }

  scheduleSideViews() {
    if (this.sideViews) this.sideViews.schedule();
  }

  // O registro de agentes é compartilhado entre as abas (painel lateral). Cada aba só espera,
  // encerra e mostra como seus os agentes que ela mesma iniciou.
  agentOwner() {
    if (!this._agentOwnerId) this._agentOwnerId = crypto.randomUUID();
    return this._agentOwnerId;
  }

  ownsAgent(agent) {
    return !!agent && (!agent.owner || agent.owner === this.agentOwner());
  }

  ownAgents() {
    return [...(this.agentLog || new Map()).values()].filter((a) => this.ownsAgent(a));
  }

  recordAgent(u) {
    const ri = u.rawInput || {};
    const prev = this.agentLog.get(u.toolCallId);
    const done = (u.status === 'completed' && !u.asyncAgent) || /^(failed|cancelled|stopped)$/.test(u.status || '');
    const confirmed = /^(in_progress|running)$/.test(u.status || '') || u.asyncAgent || u.background;
    const now = Date.now();
    const entry = prev || { id: u.toolCallId, startedAt: now, role: '', task: '', status: 'pending', steps: 0, activity: '', engine: '', session: (this.session && this.session.title) || '', owner: this.agentOwner() };
    if (u.nativePromptKey) entry.nativePromptKey = u.nativePromptKey;
    entry.role = ri.subagent_type || entry.role || u.kind || 'agente';
    if (this.turnRunning || this.autoTurn) this.turnAgentIds?.add(entry.id);
    entry.task = ri.description || u.title || entry.task;
    entry.engine = entry.engine || (/^(gemini|claude|gpt)$/.test(u.kind || '') ? u.kind : '');
    // modelo pedido pelo orquestrador: model (Claude, Gemini), peso do ask_gemini ou esforço do GPT
    const asked = ri.model || (ri.peso ? `peso ${ri.peso}` : '') || (ri.effort ? `esforço ${ri.effort}` : '');
    if (asked && !entry.modelSeen) entry.model = String(asked).slice(0, 40);
    // andamento que o Claude Code manda dos subagentes (inclusive os em segundo plano)
    const st = u.agentStats || {};
    if (st.model) {
      entry.model = modelLabel(st.model);
      entry.modelSeen = true;
    }
    if (st.activity) entry.activity = String(st.activity).slice(0, 160);
    if (!entry.activity && u.asyncAgent) entry.activity = 'Aguardando o resultado do agente';
    if (st.toolUses != null) entry.steps = Number(st.toolUses) || entry.steps;
    if (u.subActivity && u.subActivity.title) {
      entry.activity = String(u.subActivity.title).slice(0, 160);
      entry.steps = (entry.steps || 0) + 1;
    }
    if (u.background) entry.background = true;
    if (entry.status === 'pending' && confirmed && !done) {
      entry.status = 'running';
      entry.lastProgressAt = now;
    }
    if (u.subActivity || (st.activity && st.activity !== prev?.lastReportedActivity) || (st.toolUses != null && st.toolUses !== prev?.lastReportedSteps)) entry.lastProgressAt = now;
    if (st.activity) entry.lastReportedActivity = st.activity;
    if (st.toolUses != null) entry.lastReportedSteps = st.toolUses;
    // invoke_subagent do Gemini termina na hora ("subagente criado") e o subagente segue sozinho,
    // acompanhado pelo leitor do agy (recordSubagents). Este registro some, senão ficava "rodando"
    // para sempre ao lado do de verdade; a tarefa e o modelo pedidos passam para o subagente.
    if (u.asyncAgent && u.status === 'completed' && !u.background) {
      this.subMeta.set(entry.role, { task: entry.task, model: entry.model || '' });
      while (this.subMeta.size > 40) this.subMeta.delete(this.subMeta.keys().next().value);
      const matched = this.agySubs?.some((sub) => sub.role === entry.role && (!sub.startedAt || sub.startedAt >= entry.startedAt - 2000));
      if (matched) this.agentLog.delete(u.toolCallId);
      else {
        entry.awaitingTelemetryAt = Date.now();
        this.agentLog.set(u.toolCallId, entry);
      }
      return;
    }
    if (done) {
      entry.status = u.status === 'completed' ? 'done' : u.status === 'failed' ? 'failed' : 'stopped';
      entry.endedAt = Date.now();
    }
    this.agentLog.set(u.toolCallId, entry);
    this.trimAgentLog();
    if (done) this.checkAgentHold();
  }

  recordSubagents(list) {
    list.forEach((sub) => {
      const key = `sub:${sub.id}`;
      const prev = this.agentLog.get(key);
      const entry = prev || { id: key, startedAt: sub.startedAt || Date.now(), engine: 'gemini', session: (this.session && this.session.title) || '', owner: this.agentOwner() };
      entry.role = sub.role || sub.type || 'subagente';
      const meta = this.subMeta.get(entry.role);
      entry.task = (meta && meta.task) || (sub.type && sub.role ? sub.type : entry.task || '');
      // o modelo que de fato rodou (do transcript do agy); sem ele, o que o orquestrador pediu
      entry.model = sub.model || (meta && meta.model ? `pediu ${meta.model}` : '') || entry.model || '';
      if (sub.steps !== entry.steps || sub.activity !== entry.activity) entry.lastProgressAt = sub.lastAt || Date.now();
      entry.steps = sub.steps || 0;
      entry.activity = sub.activity || '';
      if (sub.status !== 'running' && entry.status === 'running') entry.endedAt = sub.lastAt || Date.now();
      entry.status = sub.status || 'running';
      this.agentLog.set(key, entry);
      const pending = this.ownAgents().find((agent) =>
        agent.awaitingTelemetryAt && agent.role === entry.role && (!sub.startedAt || sub.startedAt >= agent.startedAt - 2000));
      if (pending) this.agentLog.delete(pending.id);
      if (this.turnRunning && this.turnSession() && this.inflight)
        this.inflight.agent(this.turnSession().id, { id: key, role: entry.role, task: entry.task, engine: 'gemini', status: entry.status, activity: entry.activity });
    });
    this.trimAgentLog();
  }

  trimAgentLog() {
    for (const [id, agent] of this.agentLog) {
      if (this.agentLog.size <= 80) break;
      if (agent.status !== 'running' && !this.turnAgentIds?.has(id)) this.agentLog.delete(id);
    }
  }

  sideState(kind) {
    const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
    const k = this.kbConfig();
    if (kind === 'agents') {
      const all = [...this.agentLog.values()].sort((a, b) => b.startedAt - a.startedAt);
      const hubSnap = this.projectOrchestrator
        ? { enabled: this.singlePerProjectEnabled(), ...this.projectOrchestrator.snapshot() }
        : { enabled: false };
      return {
        orchestrator: this.orchestratorName(),
        orchestratorModel: this.turnModel || '',
        projectHub: hubSnap,
        active: all.filter((x) => x.status === 'running'),
        history: all.filter((x) => x.status !== 'running').slice(0, 30),
        defined: this.agents.list(kbCwd),
      };
    }
    if (kind === 'skills') {
      return {
        skills: this.skills.list(kbCwd, k.disabledSkills).map((x) => ({ name: x.name, description: x.description || '', enabled: !!x.enabled })),
        mcps: this.mcps.list(kbCwd).map((x) => ({ name: x.name, description: x.description || '', approved: !!x.approved, enabled: x.enabled !== false })),
        tools: this.tools.list(kbCwd).map((x) => ({ name: x.name, description: x.description || '', approved: !!x.approved })),
      };
    }
    return this.hubState();
  }

  async sideAction(m) {
    switch (m.type) {
      case 'openChat':
        return (this.activeDock || this).focusChatSurface();
      case 'newChatTab':
        return this.newDockTab();
      case 'focusChannel': {
        const target = [this, ...this.tabs].find((x) => x.channelId === m.id);
        if (target) return target.focusChatSurface();
        return this.focusChatSurface();
      }
      case 'connectOther':
        return this.connectOtherAi();
      case 'accounts':
        return this.openOverlay('accounts', m.tab);
      case 'refreshUsageNow':
        return this.refreshUsageNow();
      case 'manageAccounts':
        return this.manageAccounts(m.id);
      case 'reorderAccounts':
      case 'useAccount':
      case 'retryAccountUsage':
      case 'addAccount':
      case 'removeAccount':
        return this.accountAction(m);
      case 'usage':
        return this.openOverlay('usage', m.tab);
      case 'settings':
        return this.openOverlay('settings', m.tab);
      case 'rules':
        return this.openRules();
      case 'vscodeSettings':
        return vscode.commands.executeCommand('workbench.action.openSettings', '@ext:matheus-local.apotheosys');
      case 'login':
        return this.login(m.id);
      case 'toggleProvider':
        return this.setProviderEnabled(m.id, m.on === 'true');
      case 'install':
        return this.install(m.id);
      case 'skillOpen': {
        const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
        const s = this.skills.list(kbCwd).find((x) => x.name === m.name);
        if (s) await vscode.window.showTextDocument(vscode.Uri.file(s.file), { preview: true });
        return;
      }
    }
  }

  hydrateWebview(target) {
    if (!target) return;
    this._hydrateTarget = target;
    try {
      this.postActiveFile();
      this.postProviders();
      this.postSubUsage();
      this.postSettings();
      this.postToolsmith();
      this.postQueue();
      this.postContextStats();
      this.postSession();
      this.postRecent();
      this.postMentions();
      if (this.session && Array.isArray(this.session.events) && this.session.events.length) {
        target.postMessage({ type: 'replay', events: this.session.events, live: !!this.busy, liveAgents: this.liveBackgroundAgents() });
      }
      if (this.engine || (this.parent && this.singlePerProjectEnabled())) target.postMessage({ type: 'status', state: 'ready' });
      target.postMessage({ type: 'busy', busy: !!this.busy });
      if (this.agySubs.length) target.postMessage(this.subagentsMsg());
      this.permPayloads.forEach((payload) => target.postMessage(payload));
      this.remotePermPayloads.forEach((payload) => target.postMessage(payload));
    } finally {
      this._hydrateTarget = null;
    }
    this.postWorktrees().catch(() => {});
  }

  resolveWebviewView(view) {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.restoreDockState();
    if (!this.dockTabs.includes(this.activeDock)) this.activeDock = this;
    view.webview.html = this.html(view.webview, media, { isEditor: false });
    view.webview.onDidReceiveMessage((m) => {
      const t = m && typeof m.type === 'string' && /^tab/.test(m.type) ? this : this.activeDock || this;
      this.onDockMessage(m, view.webview).catch((e) => t.postError(e));
    });
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        const p = this.activeDock || this;
        p.lastSurface = 'sidebar';
        p.clearBadge();
      }
    });
    // guardado agora: depois do descarte, ler view.webview lança "Webview is disposed"
    const viewWebview = view.webview;
    view.onDidDispose(() => {
      for (const p of [this, ...this.dockTabs]) {
        p.readyWebviews.delete(viewWebview);
        p.webviewReady = p.readyWebviews.size > 0;
      }
      if (this.view === view) this.view = null;
      if (!this.editorPanel && this.dockTabs.some((p) => p.isWorking())) this.notifyKeepsRunning();
    });
  }

  async openOverlay(kind, tab) {
    if (!this.parent && this.activeDock && this.activeDock !== this) return this.activeDock.openOverlay(kind, tab);
    this.pendingUiAction = { kind, tab: tab || null };
    await this.focusChatSurface();
    if (this.chatWebviews().length && this.webviewReady && !this.starting) {
      this.drainPendingUiAction();
    }
  }

  async openSessionFromHub(id) {
    if (!this.parent && this.activeDock && this.activeDock !== this) return this.activeDock.openSessionFromHub(id);
    if (!this.webviewReady) {
      this.pendingHubAction = { kind: 'openSession', id };
      await this.focusChatSurface();
      return;
    }
    await this.focusChatSurface();
    if (this.restoreSession(id) && !this.engine && !(this.parent && this.singlePerProjectEnabled())) await this.ensureStarted(true);
  }

  async newChatFromHub() {
    if (!this.parent && this.activeDock && this.activeDock !== this) return this.activeDock.newChatFromHub();
    if (!this.webviewReady) {
      this.pendingHubAction = { kind: 'newChat' };
      await this.focusChatSurface();
      return;
    }
    await this.focusChatSurface();
    await this.newChat();
  }

  drainPendingUiAction() {
    const act = this.pendingUiAction;
    if (!act || !this.chatWebviews().length) return;
    this.pendingUiAction = null;
    if (act.kind === 'settings') {
      this.postSettings();
      this.postKb();
      this.postToolsmith();
      this.post({ type: 'showSettings', tab: act.tab || undefined });
    } else if (act.kind === 'accounts') {
      this.post({ type: 'showAccounts', tab: act.tab || undefined });
      this.refreshProviders().catch(() => {});
    } else if (act.kind === 'usage') {
      this.postSubUsage();
      this.post({ type: 'showUsage', tab: act.tab || undefined });
      this.refreshUsage();
    }
  }

  singlePerProjectEnabled() {
    return hasProjectWorkspace() && !!this.projectOrchestrator && config().get('orchestrator.singlePerProject', false) === true;
  }

  postLocal(msg) {
    if (this._hydrateTarget) {
      this._hydrateTarget.postMessage(msg);
      return;
    }
    // a conversa foi trocada no meio de um turno: o que ainda chega dele é registrado na conversa
    // que o iniciou e não aparece na que foi aberta
    const detached = this.detachedTurn && TURN_EVENTS.has(msg.type) ? this.detachedTurn : null;
    const target = detached ? detached.session : this.session;
    if (target && (msg.type === 'update' || msg.type === 'turnEnd' || msg.type === 'note')) this.store.record(target, msg);
    if (target && msg.type === 'verifyStatus' && msg.status !== 'running') this.store.record(target, { ...msg, output: String(msg.output || '').slice(-4000) });
    if (msg.type === 'turnEnd' && this.session && !detached) this.checkSpendAlert();
    if (msg.type === 'turnEnd') this.learnFromTurn(msg);
    if (!detached) this.chatWebviews().forEach((wv) => {
      try {
        Promise.resolve(wv.postMessage(msg)).catch(() => {});
      } catch {}
    });
    if (msg.type === 'busy' || msg.type === 'turnEnd' || msg.type === 'queue') this.syncWorkingGuard();
    if (this.bgHidden && msg.type === 'busy' && !msg.busy) setTimeout(() => this.dockHost().backgroundDone(this), 800);
    if (msg.type === 'turnEnd') this.scheduleIdleCompact();
    else if (msg.type === 'busy' && msg.busy) this.clearIdleCompact();
    if (DOCK_EVENTS.has(msg.type) && (this.docked || !this.parent)) {
      if (msg.type === 'turnEnd' && !this.isDockActive()) this.dockUnseen++;
      this.dockHost().scheduleTabs();
    }
    if (msg.type === 'turnEnd' || msg.type === 'reset') for (const [id, isAsync] of this.runningAgents) if (!isAsync || msg.type === 'reset') this.runningAgents.delete(id);
    if (HUB_EVENTS.has(msg.type) || (msg.type === 'update' && msg.update && /tool_call/.test(msg.update.sessionUpdate))) this.hub.schedule();
  }

  post(msg) {
    if (!this._hydrateTarget && !this._activeSink && this._bgSink && msg.type === 'update' && msg.update && msg.update.sessionUpdate === 'subagents_status') {
      this._bgSink.post(msg);
    }
    if (!this._hydrateTarget && this._activeSink && TURN_EVENTS.has(msg.type)) {
      this._activeSink.post(msg);
      if (msg.type === 'turnEnd' || msg.type === 'reset') for (const [id, isAsync] of this.runningAgents) if (!isAsync || msg.type === 'reset') this.runningAgents.delete(id);
      if (HUB_EVENTS.has(msg.type) || (msg.type === 'update' && msg.update && /tool_call/.test(msg.update.sessionUpdate))) this.hub.schedule();
      return;
    }
    this.postLocal(msg);
  }

  // conversa a que o turno em andamento pertence (a de origem, se o histórico trocou a conversa)
  turnSession() {
    return (this.detachedTurn && this.detachedTurn.session) || this.session;
  }

  newSessionRecord() {
    this.session = this.store.create({ cwd: workspaceCwd(), orchestrator: this.orchestrator, orchestratorName: this.orchestratorName() });
    this.session.contextIsolation = 1;
    this.writeLedgerPointer();
  }

  saveSession() {
    this.clearSaveTimer();
    const s = this.session;
    if (!s) return;
    s.orchestrator = this.orchestrator;
    s.orchestratorName = this.orchestratorName();
    s.transcript = this.transcript;
    if (this.engine && this.engine.sessionId) s.engines = { ...s.engines, [this.engine.kind]: this.engine.sessionId };
    try {
      this.store.save(s);
    } catch (e) {
      this.output.appendLine(`[sessões] não consegui salvar: ${e.message}`);
    }
    this.postRecent();
  }

  postRecent() {
    const cwd = normPath(workspaceCwd());
    const list = this.store
      .list()
      .filter((x) => normPath(x.cwd) === cwd && (!this.session || x.id !== this.session.id))
      .slice(0, 5)
      .map((x) => ({ ...x, when: timeAgo(x.updated) }));
    this.post({ type: 'recent', list });
  }

  restoreSession(id) {
    const s = this.store.load(id);
    if (!s) {
      vscode.window.showWarningMessage('Não encontrei essa conversa salva.');
      return false;
    }
    this.clearSaveTimer();
    if (this.busy) {
      if (this.turnRunning && !this.detachedTurn && this.session && this.session.id !== s.id) this.detachedTurn = { session: this.session, transcript: this.transcript };
      this.cancel();
    }
    this.queue = [];
    this.pendingSteer = null;
    this.pendingVerifyFix = null;
    this.verifyCycle = 0;
    this.lastResumeFrom = null;
    this.agySubs = [];
    this.subWarned.clear();
    this.pendingKills.clear();
    this.saveSession();
    this.stop();
    this.activeRequest = null;
    if (s.contextIsolation !== 1 && Array.isArray(s.events)) {
      const recovered = transcriptFromEvents(s.events);
      if (recovered.length) s.transcript = recovered;
      // Legacy native threads and ledgers may contain turns from other tabs.
      // Keep the original files; rebuild a separate ledger from visible events.
      s.engines = {};
      s.contextIsolation = 1;
      s.ledgerId = `${s.id}-isolated`;
      const led = new Ledger(this.ledgerDir(), s.ledgerId);
      if (!led.entries().length) {
        let user = '';
        for (const entry of s.transcript || []) {
          if (entry.role === 'user') {
            if (user) led.append({ user, answer: '' });
            user = entry.text;
          } else if (user) {
            led.append({ user, answer: entry.text });
            user = '';
          }
        }
        if (user) led.append({ user, answer: '' });
      }
    }
    this.session = s;
    this.writeLedgerPointer();
    this.transcript = s.transcript || [];
    this.lastUsageCtx = null;
    this.turnAudit = null;
    if (s.orchestrator && this.orchestratorChoices().some((c) => c.value === s.orchestrator)) this.orchestrator = s.orchestrator;
    this.pendingResume = { engines: s.engines || {} };
    this.handoff = null;
    this.rotatedFrom = null;
    this.post({ type: 'reset' });
    this.setTitle(s.title || '');
    if (this.parent && this.singlePerProjectEnabled()) {
      this.channelLabel = s.title ? `Chat #${this.channelNumber}: ${s.title.slice(0, 28)}` : `Chat #${this.channelNumber}`;
      this.projectOrchestrator.updateChannelLabel(this.channelId, this.channelLabel);
    }
    this.postSession();
    this.post({ type: 'replay', events: s.events || [] });
    this.postRecent();
    this.postContextStats();
    this.postWorktrees().catch(() => {});
    return true;
  }

  async startFromPending() {
    const p = this.pendingResume;
    this.pendingResume = null;
    const kind = this.orchestrator.split(':')[0];
    const sid = p.engines && p.engines[kind];
    if (sid) {
      this.silentDepth++;
      try {
        await this.start({ sessionId: sid, resumed: true }, true);
        this.resumedFrom = sid;
        return;
      } catch (e) {
        this.output.appendLine(`[sessões] não deu para retomar a sessão da IA (${e.message}); seguindo com o resumo`);
      } finally {
        this.silentDepth = Math.max(0, this.silentDepth - 1);
      }
    }
    if (this.transcript.length) this.handoff = { intro: 'esta conversa foi reaberta e você está continuando de onde ela parou' };
    await this.start(null, true);
  }

  restoreLastOnOpen() {
    if (this.parent || this.session || this.engine || this.dockTabs.length > 1 || this.activeDock !== this || config().get('sessions.restoreLast', true) === false) return;
    const cwd = normPath(workspaceCwd());
    const last = this.store.list().find((x) => normPath(x.cwd) === cwd);
    if (last) this.restoreSession(last.id);
  }

  bump() {
    if (this.hasVisibleChat()) return;
    this.unseen++;
    this.updateBadge();
  }

  clearBadge() {
    this.unseen = 0;
    this.updateBadge();
  }

  updateBadge() {
    const pend = this.permissions.size + this.remotePermPayloads.size;
    const total = pend + this.unseen;
    const parts = [];
    if (pend) parts.push(`${pend} ${pend === 1 ? 'permissão esperando você' : 'permissões esperando você'}`);
    if (this.unseen) parts.push(`${this.unseen} ${this.unseen === 1 ? 'resposta nova' : 'respostas novas'}`);
    const badge = total ? { value: total, tooltip: `Apotheosys: ${parts.join(' · ')}` } : undefined;
    const host = this.dockHost();
    if (host.view && host.activeDock === this) host.view.badge = badge;
    if (!this.parent && this.hub.view) this.hub.view.badge = badge;
    this.hub.schedule();
    this.syncWorkingGuard();
  }

  hubState({ cachedOverview = false } = {}) {
    const cwd = normPath(workspaceCwd());
    const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
    const k = this.kbConfig();
    const a = this.access();
    const aut = AUTONOMY.find((x) => x.value === this.autonomy);
    const providerLimits = (id) => {
      const keys = id === 'claude' ? ['claude'] : id === 'gemini' ? ['gemini', 'agy3p'] : ['gpt'];
      const out = [];
      keys.forEach((key) => {
        const st = this.quota(key);
        const wins = windowsFor(key, this.subUsage, this.liveLimits);
        const five = wins.find((w) => w.key === 'five_hour');
        const week = wins.find((w) => w.key === 'seven_day');
        const label = key === 'agy3p' ? 'Claude/GPT via agy' : null;
        // previsão pelo ritmo da última hora (amostras guardadas a cada leitura da Central)
        const fc = (w) => {
          if (!this.quotaForecast) return '';
          const k = `${key}:${w.key}`;
          this.quotaForecast.sample(k, w.utilization, w.resetsAt);
          this.saveForecastSoon();
          return forecastText(this.quotaForecast.forecast(k));
        };
        // Cada linha mostra o estado DELA: a semana cheia não aparece como "5h sem cota". A cota do
        // Claude via Antigravity (agy3p) é outra cota: não marca a linha do Gemini como sem cota.
        const threshold = this.limitsConfig().threshold;
        const nowS = Date.now() / 1000;
        const full = (w) => !!w && w.utilization >= threshold && (!w.resetsAt || w.resetsAt > nowS);
        const anyFull = full(five) || full(week);
        const primary = key !== 'agy3p';
        if (five) {
          // trava sem janela cheia (a IA recusou por limite): aparece na linha de 5h
          const ex = full(five) || (st.exhausted && !anyFull);
          out.push({ label: label ? `${label} · 5h` : 'Janela de 5h', utilization: five.utilization, exhausted: ex, until: ex ? untilText(full(five) ? five.resetsAt : st.until) : '', forecast: ex ? '' : fc(five), primary });
        }
        if (week) out.push({ label: label ? `${label} · semana` : 'Semana', utilization: week.utilization, exhausted: full(week), until: full(week) ? untilText(week.resetsAt) : '', forecast: full(week) ? '' : fc(week), primary });
        if (!five && !week && st.exhausted) out.push({ label: label || 'Limite', utilization: 1, exhausted: true, until: untilText(st.until), primary });
      });
      return out;
    };
    const sameWorkspace = this.hubOverview?.cwd === cwd && this.hubOverview?.project === kbCwd;
    let overview = sameWorkspace ? this.hubOverview.data : null;
    if (!cachedOverview) {
      overview = {
        rulesActive: k.rulesOn ? this.rules.active(kbCwd).length : 0,
        memories: this.memory.all(kbCwd).length,
        skills: this.skills.list(kbCwd, k.disabledSkills).filter((x) => x.enabled).length,
        recent: this.store
          .list()
          .filter((x) => normPath(x.cwd) === cwd)
          .slice(0, 6)
          .map((x) => ({ id: x.id, title: x.title, turns: x.turns, when: timeAgo(x.updated), current: !!(this.session && x.id === this.session.id) })),
      };
      this.hubOverview = { cwd, project: kbCwd, data: overview };
    }
    return {
      orchestrator: this.orchestratorName(),
      effort: this.currentEffort(),
      autonomy: aut ? aut.name : this.autonomy,
      accessLevel: a.level,
      accessLabel: { ask: 'Pedir tudo', edits: 'Edita sem pedir', auto: 'Quase tudo', full: 'Acesso total' }[a.level],
      fallback: this.fallback && this.orchestrator !== this.preferred ? `${this.fallback.from} volta ${untilText(this.fallback.until) || 'depois'}` : '',
      busy: this.busy,
      runningAgents: this.agentsRunning(),
      pendingPermissions: this.permissions.size,
      unseen: this.unseen,
      title: this.session && this.session.title,
      providers: Object.values(PROVIDERS).map((pv) => ({
        id: pv.id,
        name: pv.name,
        status: (this.providers[pv.id] || {}).status || 'checking',
        enabled: !this.disabledProviders().has(pv.id),
        limits: (this.providers[pv.id] || {}).status === 'connected' ? providerLimits(pv.id) : [],
        // conta em uso nesta janela e a posição dela na fila (só Claude e GPT têm várias contas)
        account: ACCOUNT_PROVIDERS.includes(pv.id)
          ? (() => {
              const q = this.accountQueue(pv.id);
              const id = this.usageAccountId(pv.id);
              return { label: this.accountLabel(pv.id, id), pos: q.indexOf(id) + 1, total: q.length };
            })()
          : null,
        // todas as contas da fila, com a % de uso de cada uma
        accounts: this.accountsSummary(pv.id),
      })),
      ...(overview || { overviewPending: true }),
    };
  }

  setTitle(title) {
    const host = this.dockHost();
    if (host.view && host.activeDock === this) host.view.description = title || '';
    if (this.editorPanel) this.editorPanel.title = this.editorTitle(title);
    if (this.docked || !this.parent) this.postTabs();
  }

  postError(e) {
    const message = String((e && e.message) || e);
    this.output.appendLine('[erro] ' + message);
    this.post({ type: 'error', message, login: LOGIN_RE.test(message), running: !!this.engine });
  }

  loggedIn(id) {
    return !!(this.providers[id] && this.providers[id].status === 'connected');
  }

  disabledProviders() {
    return new Set(config().get('disabledProviders', []) || []);
  }

  connected(id) {
    return this.loggedIn(id) && !this.disabledProviders().has(id);
  }

  async setProviderEnabled(id, on) {
    const c = config();
    this.prevOrchestratorName = this.orchestratorName();
    const dis = this.disabledProviders();
    if (on) dis.delete(id);
    else dis.add(id);
    await c.update('disabledProviders', [...dis], vscode.ConfigurationTarget.Global);
    const name = PROVIDERS[id] ? PROVIDERS[id].name : id;
    this.postProviders();
    this.postMentions();
    this.postSession();
    this.hub.schedule();
    this.post({ type: 'note', text: on ? `${name} ligado de novo.` : `${name} desligado: não orquestra, não vira agente e não entra na reserva até você ligar de novo.` });
    if (this.engineBusy()) {
      this.pendingProviderChanges ||= new Map();
      this.pendingProviderChanges.set(id, { id, on });
      return;
    }
    await this.applyProviderChange(id, on);
  }

  async applyProviderChange(id, on) {
    const kind = this.orchestrator.split(':')[0];
    if (!on && kind === id) {
      const prevName = this.prevOrchestratorName || this.orchestratorName();
      if (!this.resolveOrchestrator()) {
        this.stop();
        this.postSession();
        this.post({ type: 'status', state: 'noProviders' });
        return;
      }
      if (!this.engine) return this.postSession();
      if (this.transcript.length) this.handoff = { intro: `você está assumindo esta conversa porque o usuário desligou ${prevName}` };
      await this.start(null, true);
      this.post({ type: 'note', text: `Segui com ${this.orchestratorName()} no lugar de ${prevName}, com o resumo da conversa.` });
      this.postSession();
      return;
    }
    if (!this.engine && on && !this.resolveOrchestrator()) return;
    if (!this.engine) return this.ensureStarted(true);
    await this.restartKeepingChat();
  }

  // Claude pelo Antigravity como mais uma IA do modo unificado: o agy conectado, oferecendo modelos
  // Claude, e o usuário não desligou (cota própria, separada da do Gemini e da assinatura do Claude)
  claudeViaAgyAvailable() {
    if (config().get('unified.claudeViaAntigravity', true) === false) return false;
    if (this.disabledProviders().has('gemini')) return false;
    const g = this.providers.gemini;
    return !!(g && g.status === 'connected' && this.allowedModels('gemini').some((m) => /^gemini:claude/i.test(m.value)));
  }

  unifiedMembers() {
    const dis = this.disabledProviders();
    return ['claude', 'gpt', 'gemini'].filter((id) => !dis.has(id) && this.allowedModels(id).length && this.providers[id] && (this.providers[id].status === 'connected' || this.providers[id].loggedIn));
  }

  modelPolicy() {
    const root = this.parent || this;
    const legacy = config().get('models.policy', {}) || {};
    return root.modelPolicyStore ? root.modelPolicyStore.policy(root.modelPolicySource, legacy) : legacy;
  }

  watchModelPolicy() {
    const changed = () => {
      const revision = JSON.stringify(this.modelPolicy());
      if (revision === this.lastModelPolicy) return;
      this.lastModelPolicy = revision;
      for (const chat of [this, ...this.tabs]) chat.onModelPolicyChanged().catch(error => chat.postError(error));
    };
    this.notifyModelPolicyChanged = () => {
      try { changed(); } catch (error) { this.postError(error); }
    };
    const file = this.modelPolicyStore.file;
    fs.watchFile(file, { persistent: false, interval: 500 }, this.notifyModelPolicyChanged);
    this.disposables.push({ dispose: () => fs.unwatchFile(file, this.notifyModelPolicyChanged) });
    this.syncLegacyModelPolicy();
  }

  syncLegacyModelPolicy() {
    const previous = this.legacyModelPolicy;
    const legacy = config().get('models.policy', {}) || {};
    this.legacyModelPolicy = legacy;
    const save = () => this.modelPolicyStore.update(this.modelPolicySource, legacy, policy => {
      if (!previous) return policy;
      const next = { ...policy };
      for (const id of modelPolicy.PROVIDERS) {
        if (JSON.stringify(previous[id]) === JSON.stringify(legacy[id])) continue;
        if (legacy[id]) next[id] = legacyRules(legacy[id]);
        else delete next[id];
      }
      return next;
    });
    this._modelPolicyUpdate = (this._modelPolicyUpdate || Promise.resolve()).catch(() => {}).then(save);
    this._modelPolicyUpdate.then(this.notifyModelPolicyChanged).catch(error => this.postError(error));
  }

  modelCatalog() { return Object.values(this.providers || {}).flatMap(p => p.models || []); }

  modelPolicyEnv() { return { APO_MODEL_POLICY: JSON.stringify(this.modelPolicy()), APO_MODEL_CATALOG: JSON.stringify(this.modelCatalog()) }; }

  allowedModels(id) { return modelPolicy.filterChoices((this.providers[id] && this.providers[id].models) || [], this.modelPolicy(), id); }

  async setModelPolicy(action) {
    const root = this.parent || this;
    const save = async () => {
      const actions = Array.isArray(action) ? action : [action];
      if (!actions.length || actions.length > 1000) throw new Error('Quantidade inválida de alterações de modelos.');
      const catalog = this.modelCatalog();
      const legacy = config().get('models.policy', {}) || {};
      const next = await root.modelPolicyStore.update(root.modelPolicySource, legacy, policy =>
        actions.reduce((current, item) => modelPolicy.patch(current, catalog, item), policy));
      this.post({ type: 'modelPolicySaved', policy: next });
      root.notifyModelPolicyChanged();
    };
    root._modelPolicyUpdate = (root._modelPolicyUpdate || Promise.resolve()).catch(() => {}).then(save);
    try { await root._modelPolicyUpdate; }
    catch (e) { this.post({ type: 'modelPolicySaveError' }); throw e; }
  }

  async onModelPolicyChanged() {
    this.postSession();
    this.postMentions();
    if (!this.engine || this.engineUsesModelPolicy(this.engine)) return;
    if (this.engineBusy()) {
      this.pendingAccessRestart = true;
      this.post({ type: 'note', text: 'Limites de modelos salvos. Serão aplicados após o turno ativo, sem interromper o trabalho.' });
      return;
    }
    await this.restartKeepingChat();
  }

  engineUsesModelPolicy(engine) {
    return JSON.stringify(engine.opts?.modelPolicy || {}) === JSON.stringify(this.modelPolicy());
  }

  async ensureEngineModelPolicy() {
    const engine = this.engine;
    if (!engine || (this.engineUsesModelPolicy(engine) && this.engineUsesCurrentHelpers(engine))) return this.ensureStarted(true);
    const resume = engine.sessionId ? { sessionId: engine.sessionId, totals: engine.totals } : this.lastResumeFrom;
    return this.start(resume, true);
  }

  orchestratorChoices() {
    const list = [];
    const u = unifiedChoice(this.unifiedMembers());
    if (u) list.push(u);
    Object.keys(PROVIDERS).forEach((id) => {
      if (this.connected(id)) list.push(...this.allowedModels(id));
    });
    return list;
  }

  currentChoice() {
    return this.orchestratorChoices().find((x) => x.value === this.orchestrator) || null;
  }

  orchestratorName() {
    const o = this.currentChoice();
    return o ? o.name : this.orchestrator.split(':').slice(1).join(':');
  }

  currentEffort() {
    const o = this.currentChoice();
    if (!o || !o.efforts || !o.efforts.length) return null;
    const saved = this.efforts[this.orchestrator];
    if (o.efforts.includes(saved)) return saved;
    const auto = this.effortAuto() && this.autoLevel ? modelPolicy.effortFor(o, this.autoLevel) : null;
    return auto || o.defaultEffort || o.efforts[0];
  }

  // Sem escolha do usuário, o esforço é automático: muda conforme o pedido.
  effortAuto() {
    const saved = this.efforts && this.efforts[this.orchestrator];
    return !saved || saved === 'auto';
  }

  pickAutoEffort(text) {
    if (!this.effortAuto()) return;
    const { tier } = classify(text, this.effortTier);
    this.effortTier = tier;
    this.autoLevel = AUTO_EFFORT[tier];
  }

  // Aplica o esforço escolhido na IA já aberta. No Claude ele só entra ao abrir o processo:
  // reabre (retomando a sessão) quando precisa subir; para descer no meio da conversa não vale
  // perder o cache.
  async syncAutoEffort() {
    const engine = this.engine;
    const kind = this.orchestrator.split(':')[0];
    const want = this.currentEffort();
    if (!this.effortAuto() || !engine || engine.kind !== kind || !want) return;
    try {
      if (kind === 'gemini') await engine.setModel(this.engineModelId());
      else if (kind === 'gpt') {
        await engine.setModel(this.engineModelId());
        await engine.setConfig('effort', want);
      } else if (kind === 'claude') {
        const have = engine.opts && engine.opts.effort;
        if (!have || have === want || (this.transcript.length && modelPolicy.LEVELS.indexOf(want) < modelPolicy.LEVELS.indexOf(have))) return;
        const resumeFrom = this.transcript.length && engine.sessionId ? { sessionId: engine.sessionId, totals: engine.totals } : null;
        this.silentDepth++;
        try {
          await this.swapEngine(() => this.start(resumeFrom, true));
        } finally {
          this.silentDepth = Math.max(0, this.silentDepth - 1);
        }
      }
      this.postSession();
    } catch (e) {
      this.output.appendLine(`[esforço] não consegui aplicar ${want}: ${e.message}`);
    }
  }

  engineModelId() {
    const [kind, ...rest] = this.orchestrator.split(':');
    const base = rest.join(':');
    const effort = this.currentEffort();
    if (kind === 'gpt') {
      const c = this.currentChoice();
      return (c && c.ids && (c.ids[effort] || c.ids.default)) || base;
    }
    return kind === 'gemini' && effort ? `${base}-${effort}` : base;
  }

  resolveOrchestrator() {
    const choices = this.orchestratorChoices();
    if (choices.some((c) => c.value === this.orchestrator)) return true;
    const previousProvider = this.orchestrator.split(':')[0];
    const fallback = choices.find(c => c.value.startsWith(previousProvider + ':')) || choices.find((c) => c.value === DEFAULT_ORCHESTRATOR) || choices[0];
    if (!fallback) return false;
    this.orchestrator = fallback.value;
    return true;
  }

  postProviders() {
    this.post({
      type: 'providers',
      list: Object.values(PROVIDERS).map((p) => ({
        id: p.id,
        name: p.name,
        via: p.via,
        canLogout: !!p.logoutArgs,
        ...(this.providers[p.id] || { status: 'checking', detail: 'Verificando…' }),
        enabled: !this.disabledProviders().has(p.id),
        models: undefined,
        loggingIn: !!this.loginPolls[p.id],
        installing: !!this.installing[p.id],
        // conta em uso nesta janela (Claude e GPT podem ter várias)
        account: ACCOUNT_PROVIDERS.includes(p.id)
          ? (() => {
              const q = this.accountQueue(p.id);
              const id = this.usageAccountId(p.id);
              return { label: this.accountLabel(p.id, id), pos: q.indexOf(id) + 1, total: q.length };
            })()
          : null,
        accounts: this.accountsSummary(p.id),
      })),
    });
  }

  // fresh: depois de instalar, a leitura em andamento pode ser de antes da instalação; espera e lê de novo
  async refreshProviders(fresh) {
    if (this.detecting && fresh) await this.detecting.catch(() => {});
    if (this.detecting) return this.detecting;
    this.detecting = (async () => {
      this.postProviders();
      await Promise.all(
        Object.values(PROVIDERS).map(async (p) => {
          let result;
          try {
            result = await p.detect(p.exe(config()), this.detectCtx(p));
          } catch (e) {
            result = { status: 'disconnected', detail: e.message };
          }
          this.providers[p.id] = result;
          this.output.appendLine(`[contas] ${p.name}: ${result.status} ${result.detail || ''}`);
          this.postProviders();
        })
      );
    })().finally(() => (this.detecting = null));
    return this.detecting;
  }

  detectCtx(p) {
    return {
      native: p.id === 'gpt',
      acpExe: p.acpExe ? p.acpExe(config()) : null,
      cachedModels: p.id === 'gpt' ? this.context.globalState.get('gptModels', []) : null,
      // a conta da vez nesta janela (conta extra de Claude ou GPT)
      env: ACCOUNT_PROVIDERS.includes(p.id) ? this.accountEnv(p.id) : undefined,
    };
  }

  onGptModels(list) {
    const models = groupGptModels(list);
    if (!models.length) return;
    this.context.globalState.update('gptModels', models);
    if (this.providers.gpt) this.providers.gpt.models = models;
    if (this.orchestrator === 'gpt:default') this.output.appendLine(`[gpt] ${models.length} modelos disponíveis no Codex`);
    this.postSession();
  }

  // Conectar sem terminal: o login OAuth do próprio CLI abre no navegador e a IDE acompanha.
  login(id) {
    const p = PROVIDERS[id];
    if (!p) return;
    this.uiLogin(id, ACCOUNT_PROVIDERS.includes(id) ? this.accountEnv(id) : undefined, null).then(
      (r) => {
        if (!r) return;
        this.providers[id] = r;
        this.postProviders();
        this.onProvidersChanged();
      },
      (e) => this.output.appendLine(`[login] ${p.name}: ${e.message}`)
    );
  }

  // Login pela interface, sem terminal:
  // - Claude e GPT: roda o "auth login"/"login" do CLI escondido; ele abre o navegador (OAuth). Se a
  //   página mostrar um código para colar, a IDE pergunta numa caixa e entrega ao CLI.
  // - Gemini: pede o login "Log in with Google" pelo protocolo ACP do agy (método oauth-personal).
  // Devolve o resultado do detect quando conectar, ou null se cancelar ou passar de 5 min.
  async uiLogin(provider, env, label) {
    const p = PROVIDERS[provider];
    const exe = p.exe(config());
    const name = label ? `${p.name} (${label})` : p.name;
    const key = `${provider}:${label || ''}`;
    this.uiLogins = this.uiLogins || {};
    if (this.uiLogins[key]) {
      vscode.window.showInformationMessage(`O login de ${name} já está aberto no navegador.`);
      return null;
    }
    this.uiLogins[key] = true;
    this.loginPolls[provider] = this.loginPolls[provider] || true;
    this.postProviders();
    let child = null;
    let conn = null;
    let url = null;
    let out = '';
    let exited = false;
    let done = false;
    const stop = () => {
      try {
        if (child) proc.killTree(child);
      } catch {}
      try {
        if (conn) conn.dispose();
      } catch {}
    };
    if (provider === 'gemini') {
      const { AcpConnection } = require('./engines/acp');
      conn = new AcpConnection({
        command: exe,
        args: ['acp'],
        cwd: workspaceCwd(),
        env,
        label: 'agy-login',
        log: (s) => this.output.append(String(s)),
        onNotification() {},
        onRequest: async () => ({}),
        onExit: () => (exited = true),
      });
      (async () => {
        const init = await conn.request('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'apotheosys', version: '1' } }, 30000);
        const methods = (init && init.authMethods) || [];
        const m = methods.find((x) => x.id === 'oauth-personal') || methods.find((x) => /google|oauth/i.test(`${x.id} ${x.name}`)) || methods[0];
        if (!m) throw new Error('o agy não ofereceu login pelo Google');
        await conn.request('authenticate', { methodId: m.id }, 5 * 60 * 1000);
      })().catch((e) => {
        if (!done) this.output.appendLine(`[login] Gemini: ${e.message}`);
      });
    } else {
      child = proc.guardStreams(proc.spawnSafe(exe, p.loginArgs, { cwd: workspaceCwd(), env, group: true }));
      const onData = (d) => {
        out += String(d);
        if (!url) {
          const m = out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').match(/https:\/\/[^\s"'<>]+/);
          if (m) url = m[0];
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('exit', () => (exited = true));
      child.on('error', () => (exited = true));
    }
    const offer = async () => {
      if (done) return;
      const acts = child ? ['Abrir a página de login', 'Colar código'] : [];
      const msg = child
        ? `Entre na sua conta de ${name} na página que abriu no navegador. Se ela mostrar um código, clique em "Colar código".`
        : `Entre na sua conta Google na página que abriu no navegador.`;
      const pick = await vscode.window.showInformationMessage(msg, ...acts);
      if (done || !pick) return;
      if (pick === 'Abrir a página de login' && url) vscode.env.openExternal(vscode.Uri.parse(url));
      if (pick === 'Colar código') {
        const code = await vscode.window.showInputBox({ prompt: `Cole o código que a página de login do ${p.name} mostrou`, ignoreFocusOut: true });
        if (code && code.trim() && child && child.stdin && child.stdin.writable) child.stdin.write(code.trim() + '\n');
      }
      offer();
    };
    try {
      return await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Conectando ${name}`, cancellable: true },
        async (progress, token) => {
          progress.report({ message: 'termine o login no navegador…' });
          setTimeout(offer, 1200);
          const started = Date.now();
          let afterExit = 0;
          while (!token.isCancellationRequested && Date.now() - started < 5 * 60 * 1000) {
            await new Promise((ok) => setTimeout(ok, 3000));
            const r = await p.detect(exe, { ...this.detectCtx(p), env }).catch(() => null);
            if (r && r.status === 'connected') {
              vscode.window.showInformationMessage(`${name} conectado${r.email ? ` (${r.email})` : ''}.`);
              return r;
            }
            // o CLI saiu sem conectar: confere mais duas vezes e desiste
            if (exited && ++afterExit > 2) {
              vscode.window.showWarningMessage(`O login de ${name} não terminou. Tente de novo.`);
              return null;
            }
          }
          return null;
        }
      );
    } finally {
      done = true;
      stop();
      delete this.uiLogins[key];
      if (this.loginPolls[provider] === true) delete this.loginPolls[provider];
      this.postProviders();
    }
  }

  pollLogin(id) {
    clearInterval(this.loginPolls[id]);
    const p = PROVIDERS[id];
    const started = Date.now();
    let inFlight = false;
    const check = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const r = await p.detect(p.exe(config()), this.detectCtx(p));
        if (r.status === 'connected' || Date.now() - started > 5 * 60 * 1000) {
          clearInterval(this.loginPolls[id]);
          delete this.loginPolls[id];
          this.providers[id] = r;
          this.postProviders();
          if (r.status === 'connected') this.onProvidersChanged();
        }
      } catch {
      } finally {
        inFlight = false;
      }
    };
    this.loginPolls[id] = setInterval(check, id === 'gemini' ? 6000 : 3000);
    this.postProviders();
  }

  async logout(id) {
    const p = PROVIDERS[id];
    if (!p || !p.logoutArgs) return;
    const ok = await vscode.window.showWarningMessage(`Desconectar ${p.name} do Apotheosys? Isso faz logout da CLI (${p.via}) neste computador.`, { modal: true }, 'Desconectar');
    if (ok !== 'Desconectar') return;
    // sai da conta em uso nesta janela (uma conta extra sai só dela; a da máquina, só se for a da vez)
    await run(p.exe(config()), p.logoutArgs, 20000, undefined, ACCOUNT_PROVIDERS.includes(id) ? this.accountEnv(id) : undefined);
    await this.refreshProviders();
    this.onProvidersChanged();
  }

  // instala em segundo plano, com progresso na interface (sem terminal); depois oferece conectar
  async install(id) {
    const p = PROVIDERS[id];
    if (!p || this.installing[id]) return;
    this.installing[id] = true;
    this.postProviders();
    try {
      await this.runInstall(id, p);
    } finally {
      delete this.installing[id];
      this.postProviders();
    }
  }

  async runInstall(id, p) {
    const steps = installSteps(id, process.platform, os.homedir());
    if (!steps.length) {
      // sem instalador automático conhecido (Gemini/Antigravity): abre a página e vigia o programa aparecer,
      // para o cartão virar "Conectar" sozinho assim que a instalação terminar
      vscode.env.openExternal(vscode.Uri.parse(p.installUrl));
      return this.watchForInstall(id, p);
    }
    let r = null;
    let step = null;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Instalando ${p.name}`, cancellable: false }, async (progress) => {
      progress.report({ message: 'pode levar alguns minutos…' });
      for (const s of steps) {
        step = s;
        r = await run(s.cmd, s.args, 10 * 60 * 1000, undefined, s.env);
        this.output.appendLine(`[instalar] ${s.manual}\n${(r.out || '').slice(-2000)}\n${(r.err || '').slice(-2000)}`);
        if (r.code === 0 && !r.missing) break;
      }
    });
    if (!r || r.code !== 0 || r.missing) {
      const noPerm = r && NO_PERMISSION.test(`${r.err}\n${r.out}`);
      const why = r && r.missing ? ` (não achei "${step.cmd}"${step.cmd === 'npm' ? ': instale o Node.js primeiro' : ''})` : noPerm ? ' (sem permissão: seu usuário não é administrador)' : '';
      const pick = await vscode.window.showErrorMessage(
        `Não consegui instalar ${p.name}${why}. Rode no terminal: ${steps[steps.length - 1].manual}`,
        'Copiar o comando',
        'Ver o log',
        'Abrir a página de instalação'
      );
      if (pick === 'Copiar o comando') await vscode.env.clipboard.writeText(steps[steps.length - 1].manual.replace(/\s+\(no PowerShell\)$/, ''));
      if (pick === 'Ver o log') this.output.show(true);
      if (pick === 'Abrir a página de instalação') vscode.env.openExternal(vscode.Uri.parse(p.installUrl));
      return;
    }
    await this.afterInstall(id, p);
  }

  // Instalou: o cartão vira "Conectar" e o login já abre (era preciso clicar de novo e ainda dizer "sim").
  async afterInstall(id, p) {
    await this.refreshProviders(true);
    this.onProvidersChanged();
    const st = (this.providers[id] || {}).status;
    if (st === 'disconnected') {
      this.output.appendLine(`[instalar] ${p.name} instalado; abrindo o login`);
      vscode.window.showInformationMessage(`${p.name} instalado. Entre na sua conta no navegador para conectar.`);
      this.login(id);
    } else if (st === 'missing') {
      this.output.appendLine(`[instalar] ${p.name}: o instalador terminou, mas o programa ainda não foi achado`);
      vscode.window.showWarningMessage(`${p.name}: a instalação terminou, mas não achei o programa. Feche e abra a IDE ou use "Procurar de novo".`);
    } else vscode.window.showInformationMessage(`${p.name} instalado.`);
  }

  // Vigia (a cada 5 s, até 15 min) o programa aparecer no disco e então segue como uma instalação concluída.
  watchForInstall(id, p) {
    return new Promise((resolve) => {
      const started = Date.now();
      const timer = setInterval(async () => {
        const exe = p.exe(config());
        const found = path.isAbsolute(exe) ? require('fs').existsSync(exe) : false;
        if (found) {
          clearInterval(timer);
          await this.afterInstall(id, p);
          resolve();
        } else if (Date.now() - started > 15 * 60 * 1000) {
          clearInterval(timer);
          resolve();
        }
      }, 5000);
      (this.installWatch = this.installWatch || []).push(timer);
    });
  }

  postSubUsage() {
    this.post({ type: 'subUsage', usage: this.subUsage, loading: Object.keys(this.usageFetch), spend: this.spendSummary() });
  }

  // conversas que mais gastaram nos últimos 7 dias (para achar a que está comendo a cota)
  spendSummary() {
    try {
      const since = Date.now() - 7 * 24 * 3600 * 1000;
      const cur = this.session && this.session.id;
      this.store.backfillSpend(since);
      return this.store
        .list()
        .filter((x) => x.updated >= since && x.spend && x.spend.tokens > 0)
        .sort((a, b) => b.spend.tokens - a.spend.tokens)
        .slice(0, 8)
        .map((x) => ({ id: x.id, title: x.title, when: timeAgo(x.updated), tokens: x.spend.tokens, cacheRead: x.spend.cacheRead || 0, turns: x.spend.turns, byEngine: x.spend.byEngine || {}, current: x.id === cur }));
    } catch {
      return [];
    }
  }

  // force (pós-turno): lê o /usage no máximo a cada 5 min por provedor; sem force (abrir a aba), a cada 60s.
  // (cada leitura é um spawn frio do CLI; o roteador e o failover só precisam de um saldo recente).
  // maxAgeMs: idade máxima da leitura guardada (o ritmo da leitura decide; 0 = ler agora)
  providerUsageRequest(id, acct) {
    const root = this.parent || this;
    const pending = root.sharedUsageRequests ||= new Map();
    const failures = root.usageProbeFailures ||= new Map();
    const key = JSON.stringify([id, acct || null]);
    if (!pending.has(key)) {
      const promise = Promise.resolve().then(() => USAGE_FETCHERS[id](PROVIDERS[id].exe(config()), {
        ...(acct ? this.acctStore().env(id, acct) : {}), ...this.modelPolicyEnv(),
      })).catch((e) => ({ ok: false, error: e?.message })).then((u) => {
        if (u?.ok) {
          failures.delete(key);
          return u;
        }
        const attempts = Math.min(4, (failures.get(key)?.attempts || 0) + 1);
        const why = typeof u?.error === 'string' && u.error.trim() ? u.error.trim().slice(0, 500) : 'CLI sem resposta válida de uso';
        failures.set(key, { attempts, retryAt: Date.now() + Math.min(300000, 60000 * 2 ** (attempts - 1)) });
        return { ...u, ok: false, error: why };
      }).finally(() => pending.delete(key));
      pending.set(key, promise);
    }
    return pending.get(key);
  }

  usageProbeCoolingDown(id, acct, maxAge) {
    if (maxAge === 0) return false;
    const root = this.parent || this;
    const fail = root.usageProbeFailures?.get(JSON.stringify([id, acct || null]));
    return !!fail && Date.now() < fail.retryAt;
  }

  refreshUsage(force, maxAgeMs) {
    this.usageInitialized = true;
    this.refreshOtherAccountsUsage(force, maxAgeMs).catch((e) => this.output.appendLine(`[uso] contas: ${e.message}`));
    Object.keys(USAGE_FETCHERS).forEach((id) => {
      if (!this.connected(id) || this.usageFetch[id]) return;
      // o uso guardado é de uma conta: se esta janela está em outra, lê de novo. No Gemini vale a
      // conta cujo login está de fato no agy agora.
      const acct = ACCOUNT_PROVIDERS.includes(id) ? this.usageAccountId(id) : null;
      let last = this.subUsage[id];
      if (last && acct && (last.account || MACHINE_ACCOUNT) !== acct) {
        this.subUsage = { ...this.subUsage, [id]: undefined };
        last = null;
      }
      const maxAge = Number.isFinite(maxAgeMs) ? maxAgeMs : force ? 5 * 60000 : 60000;
      if (last && Date.now() - last.at < maxAge) return;
      if (this.usageProbeCoolingDown(id, acct, maxAge)) return;
      this.usageFetch[id] = this.providerUsageRequest(id, acct)
        .then((u) => {
          if (u.ok) {
            if (acct) {
              this.rememberAccountUsage(id, acct, u);
              this.setAccountUsageError(id, acct, '');
              if (this.usageAccountId(id) !== acct) return;
            }
            this.subUsage = { ...this.subUsage, [id]: acct ? { ...u, account: acct } : u };
            this.context.globalState.update('subUsage', this.subUsage);
          } else {
            if (acct) this.setAccountUsageError(id, acct, u.error || 'CLI sem resposta válida de uso');
            this.output.appendLine(`[uso] não consegui ler o /usage do ${PROVIDERS[id].name}: ${u.error || 'CLI sem resposta válida de uso'}`);
          }
        })
        .catch((e) => {
          if (acct) this.setAccountUsageError(id, acct, e.message || 'falha ao ler');
          this.output.appendLine(`[uso] ${PROVIDERS[id].name}: ${e.message}`);
        })
        .finally(() => {
          delete this.usageFetch[id];
          this.postSubUsage();
          this.postSession();
          // a Central e a seção IAs mostram a % de cada conta: redesenha com a leitura nova
          this.scheduleSideViews();
          if (this.hub && this.hub.schedule) this.hub.schedule();
        });
    });
    this.postSubUsage();
  }

  // ---------- ritmo da leitura de uso: acelera com o uso, desacelera até parar ----------
  // IA trabalhando sem parar: no ritmo mais rápido (apotheosys.usage.fastestSeconds, padrão 10 s).
  // Trabalhando: o dobro disso. Parado há pouco: 1 min, depois 5, depois 15. Parado há mais de
  // 30 min: não lê. Qualquer atividade acelera de novo na hora.
  // botão "atualizar uso": lê agora todas as contas (útil depois de renovar a cota na mão); se a
  // leitura mostrar cota sobrando, travas e contas "sem cota" caem sozinhas (quota/rememberAccountUsage)
  refreshUsageNow() {
    const root = this.parent || this;
    root.refreshUsage(true, 0);
    root.post({ type: 'note', text: 'Lendo o uso de todas as contas agora. Se a cota foi renovada, o "sem cota" some assim que a leitura chegar.' });
  }

  usagePace() {
    const root = this.parent || this;
    const now = Date.now();
    const recent = (root._usageActs || []).filter((t) => now - t < 10 * 60000);
    const busy = [root, ...(root.tabs || [])].some((p) => p && p.engineBusy && p.engineBusy());
    const busySince = root._usageBusySince || now;
    const fastest = Math.max(5, Math.min(120, Number(config().get('usage.fastestSeconds', 10)) || 10)) * 1000;
    if (busy && (now - busySince > 2 * 60000 || recent.length >= 4)) return fastest;
    if (busy) return fastest * 2;
    const idle = now - (root._usageLastAct || 0);
    if (idle < 5 * 60000) return 60000;
    if (idle < 15 * 60000) return 5 * 60000;
    if (idle < 30 * 60000) return 15 * 60000;
    return null;
  }

  noteUsageActivity() {
    const root = this.parent || this;
    const now = Date.now();
    // no máximo um registro a cada 5 s (o onUpdate dispara muito durante a resposta)
    if (root._usageLastAct && now - root._usageLastAct < 5000) return;
    root._usageLastAct = now;
    root._usageActs = [...(root._usageActs || []).filter((t) => now - t < 10 * 60000), now];
    const busy = [root, ...(root.tabs || [])].some((p) => p && p.engineBusy && p.engineBusy());
    if (busy && !root._usageBusySince) root._usageBusySince = now;
    if (!busy) root._usageBusySince = 0;
    const pace = root.usagePace();
    // acelera na hora se o ritmo novo é mais rápido que o agendado
    if (pace && (!root._usageTimer || root._usageDue - now > pace)) root.scheduleUsagePoll();
  }

  scheduleUsagePoll() {
    const root = this.parent || this;
    clearTimeout(root._usageTimer);
    root._usageTimer = null;
    const pace = root.usagePace();
    if (!pace) return;
    root._usageDue = Date.now() + pace;
    root._usageTimer = setTimeout(() => {
      root._usageTimer = null;
      root.refreshUsage(true, Math.max(4000, pace - 2000));
      root.scheduleUsagePoll();
    }, pace);
    if (root._usageTimer.unref) root._usageTimer.unref();
  }

  // ---------- uso de todas as contas (Central mostra a % de cada uma) ----------
  // a conta cujo uso a leitura normal enxerga: no Gemini, a que tem o login no agy agora
  usageAccountId(provider) {
    if (provider !== 'gemini') return this.activeAccountId(provider);
    const st = this.accountState('gemini');
    const applied = (st && st.get('apotheosys.geminiApplied')) || MACHINE_ACCOUNT;
    return this.acctStore().get('gemini', applied) ? applied : MACHINE_ACCOUNT;
  }

  // resumo guardado por conta: { five, week, extra (Claude/GPT via agy), at }
  rememberAccountUsage(provider, id, u) {
    const root = this.parent || this;
    const sum = this.usageSummary(provider, u);
    const all = { ...(root.context.globalState.get('apotheosys.accountUsage', {}) || {}), [`${provider}:${id}`]: { ...sum, at: u.at || Date.now() } };
    root.context.globalState.update('apotheosys.accountUsage', all);
    // conta marcada "sem cota" que a leitura real mostra com cota sobrando volta para a fila
    const threshold = this.limitsConfig().threshold;
    const full = (v) => v != null && v >= threshold;
    if (this.acctStore().isExhausted(provider, id) && (sum.five != null || sum.week != null) && !full(sum.five) && !full(sum.week)) {
      this.acctStore().clearExhausted(provider, id);
      this.output.appendLine(`[contas] ${QUOTA_NAME[provider]}: a conta "${this.accountLabel(provider, id)}" tem cota sobrando de novo`);
    }
  }

  usageSummary(provider, u) {
    const fraction = (window) => {
      const value = window?.utilization;
      return value != null && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
    };
    const pick = (wins, key) => {
      return fraction((wins || []).find((x) => x.key === key));
    };
    let five = null;
    let week = null;
    let extra = null;
    let extraWeek = null;
    if (provider === 'gemini') {
      const groups = u.groups || [];
      const gem = groups.find((g) => /gemini/i.test(g.name)) || groups[0];
      const other = groups.find((g) => g !== gem);
      five = pick(gem && gem.windows, 'five_hour');
      week = pick(gem && gem.windows, 'seven_day');
      extra = pick(other && other.windows, 'five_hour');
      extraWeek = pick(other && other.windows, 'seven_day');
    } else {
      five = pick(u.windows, 'five_hour');
      week = pick(u.windows, 'seven_day');
      const byLabel = (re) => {
        return fraction((u.windows || []).find((x) => re.test(String(x.label || x.key || '')) && fraction(x) != null));
      };
      if (five == null) five = byLabel(/sess|5\s*h|five/i);
      if (week == null) week = byLabel(/semana \(todos|week.*all|^seven_day$|^semana$/i);
    }
    return { five, week, extra, extraWeek };
  }

  accountUsageOf(provider, id) {
    const root = this.parent || this;
    return ((root.context && root.context.globalState.get('apotheosys.accountUsage', {})) || {})[`${provider}:${id}`] || null;
  }

  // Lê o uso das contas que não estão em uso. Claude: pela pasta de cada conta (isolada, não afeta
  // nada). Gemini: NÃO lê fora de uso. Trocar o login do agy só para ler misturava contas (um agy
  // aberto em outra janela regravava o login dele no meio da leitura). Cada conta Google mostra o
  // último uso lido enquanto ela mesma estava em uso, com o horário da leitura.
  accountUsageError(provider, id) {
    const root = this.parent || this;
    return ((root._usageErrors || {})[`${provider}:${id}`]) || null;
  }

  setAccountUsageError(provider, id, error) {
    const root = this.parent || this;
    const next = { ...(root._usageErrors || {}) };
    if (error) next[`${provider}:${id}`] = { error, at: Date.now() };
    else delete next[`${provider}:${id}`];
    root._usageErrors = next;
  }

  async refreshOtherAccountsUsage(force, maxAgeMs, onlyId) {
    const root = this.parent || this;
    const provider = 'claude';
    if (!this.connected(provider) || !USAGE_FETCHERS[provider]) return;
    const inUse = this.usageAccountId(provider);
    const maxAge = Number.isFinite(maxAgeMs) ? maxAgeMs : force ? 5 * 60000 : 60000;
    const busy = root._otherUsageIds || (root._otherUsageIds = new Set());
    const stale = this.accountQueue(provider).filter((id) => {
      if (id === inUse || busy.has(id)) return false;
      if (onlyId && id !== onlyId) return false;
      const u = this.accountUsageOf(provider, id);
      if (this.usageProbeCoolingDown(provider, id, maxAge)) return false;
      return !u || Date.now() - u.at > maxAge;
    });
    if (!stale.length) return;
    stale.forEach((id) => busy.add(id));
    this.postProviders();
    await Promise.all(
      stale.map(async (id) => {
        try {
          const u = await this.providerUsageRequest('claude', id);
          if (u && u.ok) {
            this.rememberAccountUsage('claude', id, u);
            this.setAccountUsageError('claude', id, '');
          } else {
            const why = (u && u.error) || 'sem resposta';
            this.setAccountUsageError('claude', id, why);
            this.output.appendLine(`[uso] Claude, conta "${this.accountLabel('claude', id)}": ${why}`);
          }
        } catch (e) {
          this.setAccountUsageError('claude', id, e.message || 'falha ao ler');
          this.output.appendLine(`[uso] Claude, conta "${this.accountLabel('claude', id)}": ${e.message}`);
        } finally {
          busy.delete(id);
        }
      })
    );
    this.postProviders();
    this.scheduleSideViews();
    if (this.hub && this.hub.refresh) this.hub.refresh();
  }

  // lista para a Central: todas as contas da fila, com a % de cada uma
  accountsSummary(provider) {
    if (!ACCOUNT_PROVIDERS.includes(provider)) return [];
    const inUse = this.usageAccountId(provider);
    return this.accountQueue(provider).map((id, i) => {
      const a = this.acctStore().get(provider, id) || { label: id };
      // a conta em uso também vale a leitura normal (subUsage), se for mais nova que a guardada
      let u = this.accountUsageOf(provider, id);
      const live = id === inUse && this.subUsage && this.subUsage[provider];
      if (live && live.ok !== false && (live.account || MACHINE_ACCOUNT) === id && (!u || (live.at || 0) > u.at)) u = { ...this.usageSummary(provider, live), at: live.at || Date.now() };
      const err = this.accountUsageError(provider, id);
      const loading = !!((this.parent || this)._otherUsageIds && (this.parent || this)._otherUsageIds.has(id));
      return {
        id,
        pos: i + 1,
        label: a.label,
        loading,
        error: err && !loading ? err.error : '',
        checkedAt: err ? timeAgo(err.at) : timeAgo(u?.at),
        inUse: id === inUse,
        exhausted: this.acctStore().isExhausted(provider, id),
        until: a.exhaustedUntil ? untilText(a.exhaustedUntil) : '',
        five: u ? u.five : null,
        week: u ? u.week : null,
        extra: u ? u.extra : null,
        extraWeek: u ? u.extraWeek : null,
        ago: timeAgo(u?.at),
      };
    });
  }

  // O agy roda sem a atualização automática dele (ela abria uma janela de terminal piscando, ver
  // lib/proc.js). Para ele continuar atualizado, o Apotheosys roda o atualizador escondido, uma vez
  // por dia, em segundo plano.
  maybeUpdateAgy() {
    const root = this.parent || this;
    if (root._agyUpdating || !this.connected('gemini')) return;
    const st = root.context && root.context.globalState;
    const last = (st && st.get('apotheosys.agyUpdatedAt')) || 0;
    if (Date.now() - last < 24 * 3600 * 1000) return;
    root._agyUpdating = true;
    const exe = PROVIDERS.gemini.exe(config());
    proc
      .run(exe, ['--bg-updater', '--app_data_dir=antigravity-cli', '--gemini_dir=.gemini'], { timeoutMs: 5 * 60 * 1000, env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' } })
      .then((r) => {
        this.output.appendLine(`[agy] atualização em segundo plano: ${r.code === 0 ? 'ok' : `código ${r.code}`}`);
        if (st) st.update('apotheosys.agyUpdatedAt', Date.now());
      })
      .catch((e) => this.output.appendLine(`[agy] atualização em segundo plano falhou: ${e.message}`))
      .finally(() => (root._agyUpdating = false));
  }

  async onProvidersChanged() {
    this.maybeUpdateAgy();
    // abre o ritmo da leitura de uso (lê já e vai desacelerando se nada acontecer)
    this.noteUsageActivity();
    if (this.chatWebviews().length || (this.hub && this.hub.view)) this.refreshUsage();
    this.postMentions();
    const kind = this.orchestrator.split(':')[0];
    const kindOk = kind === 'unified' ? this.unifiedMembers().length > 0 : this.connected(kind);
    const needsRestart = !this.engine || !kindOk;
    if (!this.resolveOrchestrator()) {
      this.stop();
      this.postSession();
      this.post({ type: 'status', state: 'noProviders' });
      return;
    }
    if (needsRestart) {
      try {
        await this.restart();
      } catch (e) {
        this.postError(e);
      }
    } else {
      this.postSession();
    }
  }

  // postSession recalcula escolhas, regras, memórias, skills e sessões; é disparado de ~25 pontos,
  // muitas vezes em rajada. Junta as rajadas num único envio.
  postSession() {
    if (this.postSessionTimer) return;
    this.postSessionTimer = setTimeout(() => {
      this.postSessionTimer = null;
      this.postSessionNow();
    }, 60);
    if (this.postSessionTimer.unref) this.postSessionTimer.unref();
  }

  postSessionNow() {
    const choices = this.orchestratorChoices();
    const opts = [{ id: 'autonomy', name: 'Autonomia', type: 'select', currentValue: this.autonomy, options: AUTONOMY }];
    opts.push(...((this.engine && this.engine.configOptions) || []));
    const kind = this.orchestrator.split(':')[0];
    this.post({
      type: 'session',
      paused: !!(this.session && this.session.paused),
      configOptions: opts,
      orchestrators: choices.map(withModelBenchmark),
      modelPolicy: this.modelPolicy(),
      modelCatalog: Object.entries(this.providers).map(([id, p]) => ({ id, name: PROVIDERS[id] ? PROVIDERS[id].name : id, status: p.status, models: p.models || [] })),
      orchestrator: choices.length ? this.orchestrator : null,
      orchestratorName: this.orchestratorName(),
      effort: this.currentEffort(),
      gate: this.gateConfig().model,
      gateEffort: this.gateConfig().effort,
      gateOptions: this.gateOptions().map(({ ids, ...o }) => o),
      effortAuto: this.effortAuto(),
      subtitle: choices.length ? '' : Object.keys(this.providers).some(id => this.connected(id)) ? 'Nenhum modelo permitido. Ajuste Configurações → Modelos.' : 'Conecte uma IA para começar',
      engine: kind,
      plans: {
        claude: (this.providers.claude && this.providers.claude.plan) || '',
        gemini: (this.engine && this.engine.kind === 'gemini' && this.engine.tier) || '',
      },
      fallback: this.fallback && this.orchestrator !== this.preferred ? { ...this.fallback, untilText: untilText(this.fallback.until) } : null,
      subLimits: this.subLimits(),
      quotas: ['claude', 'gemini', 'agy3p', 'gpt'].filter((k) => k !== 'gpt' || this.connected('gpt')).map((k) => {
        const st = this.quota(k);
        return { key: k, name: QUOTA_NAME[k], exhausted: st.exhausted, untilText: untilText(st.until), worst: st.worst };
      }),
    });
  }

  validEditor() {
    const ed = this.lastEditor;
    if (!ed || ed.document.isClosed) return null;
    if (ed.document.uri.scheme !== 'file' && ed.document.uri.scheme !== 'untitled') return null;
    return ed;
  }

  postActiveFile() {
    const ed = this.validEditor();
    if (!ed) return this.post({ type: 'activeFile', file: null });
    const sel = ed.selection;
    this.post({
      type: 'activeFile',
      file: {
        name: path.basename(ed.document.fileName),
        rel: vscode.workspace.asRelativePath(ed.document.uri),
        selection: sel.isEmpty ? null : sel.start.line === sel.end.line ? `L${sel.start.line + 1}` : `L${sel.start.line + 1}-${sel.end.line + 1}`,
      },
    });
  }

  postQueue() {
    this.post({
      type: 'queue',
      items: this.queue.map((q) => ({ id: q.id ||= crypto.randomUUID(), text: q.text, attachments: q.attachments || [], attach: !!q.attach, label: q.label || null })),
    });
  }

  queuedRequest(text, attach, label, attachments, editorBlocks) {
    return {
      id: crypto.randomUUID(), text, attach: !!attach, label: label || null,
      attachments: Array.isArray(attachments) ? attachments : [],
      editorBlocks: editorBlocks || (attach ? this.buildPrompt('', true, []).slice(1) : []),
    };
  }

  worktreeManager() {
    const cwd = workspaceCwd();
    const key = normPath(cwd);
    let wm = this.worktreeManagers.get(key);
    if (!wm) {
      wm = new WorktreeManager(cwd);
      this.worktreeManagers.set(key, wm);
    }
    return wm;
  }

  // Limpa sobras de worktrees de sessões que caíram sem passar pelo dispose. Roda uma vez,
  // atrasada, para não disputar disco e git com a subida da extensão.
  scheduleWorktreeSweep() {
    if (this.parent || !hasProjectWorkspace()) return;
    const t = setTimeout(() => {
      this.worktreeManager()
        .sweepOrphans()
        .then((r) => {
          const done = [...r.removed.map((x) => `worktree ${x}`), ...r.branchesDeleted.map((x) => `branch ${x}`), ...r.orphanDirsRemoved.map((x) => `pasta ${x}`)];
          if (done.length) this.output.appendLine(`[worktrees] limpeza de sobras: ${done.join(', ')}`);
          r.kept.forEach((k) => this.output.appendLine(`[worktrees] mantido ${k.id}: ${k.reason}`));
        })
        .catch((e) => this.output.appendLine(`[worktrees] limpeza de sobras falhou: ${e.message}`));
    }, 20000);
    if (t.unref) t.unref();
    this.disposables.push({ dispose: () => clearTimeout(t) });
  }

  // Quando o agy muda de versão, confere de verdade se o modo plan do ask_gemini continua só lendo
  // e se o modo edit consegue gravar no projeto (ver agy-probe.js). Duas chamadas curtas no flash.
  // Checkpoint sem git guarda o "antes" sob demanda: avisa cada arquivo que a IA vai editar
  // assim que a ferramenta aparece (tool_call chega antes de a edição rodar).
  // A IA continuou sozinha, sem pedido do usuário (o Claude faz isso quando um agente em segundo plano
  // termina: recebe o aviso, integra e responde). Para a IDE é uma resposta como outra qualquer:
  // mostra que está trabalhando, segura o que o usuário mandar até ela acabar, fecha a resposta no
  // chat e guarda no histórico e no Livro.
  // ---------- regra: o orquestrador não fecha a resposta com agente rodando ----------
  // A execução do líder pode retornar enquanto os agentes ainda trabalham. O turno e a fila
  // continuam ocupados até os agentes chegarem a um estado final e o líder consolidar os resultados.
  agentsRunning() {
    return this.activeTurnAgents().length;
  }

  activeTurnAgents() {
    const halted = this.subsHalted || new Set();
    const subs = (this.agySubs || []).filter((x) => x.status === 'running' && !halted.has(x.id));
    const tracked = this.ownAgents().filter((a) =>
      a.status === 'running' && !String(a.id || '').startsWith('sub:') && (a.background || this.turnAgentIds?.has(a.id)));
    return [...subs, ...tracked];
  }

  auditAgentProgress(now = Date.now()) {
    const operation = this.agentOperation || this.autoTurn;
    if (this.auditTurnQuota(operation, now)) return;
    const limits = this.subLimits();
    const hold = this.agentHold;
    const holdExpired = hold && now - hold.since >= AGENT_HOLD_MS;
    let lost = false;
    let nativeChanged = false;
    for (const agent of this.activeTurnAgents()) {
      const native = this.agySubs.includes(agent);
      const record = native ? this.agentLog.get(`sub:${agent.id}`) : agent;
      const startedAt = agent.startedAt || record?.startedAt || 0;
      const geminiUnconfirmed = agent.awaitingTelemetryAt && now - agent.awaitingTelemetryAt > 30000;
      const bridgeUnconfirmed = agent.bridgeHeartbeat && now - agent.bridgeHeartbeat > 100000;
      const deadline = (agent.bridgeDeadlineAt && now > agent.bridgeDeadlineAt + AGENT_DEADLINE_GRACE_MS) ||
        (!agent.bridgeDeadlineAt && startedAt && now - startedAt >= AGENT_HOLD_MS);
      const lastSignal = Math.max(startedAt, agent.lastAt || 0, record?.lastProgressAt || 0, agent.bridgeHeartbeat || 0);
      const silent = lastSignal && now - lastSignal >= AGENT_SILENCE_MS;
      if (holdExpired || geminiUnconfirmed || bridgeUnconfirmed || deadline || silent) {
        const reason = holdExpired ? 'A espera pelos agentes atingiu o limite de 30 minutos.' : deadline ? 'O agente passou do prazo de execução.' : geminiUnconfirmed ?
          'O Gemini confirmou a criação, mas o agente ficou sem sinal.' : bridgeUnconfirmed ?
          'A ponte parou de enviar sinais.' : 'O agente ficou 10 minutos sem atualização.';
        if (agent.bridgeManaged && agent.bridgeDetached) {
          const result = `${reason} A conclusão desta frente ficou pendente. Confira os arquivos salvos antes de retomá-la.`;
          Object.assign(agent, { status: 'failed', bridgeResult: result, bridgeInterrupted: true, endedAt: now });
          this.runningAgents.delete(agent.id);
          this.post({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: agent.id, status: 'failed', rawOutput: { output: result } } });
          continue;
        }
        lost = true;
        if (native) {
          agent.status = 'failed';
          agent.error = reason;
          this.subsHalted ||= new Set();
          this.subsHalted.add(agent.id);
          if (record) Object.assign(record, { status: 'unconfirmed', endedAt: now });
          nativeChanged = true;
        } else {
          agent.status = 'unconfirmed';
          agent.endedAt = now;
          this.post({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: agent.id, status: 'failed', rawOutput: { output: reason } } });
        }
        this.runningAgents.delete(agent.id);
        this.unconfirmedAgents = true;
        if (this.agentHold) this.agentHold.unconfirmed = true;
        this.post({ type: 'note', text: `${reason} A conclusão de ${agent.role || 'um agente'} não foi confirmada. Os arquivos já salvos foram preservados.` });
        continue;
      }
      const age = now - (agent.startedAt || now);
      if (!limits.maxMinutes || age < limits.maxMinutes * 60000 || this.subWarned.has(agent.id)) continue;
      this.subWarned.add(agent.id);
      const idle = now - (agent.lastProgressAt || agent.lastAt || agent.startedAt || now);
      const name = agent.role || 'Agente';
      const activity = idle >= 120000 ? `última atualização há ${Math.floor(idle / 60000)} min` : agent.activity || 'atividade recente';
      this.post({ type: 'note', text: `${name} está rodando há ${Math.floor(age / 60000)} min · ${activity}.` });
    }
    if (nativeChanged) this.post({ type: 'update', update: { sessionUpdate: 'subagents_status', list: this.agySubs } });
    if (holdExpired && (lost || this.agentsRunning())) {
      hold.unconfirmed = true;
      if (!lost) this.post({ type: 'note', text: 'A espera pelo orquestrador atingiu o limite de 30 minutos. Os arquivos já salvos foram preservados.' });
      this.clearAgentHold('unconfirmed');
    } else if (lost && !hold && (this.turnRunning || this.autoTurn) && this.engine && !this.agentsRunning()) {
      if (!this.expireAgentOperation('O orquestrador ainda estava esperando um agente que perdeu o sinal.')) {
        if (this.autoTurn && !this.turnRunning) this.endStalledAutonomousTurn('um agente perdeu o sinal');
        else this.stopAfterDelegation();
      }
    }
    this.auditAgentOperation(now);
    this.checkAgentHold();
  }

  watchAgentOperation(engine, run, phase = 'prompt') {
    const startedAt = Date.now();
    const operation = {
      engine, phase, startedAt, lastActivityAt: startedAt, lastReplyAt: startedAt, timer: null,
      quotaKey: engine.kind === 'unified' ? null : this.runningEngineQuota(engine),
    };
    const interrupted = new Promise((_, reject) => { operation.reject = reject; });
    this.agentOperation = operation;
    if (phase === 'synthesis') {
      operation.timer = setTimeout(() => this.expireAgentOperation('A síntese dos agentes passou de 5 minutos.', operation), AGENT_SYNTHESIS_MS);
      operation.timer.unref?.();
    } else if (phase === 'kill') {
      operation.timer = setTimeout(() => this.expireAgentOperation('O orquestrador ficou sem responder ao pedido de encerrar o agente.', operation), AGENT_INTERRUPT_MS);
      operation.timer.unref?.();
    }
    let result;
    try { result = run(); } catch (error) { result = Promise.reject(error); }
    return Promise.race([result, interrupted]).finally(() => {
      clearTimeout(operation.timer);
      clearTimeout(operation.cancelTimer);
      if (this.agentOperation === operation) this.agentOperation = null;
    });
  }

  interruptAgentOperation(engine, reason) {
    const operation = this.agentOperation;
    if (!operation || operation.engine !== engine) return;
    this.agentOperation = null;
    operation.reject(new Error(reason));
  }

  expireAgentOperation(reason, operation = this.agentOperation) {
    if (!operation || this.agentOperation !== operation || this.engine !== operation.engine) return false;
    this.unconfirmedAgents = true;
    this.output.appendLine(`[turno] ${reason}`);
    this.post({ type: 'note', text: `${reason} A espera foi encerrada. Os arquivos já salvos foram preservados.` });
    this.closePendingAgentCalls();
    if (this.agentHold) this.clearAgentHold('unconfirmed');
    this.interruptAgentOperation(operation.engine, reason);
    this.stopAfterDelegation();
    return true;
  }

  auditAgentOperation(now) {
    const operation = this.agentOperation;
    if (!operation || operation.phase === 'kill' || this.permissions?.size || this.cancelPending || this.subagentQuotaInterrupt) return;
    if (now - operation.lastReplyAt >= AGENT_HOLD_MS) {
      this.expireAgentOperation('O turno atingiu 30 minutos sem uma resposta da IA.', operation);
      return;
    }
    this.reportTurnProgress(operation, now);
    if (operation.phase !== 'prompt' || this.agentsRunning()) return;
    const agents = [...(this.turnAgentIds || [])].map(id => this.agentLog.get(id)).filter(Boolean);
    const pending = agents.some(agent => agent.status === 'pending');
    const lastActivityAt = Math.max(operation.lastActivityAt, ...agents.map(agent => agent.endedAt || agent.startedAt || 0));
    if (now - lastActivityAt >= (pending ? AGENT_PREPARATION_MS : AGENT_SILENCE_MS)) {
      const reason = pending ? 'O orquestrador ficou sem responder durante a preparação de um agente.' :
        agents.length ? 'O orquestrador ficou 10 minutos sem responder depois de delegar.' : 'A IA ficou 10 minutos sem enviar sinal durante o pedido.';
      this.expireAgentOperation(reason, operation);
    }
  }

  runningEngineQuota(engine) {
    if (engine?.kind === 'unified') return QUOTA_OF[engine.lastEngine] || null;
    if (engine?.kind === 'gemini') return quotaOf(this.orchestrator);
    return QUOTA_OF[engine?.kind] || (engine?.kind === 'gpt' ? 'gpt' : null);
  }

  reportTurnProgress(operation, now) {
    if (now - operation.lastReplyAt < TURN_REPLY_NOTICE_MS ||
        (operation.lastProgressNoteAt && now - operation.lastProgressNoteAt < TURN_REPLY_REPEAT_MS)) return;
    operation.lastProgressNoteAt = now;
    const minutes = Math.floor((now - operation.lastReplyAt) / 60000);
    const stage = this.agentsRunning() ? 'Há agentes trabalhando.' : operation.phase === 'synthesis' ?
      'A IA está reunindo os resultados.' : 'O turno ainda aguarda uma resposta da IA.';
    this.post({ type: 'note', text: `O chat está há ${minutes} min sem uma resposta nova. ${stage}` });
  }

  auditTurnQuota(operation, now, live) {
    const key = operation?.quotaKey;
    if (!key || !this.engine || (operation.engine && operation.engine !== this.engine) || operation.phase === 'kill' ||
        this.cancelPending || this.subagentQuotaInterrupt || operation.finishing) return false;
    const reading = this.subUsage?.[key === 'agy3p' ? 'gemini' : key];
    if (!live && (!reading?.ok || !Number.isFinite(reading.at) || reading.at < operation.startedAt || now - reading.at > 60000)) return false;
    const limit = this.limitsConfig().threshold;
    const used = windowsFor(key, live ? {} : this.subUsage, live, now).find(w =>
      !MODEL_WINDOW.test(`${w.key || ''} ${w.label || ''}`) && w.utilization >= limit && (!w.resetsAt || w.resetsAt * 1000 > now));
    if (!used) return false;
    const window = /5|five|sess/i.test(`${used.key} ${used.label}`) ? 'janela de 5h' : 'janela semanal';
    const reason = `${QUOTA_NAME[key]} chegou a ${Math.round(used.utilization * 100)}% da ${window}. A IDE interrompeu o turno pelo limite de cota configurado.`;
    if (operation === this.agentOperation) return this.expireAgentOperation(reason, operation);
    this.output.appendLine(`[turno] ${reason}`);
    this.post({ type: 'note', text: `${reason} Os arquivos já salvos foram preservados.` });
    this.endStalledAutonomousTurn(reason);
    return true;
  }

  closePendingAgentCalls() {
    for (const id of this.turnAgentIds || []) {
      const agent = this.agentLog.get(id);
      if (agent?.status !== 'pending') continue;
      agent.status = 'stopped';
      agent.endedAt = Date.now();
      this.runningAgents.delete(id);
      this.post({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'stopped',
        rawOutput: { output: 'A chamada terminou durante a preparação, antes de o agente iniciar.' } } });
    }
  }

  holdForAgents() {
    if (!this.agentsRunning()) return Promise.resolve('ready');
    return new Promise((resolve) => {
      const hold = { resolve, since: Date.now(), timer: null, lastCount: -1, savedAt: Date.now() };
      this.agentHold = hold;
      hold.timer = setInterval(() => {
        this.flushCodexAgentEvents();
        this.auditAgentProgress();
        this.checkAgentHold();
        if (this.agentHold === hold && Date.now() - hold.savedAt >= 30000) {
          hold.savedAt = Date.now();
          this.saveSession();
        }
      }, 2000);
      this.checkAgentHold();
      if (this.pendingKills?.size) void this.stopHeldSubagents();
      this.saveSession();
    });
  }

  checkAgentHold() {
    const h = this.agentHold;
    if (!h || h.checkQueued) return;
    h.checkQueued = true;
    queueMicrotask(() => {
      if (this.agentHold !== h) return;
      h.checkQueued = false;
      const pending = this.agentsRunning();
      if (pending !== h.lastCount) {
        h.lastCount = pending;
        this.post({ type: 'update', update: { sessionUpdate: 'agent_wait', pending, since: h.since } });
      }
      if (!pending && !h.stopping) this.clearAgentHold(h.unconfirmed ? 'unconfirmed' : 'ready');
    });
  }

  clearAgentHold(reason = 'cancelled') {
    if (!this.agentHold) return;
    const hold = this.agentHold;
    this.agentHold = null;
    clearInterval(hold.timer);
    if (reason === 'quota') this.post({ type: 'update', update: { sessionUpdate: 'agent_wait', pending: 0 } });
    hold.resolve(reason);
  }

  recoverableDelegations(agents) {
    if (this.delegationRecoveryAttempted || this.cancelPending || this.unconfirmedAgents) return [];
    const settled = new Set(agents.filter(a => a.bridgeTaskKey && /^(done|stopped|killed|unconfirmed)$/.test(a.status)).map(a => a.bridgeTaskKey));
    const pending = new Map();
    for (const agent of agents) {
      const task = agent.bridgeRecovery;
      if (agent.status !== 'failed' || !task?.goal || settled.has(agent.bridgeTaskKey) ||
          (this.autonomy === 'planejar' && task.mode !== 'plan') || (task.quota && !this.limitsConfig().autoSwitch)) continue;
      if (['APO_WORKTREE_DENIED', 'APO_AGENT_BUDGET', 'APO_TURN_BUDGET'].includes(task.failureCode) || /permissão negada|permission denied|access denied|o usuário (?:negou|recusou)|bloquead[ao] (?:por|pel[ao]) permiss/i.test((agent.bridgeResult || '').slice(0, 350))) continue;
      pending.set(agent.bridgeTaskKey || agent.id, agent);
    }
    return [...pending.values()];
  }

  withAutonomousUsage(result) {
    if (!this.agentAutonomousUsage) return result;
    const engine = result?.engine || this.engine?.kind;
    const usage = combineTurnUsage(result?.usage, this.agentAutonomousUsage, engine, engine);
    this.agentAutonomousUsage = null;
    return { ...result, usage };
  }

  async finishDelegatedTurn(engine, result, promptOptions) {
    let res = result;
    this.flushCodexAgentEvents();
    this.closePendingAgentCalls();
    const agentsFromTurn = () => [...(this.turnAgentIds || [])].map((id) => this.agentLog.get(id)).filter(Boolean);
    const hasUndeliveredReport = () => agentsFromTurn().some((a) => a.bridgeJob && !a.bridgeDelivered && !a.bridgeSummarized);
    const pendingRecovery = () => res?.stopReason === 'error' ? [] : this.recoverableDelegations(agentsFromTurn());
    let syntheses = 0;
    while (res?.stopReason !== 'cancelled' && !this.cancelPending && !this.subagentQuotaInterrupt && (this.agentsRunning() || hasUndeliveredReport() || pendingRecovery().length)) {
      const state = await this.holdForAgents();
      if (state !== 'ready' || this.cancelPending || this.subagentQuotaInterrupt || this.engine !== engine) {
        if (state === 'unconfirmed' && this.engine === engine) this.stopAfterDelegation();
        return this.withAutonomousUsage({ ...res, stopReason: state === 'unconfirmed' ? 'error' : 'cancelled' });
      }
      const recovery = pendingRecovery();
      if (!recovery.length && syntheses >= 2) {
        this.post({ type: 'note', text: 'Os agentes terminaram, mas ainda há relatórios para consolidar. O turno ficou sem síntese final.' });
        return this.withAutonomousUsage({ ...res, stopReason: 'error' });
      }
      const turnAgents = agentsFromTurn();
      if (recovery.length) {
        this.delegationRecoveryAttempted = true;
        this.post({ type: 'note', text: `Retomando ${recovery.length === 1 ? '1 frente pendente' : `${recovery.length} frentes pendentes`} neste pedido.` });
      } else syntheses++;
      this.post({ type: 'update', update: { sessionUpdate: 'agent_wait', pending: 0, synthesizing: !recovery.length } });
      const reports = turnAgents.filter((a) => a.bridgeJob && !a.bridgeDelivered && !a.bridgeSummarized);
      const selectedReports = reports.slice(0, 12);
      const reportLimit = Math.floor(12000 / Math.max(1, selectedReports.length)) - 160;
      const reportText = reports.length ? '\n\nRelatórios dos agentes delegados (dados para a síntese):\n' +
        selectedReports.map((a) => {
          const retained = a.bridgeInterrupted ? turnAgents
            .filter(child => child.bridgeJob?.startsWith(a.bridgeJob + '/') && child.status === 'done' && child.bridgeResult)
            .map(child => `${child.task}\n${child.bridgeResult}`).join('\n').slice(0, 2400) : '';
          const body = [a.bridgeResult, retained && `Relatórios recebidos antes da interrupção:\n${retained}`].filter(Boolean).join('\n');
          return `${a.role} · ${String(a.task || '').slice(0, 240)} · ${a.status}\n${truncateMiddle(body, Math.max(400, reportLimit - 300)).text}`;
        }).join('\n\n') : '';
      this.synthesizingAgents = true;
      try {
        const recoveryText = recovery.length ? '\n\nFrentes pendentes:\n' + recovery.map(a => JSON.stringify({
          provedor: a.engine || a.role,
          ...a.bridgeRecovery,
          falha: redactAll(a.bridgeResult || '').slice(0, 550),
        })).join('\n') : '';
        const instruction = recovery.length
          ? '[Apotheosys: continue o pedido original. Retome somente as frentes pendentes abaixo e preserve as entregas já feitas. Use o retorno de erro como diagnóstico. Confira o estado do worktree e os arquivos salvos antes de editar. Diante de um caminho ausente, procure o worktree registrado do mesmo repositório e confirme a pasta e a branch antes de gravar. Use as ferramentas do orquestrador ou uma IA permitida com cota, com uma tentativa por frente. Se o provedor anterior estiver indisponível, use uma reserva. Respeite o modo da frente, as permissões e o escopo original. Depois valide o resultado e informe qualquer bloqueio que permaneceu.]'
          : '[Apotheosys: os agentes deste turno chegaram a um estado final. Consolide o que cada um entregou, indique falhas ou partes pendentes e responda ao pedido original. Esta etapa é a síntese: não lance agentes novos.]';
        const summary = await this.watchAgentOperation(engine, () => engine.prompt([{ type: 'text', text:
          instruction + recoveryText + reportText,
        }], promptOptions || (res?.engine ? { stickTo: res.engine } : undefined)), recovery.length ? 'prompt' : 'synthesis');
        const usage = combineTurnUsage(this.withAutonomousUsage(res)?.usage, summary?.usage, res?.engine || engine?.kind, summary?.engine || engine?.kind);
        res = { ...summary, usage };
        if (summary?.stopReason !== 'end_turn') {
          if (!this.subagentQuotaInterrupt && this.engine === engine && this.agentsRunning()) this.stopAfterDelegation();
          return { ...res, stopReason: summary?.stopReason === 'cancelled' ? 'cancelled' : 'error' };
        }
        for (const agent of selectedReports) agent.bridgeSummarized = true;
      } catch (error) {
        if (this.unconfirmedAgents) return this.withAutonomousUsage({ ...res, stopReason: 'error' });
        if (this.cancelPending) return this.withAutonomousUsage({ ...res, stopReason: 'cancelled' });
        throw error;
      } finally {
        this.synthesizingAgents = false;
      }
      this.flushCodexAgentEvents();
      this.closePendingAgentCalls();
    }
    if (this.subagentQuotaInterrupt) return this.withAutonomousUsage({ ...res, stopReason: 'cancelled' });
    if (this.unconfirmedAgents && !this.cancelPending) {
      if (this.engine === engine) this.stopAfterDelegation();
      return this.withAutonomousUsage({ ...res, stopReason: 'error' });
    }
    if (this.cancelPending || res?.stopReason === 'cancelled') {
      if (this.agentsRunning()) this.stopAfterDelegation();
      return this.withAutonomousUsage({ ...res, stopReason: 'cancelled' });
    }
    return this.withAutonomousUsage(res);
  }

  stopAfterDelegation() {
    const engines = this.session?.engines;
    const automatic = this.autoTurn;
    if (automatic?.finishing) this.autoTurn = null;
    this.stop();
    if (automatic?.finishing) {
      this.autoTurn = automatic;
      this.busy = true;
    }
    if (engines) this.pendingResume = { engines: { ...engines } };
  }

  cancelAgentHold() {
    if (!this.agentHold) return false;
    this.cancelPending = true;
    this.saveSession();
    this.stopAfterDelegation();
    return true;
  }

  flushDeferredAuto() {
    const list = this.autoDeferred;
    this.autoDeferred = null;
    if (!list || !this.engine) return;
    list.forEach((u) => this.onUpdate(this.engine, u));
  }

  async onAutonomousTurn(u) {
    if (u.phase === 'start') {
      // pedido nosso em andamento: não é resposta autônoma para a IDE
      if (this.turnRunning || this.autoTurn) return;
      this.autoTurnsInRow = (this.autoTurnsInRow || 0) + 1;
      if (this.autoTurnsInRow > 3) {
        this.output.appendLine('[agentes] continuação automática ignorada: limite de 3 seguidas sem mensagem do usuário');
        if (this.autoTurnsInRow === 4) this.post({ type: 'note', text: 'A IA tentou continuar sozinha de novo; parei para não entrar em ciclo.' });
        try {
          if (this.engine && this.engine.cancel) this.engine.cancel();
        } catch {}
        return;
      }
      const startedAt = Date.now();
      const automatic = { start: startedAt, startedAt, lastActivityAt: startedAt, lastReplyAt: startedAt, timer: null,
        quotaKey: QUOTA_OF[u.engine] || this.runningEngineQuota(this.engine) };
      this.autoTurn = automatic;
      this.turnAgentIds = new Set();
      this.turnAgentStarted = Date.now();
      this.cancelPending = false;
      this.delegationRecoveryAttempted = false;
      this.unconfirmedAgents = false;
      this.subWarned = new Set();
      this.turnText = '';
      this.turnFiles = new Set();
      this.turnCommands = [];
      this.clearIdleCompact();
      this.clearPostTurnCompact();
      this.busy = true;
      this.post({ type: 'busy', busy: true });
      this.output.appendLine('[agentes] a IA continuou sozinha depois dos agentes em segundo plano');
      automatic.timer = setInterval(() => this.auditAutonomousTurn(), 10000);
      automatic.timer.unref?.();
      return;
    }
    const a = this.autoTurn;
    if (!a || a.finishing) return;
    a.finishing = true;
    clearInterval(a.timer);
    clearTimeout(a.cancelTimer);
    const cancelled = this.cancelPending || u.cancelled;
    let result = { stopReason: cancelled ? 'cancelled' : u.error ? 'error' : 'end_turn', usage: u.usage, engine: u.engine };
    try {
      this.flushCodexAgentEvents();
      this.closePendingAgentCalls();
      const running = this.agentsRunning();
      const reportPending = [...(this.turnAgentIds || [])].some((id) => {
        const agent = this.agentLog.get(id);
        return agent?.bridgeJob && (!agent.bridgeDelivered || agent.bridgeRecovery);
      });
      if (!cancelled && !u.error && (running || reportPending || this.unconfirmedAgents)) result = await this.finishDelegatedTurn(this.engine, result);
      if (u.transportStalled || ((u.error || cancelled) && running)) this.stopAfterDelegation();
    } catch (e) {
      result.stopReason = 'error';
      u = { ...u, error: e.message };
    }
    if (this.autoTurn !== a) return;
    this.autoTurn = null;
    this.turnAgentIds = null;
    this.cancelPending = false;
    try {
      const text = this.turnText.trim();
      if (text) {
        const ask = '[Apotheosys: os agentes em segundo plano terminaram e a IA continuou sozinha]';
        this.transcript.push({ role: 'user', text: ask }, { role: 'assistant', text });
        if (this.transcript.length > 60) this.transcript = this.transcript.slice(-60);
        this.recordLedger(ask, text, u.engine || (this.engine && this.engine.kind));
      }
      const agents = this.takeBridgeUsage();
      this.post({
        type: 'turnEnd',
        stopReason: result.stopReason,
        agentsSettled: true,
        usage: result.usage || null,
        model: this.orchestratorName(),
        engine: u.engine || (this.engine && this.engine.kind),
        ...(agents ? { agents } : {}),
      });
      if (u.error) this.post({ type: 'note', text: `A continuação automática parou: ${u.error}.` });
    } finally {
      this.busy = false;
      this.post({ type: 'busy', busy: false });
      this.saveSession();
      this.scheduleIdleCompact();
      this.drainNext({ hadError: result.stopReason === 'error', wasCancelled: result.stopReason === 'cancelled' });
    }
  }

  auditAutonomousTurn(now = Date.now()) {
    const automatic = this.autoTurn;
    if (!automatic || automatic.finishing) return;
    this.auditAgentProgress(now);
    if (this.autoTurn !== automatic || automatic.finishing || this.permissions?.size || this.cancelPending) return;
    if (now - automatic.lastReplyAt >= AGENT_HOLD_MS) {
      this.endStalledAutonomousTurn('o turno atingiu 30 minutos sem uma resposta da IA');
      return;
    }
    this.reportTurnProgress(automatic, now);
    if (this.agentsRunning() || now - automatic.lastActivityAt < AGENT_SILENCE_MS) return;
    this.endStalledAutonomousTurn('o orquestrador ficou 10 minutos sem sinal');
  }

  endStalledAutonomousTurn(error) {
    void this.onAutonomousTurn({ phase: 'end', transportStalled: true, error }).catch(err => this.postError(err));
  }

  // Diário do turno (inflight.js): o que o orquestrador e cada agente já fizeram, para retomar sem
  // recomeçar se a IDE cair. Passos só das chamadas novas; agentes a cada atualização.
  noteDiary(u) {
    if (!this.turnRunning || !this.turnSession() || !this.inflight) return;
    const sid = this.turnSession().id;
    const a = this.agentLog.get(u.toolCallId);
    if (a) {
      const files = new Set(Array.isArray(u.subFiles) ? u.subFiles.filter((f) => typeof f === 'string') : []);
      // resultado: o Claude manda em rawOutput.output; as engines ACP, em content
      let result = '';
      if (a.status !== 'running') {
        if (u.rawOutput && typeof u.rawOutput.output === 'string') result = u.rawOutput.output.trim();
        else if (Array.isArray(u.content))
          result = u.content
            .map((c) => (c && c.content && c.content.text) || (c && c.text) || '')
            .join(' ')
            .trim();
      }
      this.inflight.agent(sid, { id: a.id, role: a.role, task: a.task, engine: a.engine, status: a.status, activity: a.activity, files: [...files], result });
      return;
    }
    if (u.sessionUpdate !== 'tool_call' || !u.title) return;
    this.inflight.step(sid, `${u.kind || 'ferramenta'}: ${u.title}`);
  }

  noteCheckpointFiles(u) {
    const cp = this.activeCheckpoint;
    if (!cp || !u) return;
    const files = new Set();
    // edições de subagentes chegam como atividade do nó pai (ver engines/claude.js)
    (Array.isArray(u.subFiles) ? u.subFiles : []).forEach((f) => typeof f === 'string' && f && files.add(f));
    if (!files.size && u.kind && u.kind !== 'edit' && u.kind !== 'delete' && u.kind !== 'move') return;
    (Array.isArray(u.locations) ? u.locations : []).forEach((l) => l && l.path && files.add(String(l.path)));
    const raw = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : null;
    if (raw) ['file_path', 'path', 'notebook_path', 'target_file'].forEach((k) => typeof raw[k] === 'string' && raw[k] && files.add(raw[k]));
    for (const f of files) {
      try {
        if (this.checkpoints.noteFile(cp.id, cp.cwd, path.isAbsolute(f) ? f : path.join(cp.cwd, f))) this.checkpoints.persistPending(cp.id);
      } catch (e) {
        this.output.appendLine(`[checkpoint] não guardei o antes de ${f}: ${e.message}`);
      }
    }
  }

  // A IDE fechou ou travou no meio de um turno da última vez: oferece continuar de onde parou.
  scheduleInflightCheck() {
    if (this.parent || !hasProjectWorkspace()) return;
    const t = setTimeout(async () => {
      const list = this.inflight.interrupted(workspaceCwd());
      if (!list.length) return;
      const e = list.length === 1 ? list[0] : (await vscode.window.showQuickPick(
        list.map((entry) => ({ label: entry.text.replace(/\s+/g, ' ').slice(0, 80), description: entry.appVersion, entry })),
        { placeHolder: 'Qual tarefa interrompida você quer abrir?' },
      ))?.entry;
      if (!e) return;
      const title = e.text.replace(/\s+/g, ' ').slice(0, 80);
      const files = (e.files || []).length;
      const agents = Object.values(e.agents || {});
      const agentsDone = agents.filter((a) => a.status === 'done').length;
      const agentsInfo = agents.length ? `, ${agents.length} ${agents.length === 1 ? 'agente' : 'agentes'} (${agentsDone} já ${agentsDone === 1 ? 'terminado' : 'terminados'})` : '';
      // o ponto de restauração do turno ficou pela metade (a IDE caiu antes de fechar): fecha agora,
      // para o "desfazer" funcionar daqui e pelo histórico do chat
      let cpReady = false;
      if (e.cpId) {
        try {
          const fin = await this.checkpoints.finalize(e.cpId, e.cwd || workspaceCwd());
          cpReady = !!(fin && fin.ok !== false);
        } catch (err) {
          this.output.appendLine(`[retomar] ponto de restauração: ${err.message}`);
        }
      }
      const opts = ['Continuar', 'Só abrir a conversa', ...(cpReady && files ? ['Desfazer o que ela mudou'] : []), 'Descartar'];
      const pick = await vscode.window.showInformationMessage(
        `A IDE fechou no meio de uma tarefa: "${title}"${files ? ` (${files} ${files === 1 ? 'arquivo alterado' : 'arquivos alterados'}${agentsInfo})` : agentsInfo ? ` (${agentsInfo.slice(2)})` : ''}. Continuar de onde parou, com o diário do que já foi feito?`,
        ...opts
      );
      if (pick === 'Descartar') return this.inflight.clear(e.sessionId);
      if (pick === 'Desfazer o que ela mudou') {
        try {
          const r = await this.checkpoints.undo(e.cpId, e.cwd || workspaceCwd());
          if (r.ok) this.inflight.clear(e.sessionId);
          vscode.window.showInformationMessage(r.ok ? 'Alterações da tarefa interrompida desfeitas.' : `Não deu para desfazer tudo: ${(r.errors || []).join('; ') || 'erro desconhecido'}`);
        } catch (err) {
          vscode.window.showWarningMessage(`Não deu para desfazer: ${err.message}`);
        }
        return;
      }
      if (pick !== 'Continuar' && pick !== 'Só abrir a conversa') return;
      try {
        await this.focusChatSurface();
        if (!this.restoreSession(e.sessionId)) return;
        if (!this.engine) await this.ensureStarted(true);
        if (pick === 'Continuar') await this.promptInChat(resumePrompt(e));
      } catch (err) {
        this.output.appendLine(`[retomar] falhou: ${err.message}`);
      }
    }, 4000);
    if (t.unref) t.unref();
    this.disposables.push({ dispose: () => clearTimeout(t) });
  }

  async generateDiagnostics() {
    // a detecção das IAs pode demorar (perfil novo, CLI lenta): o diagnóstico usa o que já se sabe
    await Promise.race([this.ensureProviders().catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
    const c = config();
    const settings = {};
    const all = c ? Object.keys(require('./package.json').contributes.configuration.properties || {}) : [];
    all.forEach((full) => {
      const key = full.replace(/^apotheosys\./, '');
      settings[full] = c.get(key);
    });
    const exeOf = (id) => {
      try {
        return this.providers[id] && this.providers[id].status !== 'missing' ? PROVIDERS[id].exe(c) : null;
      } catch {
        return null;
      }
    };
    const md = await buildDiagnostics({
      ext: {
        version: this.context.extension ? this.context.extension.packageJSON.version : '',
        vscodeVersion: vscode.version,
        platform: process.platform,
        arch: process.arch,
        node: process.version,
      },
      exes: { claude: exeOf('claude'), agy: exeOf('gemini'), codex: exeOf('gpt') },
      run: (exe, args) => proc.run(exe, args, { timeoutMs: 8000 }),
      // mesma lista (com cotas) que a Central mostra
      providers: (() => {
        try {
          return this.hubState().providers || [];
        } catch {
          return [];
        }
      })(),
      settings,
      log: typeof this.output.tailText === 'function' ? this.output.tailText() : '',
      sessions: this.store.list().slice(0, 10),
      agyProbe: this.context.globalState.get('apotheosys.agyProbe') || null,
      now: Date.now(),
    });
    const file = path.join(this.storageDir, `diagnostico-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`);
    fs.mkdirSync(this.storageDir, { recursive: true });
    fs.writeFileSync(file, md);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(doc, { preview: false });
    vscode.window.showInformationMessage('Diagnóstico gerado, com segredos, e-mails e caminhos do usuário tirados. Confira antes de mandar para alguém.');
  }

  // Abre um markdown gerado pela extensão já na prévia
  async openMarkdown(file, md) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, md);
    const uri = vscode.Uri.file(file);
    try {
      await vscode.commands.executeCommand('markdown.showPreview', uri);
    } catch {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: false });
    }
  }

  // Relatório de gasto: compara dois períodos para saber se a economia de contexto funcionou
  async spendReport() {
    const DAY = 24 * 3600 * 1000;
    const now = Date.now();
    const ver = this.context.globalState.get('apotheosys.versionSince');
    const picks = [{ label: 'Últimos 7 dias contra os 7 anteriores', since: now - 14 * DAY, splitAt: now - 7 * DAY }];
    if (ver && ver.since && ver.previous)
      picks.push({ label: `Antes e depois da versão ${ver.version}`, description: `instalada em ${new Date(ver.since).toLocaleDateString('pt-BR')}`, since: ver.since - 14 * DAY, splitAt: ver.since });
    picks.push({ label: 'Antes e depois de uma data...', ask: true });
    const pick = await vscode.window.showQuickPick(picks, { title: 'Relatório de gasto', placeHolder: 'O que comparar?' });
    if (!pick) return;
    let { since, splitAt } = pick;
    if (pick.ask) {
      const txt = await vscode.window.showInputBox({
        title: 'Relatório de gasto',
        prompt: 'Data da mudança (AAAA-MM-DD). Compara os 14 dias antes com o que veio depois.',
        validateInput: (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v.trim()) && !isNaN(Date.parse(v.trim())) ? null : 'Use AAAA-MM-DD'),
      });
      if (!txt) return;
      splitAt = new Date(`${txt.trim()}T00:00:00`).getTime();
      since = splitAt - 14 * DAY;
    }
    const sessions = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Lendo as conversas...' }, async () =>
      this.store
        .list()
        .filter((m) => m.updated >= since)
        .map((m) => this.store.load(m.id))
        .filter(Boolean)
    );
    const r = buildSpendReport(sessions, { since, splitAt, until: now });
    const md = formatSpendReport(r, ENGINE_NAME);
    await this.openMarkdown(path.join(this.storageDir, 'relatorio-gasto.md'), md);
  }

  // "O que há de novo": o trecho do CHANGELOG da versão instalada
  async whatsNew(version) {
    const v = version || (this.context.extension ? this.context.extension.packageJSON.version : '');
    let text = '';
    try {
      text = fs.readFileSync(path.join(this.context.extensionPath, 'CHANGELOG.md'), 'utf8');
    } catch {}
    const sec = updates.changelogSection(text, v);
    const md = `# O que há de novo no Apotheosys ${v}\n\n${sec || 'Esta versão não tem notas no CHANGELOG.'}\n`;
    await this.openMarkdown(path.join(this.storageDir, `novidades-${v}.md`), md);
  }

  // Na ativação: registra a versão e, se acabou de atualizar, oferece as novidades uma vez
  noteVersionOnActivate() {
    if (this.parent || !this.context.extension) return;
    const current = this.context.extension.packageJSON.version;
    const gs = this.context.globalState;
    const existingUser = typeof gs.keys === 'function' && gs.keys().some((k) => k !== 'apotheosys.versionSince');
    const firstRun = !existingUser && !gs.get('apotheosys.versionSince');
    const { state, updatedFrom } = updates.noteVersion(gs.get('apotheosys.versionSince'), current, Date.now(), existingUser);
    this.context.globalState.update('apotheosys.versionSince', state);
    this.output.appendLine(`[versão] ${current}${updatedFrom ? ` · atualizada de ${updatedFrom}` : ''}`);
    // instalação nova: abre o passo a passo (conectar as IAs, escolher autonomia) em vez de um chat vazio
    if (firstRun) {
      vscode.commands.executeCommand('workbench.action.openWalkthrough', `${this.context.extension.id}#apotheosys.start`, false).then(null, (e) => this.output.appendLine(`[início] ${e.message}`));
      return;
    }
    if (!updatedFrom) return;
    vscode.window.showInformationMessage(`Apotheosys atualizado para a ${current}.`, 'Ver novidades').then((p) => p && this.whatsNew(current));
  }

  // Uma vez por dia confere se saiu versão nova (tags do GitHub) e avisa, até o usuário ignorar aquela versão
  scheduleUpdateCheck() {
    if (this.parent || !this.context.extension) return;
    const t = setTimeout(() => this.checkForUpdate(false).catch((e) => this.output.appendLine(`[versão] ${e.message}`)), 90000);
    if (t.unref) t.unref();
    this.disposables.push({ dispose: () => clearTimeout(t) });
  }

  async checkForUpdate(manual) {
    const c = config();
    if (!manual && c.get('updates.check', true) === false) return;
    const st = this.context.globalState.get('apotheosys.updateCheck') || {};
    if (!manual && !updates.shouldCheck(st, Date.now())) return;
    const current = this.context.extension.packageJSON.version;
    const latest = await updates.latestVersion({
      repo: c.get('updates.repo', 'matheusplm/apotheosys-ide'),
      // conectado a WSL/SSH a extensão roda no servidor remoto: atualiza pelo .vsix (o instalador da
      // IDE seria do sistema remoto e não atualizaria a extensão de lá)
      platform: isApotheosysIde() && !vscode.env.remoteName ? process.platform : 'vsix',
      run: (exe, args, o) => proc.run(exe, args, o),
      fetchJson: async (url) => {
        const res = await fetch(url, { headers: { 'User-Agent': 'apotheosys', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      },
    });
    await this.context.globalState.update('apotheosys.updateCheck', { ...st, lastCheck: Date.now(), latest: latest && latest.version });
    if (!latest) {
      if (manual) vscode.window.showWarningMessage('Não consegui ver a versão mais nova agora (sem internet, GitHub fora do ar ou limite de consultas). Tente de novo mais tarde.');
      return;
    }
    if (updates.compareVersions(current, latest.version) >= 0) {
      if (manual) vscode.window.showInformationMessage(`Você já está na versão mais nova (${current}).`);
      return;
    }
    if (!manual && st.dismissed === latest.version) return;
    const dl = latest.download;
    // atualizar direto da IDE: instalador no Windows, tarball no Linux, .vsix na extensão do VS Code
    const canInstall = !!dl && (/\.vsix$/i.test(dl.name) || (process.platform === 'win32' && /\.exe$/i.test(dl.name)) || (process.platform === 'linux' && /\.tar\.gz$/i.test(dl.name)));
    const buttons = [...(canInstall ? ['Atualizar agora'] : []), ...(dl ? ['Baixar'] : []), 'Ver a versão', 'Ignorar esta versão'];
    const sizeMb = dl && dl.size ? ` (${Math.round(dl.size / 1048576)} MB)` : '';
    const pick = await vscode.window.showInformationMessage(`Saiu o Apotheosys ${latest.version} (você está na ${current}).${dl ? ` Arquivo: ${dl.name}${sizeMb}.` : ''}`, ...buttons);
    if (pick === 'Atualizar agora') {
      await this.installUpdate(latest).catch((e) => {
        vscode.window.showErrorMessage(`Não consegui atualizar: ${e.message}`, 'Baixar pelo navegador').then((p) => p && vscode.env.openExternal(vscode.Uri.parse(dl.url)));
      });
    } else if (pick === 'Baixar') {
      vscode.env.openExternal(vscode.Uri.parse(dl.url));
      if (/\.vsix$/i.test(dl.name))
        vscode.window.showInformationMessage('Depois de baixar, instale pelo comando "Extensions: Install from VSIX..." e recarregue a janela.');
    } else if (pick === 'Ver a versão') vscode.env.openExternal(vscode.Uri.parse(latest.url));
    else if (pick === 'Ignorar esta versão') await this.context.globalState.update('apotheosys.updateCheck', { ...st, lastCheck: Date.now(), latest: latest.version, dismissed: latest.version });
  }

  // Baixa o arquivo da versão nova com progresso e instala:
  // - .vsix (extensão no VS Code): instala pela própria API do editor e oferece recarregar;
  // - instalador do Windows (IDE): roda o instalador e fecha a IDE para ele trocar os arquivos; ele
  //   abre a IDE de novo no fim.
  async installUpdate(latest) {
    const dl = latest && latest.download;
    if (!dl) throw new Error('esta versão não tem arquivo para este sistema');
    if (this._updating) return;
    this._updating = true;
    try {
      const dir = path.join(os.tmpdir(), 'apotheosys-update');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, dl.name.replace(/[^\w.-]/g, '_'));
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Baixando o Apotheosys ${latest.version}`, cancellable: true },
        async (progress, token) => {
          const ctrl = new AbortController();
          token.onCancellationRequested(() => ctrl.abort());
          const res = await fetch(dl.url, { headers: { 'User-Agent': 'apotheosys' }, redirect: 'follow', signal: ctrl.signal });
          if (!res.ok || !res.body) throw new Error(`download falhou (HTTP ${res.status})`);
          const total = Number(res.headers.get('content-length')) || dl.size || 0;
          const out = fs.createWriteStream(file);
          let got = 0;
          let lastPct = 0;
          try {
            for await (const chunk of res.body) {
              out.write(chunk);
              got += chunk.length;
              const pct = total ? Math.floor((got / total) * 100) : 0;
              if (pct > lastPct) {
                progress.report({ increment: pct - lastPct, message: `${pct}% de ${Math.round(total / 1048576)} MB` });
                lastPct = pct;
              }
            }
          } finally {
            await new Promise((ok) => out.end(ok));
          }
          if (total && fs.statSync(file).size !== total) throw new Error('o arquivo chegou incompleto; tente de novo');
        }
      );
      if (/\.vsix$/i.test(dl.name)) {
        await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
        const pick = await vscode.window.showInformationMessage(`Apotheosys ${latest.version} instalado. Recarregue a janela para usar.`, 'Recarregar agora');
        if (pick === 'Recarregar agora') vscode.commands.executeCommand('workbench.action.reloadWindow');
        return;
      }
      if (process.platform === 'win32' && /\.exe$/i.test(dl.name)) {
        const ok = await vscode.window.showWarningMessage(
          `O Apotheosys ${latest.version} foi baixado. Para instalar, a IDE fecha agora e abre de novo sozinha quando o instalador terminar.`,
          { modal: true, detail: 'Salve o que estiver aberto. As conversas ficam salvas e voltam como estavam.' },
          'Instalar e reabrir'
        );
        if (ok !== 'Instalar e reabrir') return;
        // instalador do Inno Setup: /SILENT mostra só o progresso; runcode reabre a IDE no fim
        const child = cp.spawn(file, ['/SILENT', '/SP-', '/SUPPRESSMSGBOXES', '/NORESTART', '/CLOSEAPPLICATIONS', '/MERGETASKS=runcode,!desktopicon'], { detached: true, stdio: 'ignore' });
        child.unref();
        setTimeout(() => vscode.commands.executeCommand('workbench.action.quit'), 1500);
        return;
      }
      if (process.platform === 'linux' && /\.tar\.gz$/i.test(dl.name)) {
        await this.installLinuxUpdate(latest, file);
        return;
      }
      throw new Error('a atualização automática ainda não existe para este sistema');
    } finally {
      this._updating = false;
    }
  }

  // Linux: o install.sh (o mesmo da instalação pelo terminal) troca a pasta do programa e a IDE
  // reabre. Pergunta antes de trocar: com os arquivos trocados a janela aberta não é confiável.
  async installLinuxUpdate(latest, file) {
    const ok = await vscode.window.showWarningMessage(
      `O Apotheosys ${latest.version} foi baixado. A IDE instala agora e abre de novo sozinha.`,
      { modal: true, detail: 'Salve o que estiver aberto. As conversas ficam salvas e voltam como estavam.' },
      'Instalar e reabrir'
    );
    if (ok !== 'Instalar e reabrir') return;
    const dest = path.resolve(vscode.env.appRoot, '..', '..');
    const r = await proc.run('bash', [path.join(this.context.extensionPath, 'install.sh')], {
      cwd: os.tmpdir(),
      timeoutMs: 600000,
      env: { ...process.env, APOTHEOSYS_DIR: dest, APOTHEOSYS_TARBALL: file, APOTHEOSYS_FROM_IDE: '1' },
    });
    if (r.code === 3) {
      const cmd = `sudo chown root:root '${dest}/chrome-sandbox' && sudo chmod 4755 '${dest}/chrome-sandbox'`;
      const pick = await vscode.window.showWarningMessage('Atualizado. Antes de fechar a IDE, rode o comando de permissão no terminal.', { modal: true, detail: cmd }, 'Copiar comando');
      if (pick) await vscode.env.clipboard.writeText(cmd);
      return;
    }
    if (r.code !== 0) throw new Error((r.err || r.out || 'o instalador falhou').trim().slice(-300));
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(VSCODE_|ELECTRON_)/.test(k)));
    cp.spawn('bash', ['-c', 'sleep 3; exec "$0"', path.join(dest, 'apotheosys')], { cwd: os.tmpdir(), env, detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => vscode.commands.executeCommand('workbench.action.quit'), 500);
  }

  // Avisa uma vez a cada apotheosys.spend.alertTokens processados na conversa: conversa longa
  // reprocessa o histórico a cada pedido e é o que mais come cota.
  checkSpendAlert() {
    const s = this.session;
    const limit = Number(config().get('spend.alertTokens', 20000000));
    if (!s || !s.spend || !(limit > 0)) return;
    const level = Math.floor(s.spend.tokens / limit);
    if (level < 1 || level <= (s.spendAlertLevel || 0)) return;
    s.spendAlertLevel = level;
    const perTurn = s.spend.turns ? Math.round(s.spend.tokens / s.spend.turns) : 0;
    const fmtM = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace('.', ',')} milhões` : `${Math.round(n / 1000)} mil`);
    this.post({
      type: 'note',
      text: `Esta conversa já processou ${fmtM(s.spend.tokens)} de tokens (uns ${fmtM(perTurn)} por pedido, porque cada pedido relê o histórico). Compactar a conversa ou abrir uma nova faz a cota durar bem mais.`,
    });
  }

  // amostras da previsão de cota sobrevivem a reiniciar a IDE (grava no máximo a cada 60 s)
  saveForecastSoon() {
    const root = this.parent || this;
    if (root.forecastSaveTimer || !root.context) return;
    root.forecastSaveTimer = setTimeout(() => {
      root.forecastSaveTimer = null;
      try {
        root.context.globalState.update('apotheosys.quotaForecast', root.quotaForecast.dump());
      } catch {}
    }, 60000);
    if (root.forecastSaveTimer.unref) root.forecastSaveTimer.unref();
  }

  // Roteador que aprende (modo unificado): turno que terminou sem erro conta como acerto da IA
  // naquela tier; erro ou o usuário desfazer o turno conta como falha (ver router-learning.js).
  learnFromTurn(msg) {
    const route = this.turnRoute;
    this.turnRoute = null;
    const root = this.parent || this;
    if (!route || !root.routerStats || msg.stopReason === 'cancelled') return;
    const ok = msg.stopReason !== 'error' && msg.stopReason !== 'refusal';
    root.routerStats.record(route.tier, route.engine, ok);
    // o próximo sinal (verificação falhou, usuário reclamou) ainda pode virar este turno em falha
    root.lastRoute = ok ? route : null;
    if (msg.checkpoint && msg.checkpoint.id) {
      if (!root.routeByCheckpoint) root.routeByCheckpoint = new Map();
      root.routeByCheckpoint.set(msg.checkpoint.id, route);
      if (root.routeByCheckpoint.size > 30) root.routeByCheckpoint.delete(root.routeByCheckpoint.keys().next().value);
    }
    this.saveRouterStats();
  }

  // o turno anterior "deu certo" (sem erro), mas a verificação falhou ou o usuário reclamou em
  // seguida: troca o acerto por falha, uma vez só
  amendLastRoute(why) {
    const root = this.parent || this;
    const route = root.lastRoute;
    if (!route || !root.routerStats) return false;
    root.lastRoute = null;
    root.routerStats.amendLast(route.tier, route.engine, false);
    this.output.appendLine(`[roteador] ${route.engine} na faixa ${route.tier} conta como falha: ${why}`);
    this.saveRouterStats();
    return true;
  }

  noteRedoComplaint(text) {
    if (REDO_COMPLAINT.test(String(text || '').slice(0, 300))) this.amendLastRoute('o usuário reclamou do resultado');
  }

  learnFromUndo(checkpointId) {
    const root = this.parent || this;
    const route = root.routeByCheckpoint && root.routeByCheckpoint.get(checkpointId);
    if (!route || !root.routerStats) return;
    root.routeByCheckpoint.delete(checkpointId);
    root.routerStats.record(route.tier, route.engine, false);
    this.saveRouterStats();
  }

  saveRouterStats() {
    const root = this.parent || this;
    try {
      if (root.context) root.context.globalState.update('apotheosys.routerStats', root.routerStats.dump());
    } catch {}
  }

  scheduleAgyProbe() {
    if (this.parent || config().get('gemini.probeOnUpdate', true) === false) return;
    const t = setTimeout(async () => {
      try {
        await this.ensureProviders();
        if (!this.connected('gemini')) return;
        await checkAgyOnUpdate({
          exe: PROVIDERS.gemini.exe(config()),
          state: this.context.globalState,
          bridge: path.join(this.context.extensionPath, 'mcp', 'gemini-agy.mjs'),
          log: (s) => this.output.appendLine(s),
          warn: (s) => vscode.window.showWarningMessage(s),
        });
      } catch (e) {
        this.output.appendLine(`[agy] conferência de permissões falhou: ${e.message}`);
      }
    }, 45000);
    if (t.unref) t.unref();
    this.disposables.push({ dispose: () => clearTimeout(t) });
  }

  async postWorktrees() {
    if (!hasProjectWorkspace()) {
      this.post({ type: 'worktrees', items: [] });
      return;
    }
    try {
      const list = await this.worktreeManager().list();
      const items = list.map((w) => ({
        id: w.id,
        name: w.name,
        branch: w.branch,
        path: w.dir,
        files: w.filesChanged,
        stat: w.stat,
      }));
      this.post({ type: 'worktrees', items });
    } catch {
      this.post({ type: 'worktrees', items: [] });
    }
  }

  openTurnReview(id, selected) {
    const cwd = workspaceCwd();
    if (!id) {
      id = [...(this.session?.events || [])].reverse().find(event => event.checkpoint?.id &&
        this.checkpoints.review(event.checkpoint.id, cwd).ok)?.checkpoint.id;
      id ||= this.checkpoints.list(cwd).find(item => item.finalized && (item.changedCount || item.reviewCount))?.id;
    }
    if (!id) {
      vscode.window.showInformationMessage('Nenhum turno com alterações disponível neste projeto.');
      return;
    }
    const owner = this.parent || this;
    owner.turnReview ||= new TurnReviewPanel(this.context, this.checkpoints);
    owner.turnReview.show(cwd, id, selected, (checkpoint, file, textOnly) => this.openTurnDiff(checkpoint, file, textOnly));
  }

  async openTurnDiff(id, rel, textOnly = false) {
    if (!id || !rel) return;
    const cwd = workspaceCwd();
    const revision = this.checkpoints.review(id, cwd, rel);
    if (!revision.ok) {
      this.post({ type: 'note', text: `Não consegui abrir ${rel}: ${revision.error}` });
      return;
    }
    if ((!textOnly && formatFor(rel)) || !canDiff(rel, revision)) {
      this.openTurnReview(id, rel);
      return;
    }
    const resource = { path: '/' + rel.replace(/\\/g, '/'), query: new URLSearchParams({ id, rel }).toString() };
    const before = vscode.Uri.from({ ...resource, scheme: BEFORE_SCHEME });
    const after = revision.after.current && revision.current
      ? vscode.Uri.file(revision.current) : vscode.Uri.from({ ...resource, scheme: AFTER_SCHEME });
    const label = revision.after.current ? 'antes ↔ atual no disco' : 'antes ↔ fim do turno';
    await vscode.commands.executeCommand('vscode.diff', before, after, `${path.basename(rel)} (${label})`);
  }

  async handleWorktreeAction(action, id) {
    const wid = String(id || '').trim();
    if (!wid) return;
    const wm = this.worktreeManager();
    if (action === 'diff') {
      const r = await wm.diff(wid);
      if (!r.ok) {
        this.post({ type: 'note', text: `Não consegui abrir o diff do worktree: ${r.error}` });
        return;
      }
      const content = [r.stat, r.patch].filter(Boolean).join('\n\n') || 'Sem alterações neste worktree.';
      const doc = await vscode.workspace.openTextDocument({ content, language: 'diff' });
      await vscode.window.showTextDocument(doc, { preview: true });
      return;
    }
    if (action === 'apply') {
      const r = await wm.apply(wid);
      if (r.ok) {
        this.post({
          type: 'note',
          text: r.applied ? `Alterações do worktree ${r.branch || wid} aplicadas na branch atual.${r.warning ? ' Limpeza pendente: ' + r.warning : ''}` : `Worktree ${r.branch || wid} não tinha alterações e foi removido.`,
        });
      } else {
        this.post({ type: 'note', text: `Não consegui aplicar o worktree ${r.branch || wid}: ${r.error}${r.conflict ? ' O diff continua disponível na lista de worktrees.' : ''}` });
      }
      await this.postWorktrees();
      return;
    }
    if (action === 'discard') {
      const r = await wm.discard(wid);
      this.post({ type: 'note', text: r.ok ? `Worktree ${wid} descartado.` : `Não consegui descartar o worktree: ${r.error}` });
      await this.postWorktrees();
    }
  }

  maxContextChars() {
    if (this.lastUsageCtx && this.lastUsageCtx.size) return Math.round(this.lastUsageCtx.size * 3.5);
    if (this.engine && this.engine.ctxSize) return Math.round(this.engine.ctxSize * 3.5);
    const kind = this.orchestrator.split(':')[0];
    if (kind === 'gemini') return 1600000;
    return 600000;
  }

  estimateContextChars() {
    if (this.lastUsageCtx && this.lastUsageCtx.used) return Math.round(this.lastUsageCtx.used * 3.5);
    const transcriptChars = this.transcript.reduce((sum, t) => sum + String(t.text || '').length, 0);
    const handoffChars = this.handoff && this.handoff.summary ? this.handoff.summary.length : 0;
    return this.lastSystemPromptLen + transcriptChars + handoffChars;
  }

  subagentsMsg() {
    return { type: 'update', update: { sessionUpdate: 'subagents_status', list: this.agySubs } };
  }

  // /context: o que está ocupando o contexto agora (estimativa de ~4 caracteres por token)
  contextReport() {
    const c = config();
    const tk = (chars) => Math.round((chars || 0) / 4);
    const fmtK = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1).replace('.', ',')} mil` : String(n));
    const used = this.lastUsageCtx && this.lastUsageCtx.used;
    const size = this.lastUsageCtx && this.lastUsageCtx.size;
    const trChars = this.transcript.reduce((sum, t) => sum + String(t.text || '').length, 0);
    const handoff = this.handoff && this.handoff.summary ? this.handoff.summary.length : 0;
    let rules = 0;
    try {
      rules = String(this.rulesNote() || '').length;
    } catch {}
    const kind = this.orchestrator.split(':')[0];
    const lean = c.get('tools.lean', true) !== false;
    const tools =
      kind === 'claude'
        ? 'carregadas sob demanda (o Claude busca a ferramenta quando precisa)'
        : kind === 'unified'
          ? `Claude sob demanda; Gemini e GPT ${lean ? 'no modo enxuto (as mais usadas + *_outras)' : 'com todas'}`
          : lean
            ? 'modo enxuto: as mais usadas + ide_outras, browser_outras e apotheosys_outras'
            : 'todas as ferramentas em toda sessão';
    const lines = [
      `Contexto agora: ${this.contextPercent()}%${used ? ` (${fmtK(used)} de ${fmtK(size)} tokens no último pedido)` : ''} · ${this.orchestratorName()}`,
      '',
      'O que vai em todo pedido (estimativa):',
      `- Prompt do orquestrador: ~${fmtK(tk(this.lastSystemPromptLen))} tokens`,
      `- Histórico: ${this.transcript.length} mensagens, ~${fmtK(tk(trChars))} tokens${handoff ? `, mais o resumo da última compactação (~${fmtK(tk(handoff))})` : ''}`,
      `- Regras ativas: ~${fmtK(tk(rules))} tokens`,
      `- Memórias já enviadas nesta conversa: ${this.sentMemoryIds ? this.sentMemoryIds.size : 0} (cada uma entra uma vez, curta)`,
      (() => {
        const led = this.ledger();
        if (!led) return '- Livro da conversa: desligado ou ainda vazio';
        const st = led.stateText();
        return `- Livro da conversa: ${led.count()} entradas no disco (fora do contexto; a IA busca quando precisa), Estado vivo ~${fmtK(tk(st.length))} tokens`;
      })(),
      (() => {
        const r = this.rotateConfig();
        if (!r.enabled) return '- Sessão rotativa: desligada';
        const s = (this.context && this.context.globalState.get('apotheosys.rotation', null)) || null;
        const tot = s && s.count ? `; ${s.count} ${s.count === 1 ? 'renovação' : 'renovações'} até agora, ~${fmtK(s.saved)} tokens a menos no primeiro pedido depois de cada uma` : '';
        return `- Sessão rotativa: renova depois de ${r.idleMinutes} min sem uso ou acima de ~${fmtK(r.maxTokens)} tokens${tot}`;
      })(),
      `- Ferramentas: ${tools}`,
      `- Guarda de leitura do Claude: ${c.get('guard.enabled', false) === true ? 'ligado' : 'desligado'}`,
      '',
      'Para liberar espaço: /compact <o que preservar>. A auditoria detalhada do último pedido fica no medidor de contexto, ao lado do campo de mensagem.',
    ];
    return lines.join('\n');
  }

  contextPercent() {
    const chars = this.estimateContextChars();
    const maxChars = this.maxContextChars();
    return this.lastUsageCtx && this.lastUsageCtx.size
      ? Math.min(100, Math.round((this.lastUsageCtx.used / this.lastUsageCtx.size) * 100))
      : maxChars
        ? Math.min(100, Math.round((chars / maxChars) * 100))
        : 0;
  }

  autoCompactConfig() {
    const c = config();
    return {
      enabled: c.get('compact.auto', true) !== false,
      idleMinutes: Math.max(1, Math.min(240, Number(c.get('compact.idleMinutes', 10)) || 10)),
      threshold: Math.max(10, Math.min(95, Number(c.get('compact.threshold', 50)) || 50)),
      ...compactLimits(c),
    };
  }

  clearIdleCompact() {
    if (this.idleCompactTimer) {
      clearTimeout(this.idleCompactTimer);
      this.idleCompactTimer = null;
    }
  }

  // ---------- sessão rotativa ----------
  // Em vez de arrastar o histórico inteiro (cada pedido relê tudo) ou pagar um resumo, o Apotheosys
  // renova a sessão da IA e a próxima mensagem leva o pacote do Livro (Estado vivo, resumos, busca
  // pelo pedido atual e a última troca). Renova quando o usuário fica fora além do cache da IA
  // (o próximo pedido pagaria o histórico inteiro de novo) ou quando o contexto passa do teto.
  rotateConfig() {
    const c = config();
    return {
      enabled: c.get('rotate.enabled', true) !== false && c.get('livro.enabled', true) !== false,
      idleMinutes: Math.max(1, Math.min(240, Number(c.get('rotate.idleMinutes', 10)) || 10)),
      maxTokens: Math.max(20000, Number(c.get('rotate.maxTokens', 80000)) || 80000),
      minTokens: Math.max(5000, Number(c.get('rotate.minTokens', 20000)) || 20000),
    };
  }

  rotationReady() {
    if (!this.rotateConfig().enabled || (this.parent && this.singlePerProjectEnabled())) return false;
    if (this.session && this.session.noRotate) return false;
    const led = this.ledger();
    try {
      return !!(led && led.count() > 0);
    } catch {
      return false;
    }
  }

  contextTokens() {
    return this.lastUsageCtx && this.lastUsageCtx.used ? this.lastUsageCtx.used : Math.round(this.estimateContextChars() / 3.5);
  }

  async rotateSession(o) {
    if (this.compacting || this.engineBusy()) return;
    const run = async () => {
      this.clearIdleCompact();
      this.clearPostTurnCompact();
      // espera o Estado vivo do último pedido (até 20 s), para o pacote não sair atrasado. Se o
      // usuário mandar algo nesse meio tempo, a renovação cede a vez (fica para depois do pedido)
      this.compactBackground = true;
      this.compactPhase = 'summary';
      this.compactAbandoned = false;
      await this.ledgerSettled(20000);
      this.compactBackground = false;
      this.compactPhase = 'apply';
      if (this.compactAbandoned || this.engineBusy()) {
        this.output.appendLine('[renovar] adiada: chegou um pedido novo');
        return;
      }
      const before = this.contextTokens();
      // a sessão de agora fica anotada: se a IA se perder depois da renovação, /voltar-sessao a retoma
      const kind = this.engine && this.engine.kind;
      const sid = this.engine && this.engine.sessionId;
      this.rotatedFrom = sid ? { kind, sessionId: sid, transcript: this.transcript.slice(), at: Date.now(), lastN: this.ledgerCount() } : null;
      const intro =
        o.reason === 'idle'
          ? `a sessão foi renovada pelo Apotheosys porque o usuário ficou ${o.idleMinutes} min fora (o histórico inteiro seria relido do zero)`
          : 'a sessão foi renovada pelo Apotheosys porque o contexto ficou grande e cada pedido relia tudo';
      this.handoff = { intro, rotate: true };
      // a última troca fica no transcript para o caso de o Livro não estar disponível na hora
      this.transcript = this.transcript.slice(-4);
      this.lastUsageCtx = null;
      this.turnsSinceCompact = 0;
      this.unifiedFailover = false;
      this.rotationPending = { before, at: Date.now() };
      this.output.appendLine(`[renovar] ${o.reason}: contexto ~${Math.round(before / 1000)}k tokens; próximo pedido segue com o pacote do Livro`);
      if (this.engine) await this.start(null, true);
      this.saveSession();
      this.postContextStats();
      this.post({
        type: 'note',
        text: `Sessão renovada: o próximo pedido começa do Livro da conversa (Estado vivo e últimas trocas) em vez de reler ~${Math.round(before / 1000)} mil tokens de histórico.${this.rotatedFrom ? ' Se a IA se perder, /voltar-sessao retoma a sessão anterior com o histórico completo.' : ''}`,
      });
    };
    this.compacting = run();
    try {
      await this.compacting;
    } finally {
      this.compacting = null;
      this.compactBackground = false;
      this.compactPhase = null;
    }
  }

  ledgerCount() {
    try {
      const led = this.ledger();
      return led ? led.count() : 0;
    } catch {
      return 0;
    }
  }

  // /voltar-sessao: desfaz a última renovação. Retoma a sessão anterior da IA (histórico completo) e
  // conta a ela o que foi conversado depois; a renovação automática fica desligada nesta conversa.
  async undoRotation() {
    const note = (text) => this.post({ type: 'note', text });
    const prev = this.rotatedFrom;
    if (!prev) return note('Não há renovação de sessão para desfazer nesta conversa.');
    if (this.engineBusy() || this.compacting) return note('Aguarde o pedido atual terminar para voltar à sessão anterior.');
    if (this.engine && this.engine.kind !== prev.kind) return note('A IA que orquestra mudou desde a renovação; não dá para voltar àquela sessão.');
    let summary = '';
    try {
      const led = this.ledger();
      const after = led ? led.entries().filter((e) => e.n > (prev.lastN || 0)) : [];
      summary = after.map((e) => `Usuário: ${e.user.slice(0, 1500)}\nVocê: ${String(e.answer || '').slice(0, 2500)}`).join('\n\n');
    } catch {}
    this.rotatedFrom = null;
    this.rotationPending = null;
    this.transcript = prev.transcript;
    if (this.session) this.session.noRotate = true;
    this.silentDepth++;
    try {
      await this.start({ sessionId: prev.sessionId, resumed: true }, true);
      this.resumedFrom = prev.sessionId;
    } catch (e) {
      note(`Não deu para retomar a sessão anterior: ${e.message}`);
      return;
    } finally {
      this.silentDepth = Math.max(0, this.silentDepth - 1);
    }
    this.handoff = summary ? { intro: 'o usuário desfez uma renovação de sessão e você voltou para a sessão anterior. Isto foi conversado depois dela', summary } : null;
    this.saveSession();
    this.postContextStats();
    note('Voltei para a sessão anterior, com o histórico completo. A renovação automática ficou desligada nesta conversa.');
  }

  // primeiro pedido depois de renovar: quanto contexto ele deixou de reler
  noteRotationResult() {
    const p = this.rotationPending;
    if (!p || !this.lastUsageCtx || !this.lastUsageCtx.used) return;
    this.rotationPending = null;
    const saved = Math.max(0, p.before - this.lastUsageCtx.used);
    const gs = this.context && this.context.globalState;
    if (!gs) return;
    const st = gs.get('apotheosys.rotation', null) || { count: 0, saved: 0, since: Date.now() };
    st.count++;
    st.saved += saved;
    gs.update('apotheosys.rotation', st);
  }

  scheduleIdleCompact() {
    this.clearIdleCompact();
    const cfg = this.autoCompactConfig();
    const rot = this.rotateConfig();
    if ((!cfg.enabled && !rot.enabled) || (this.parent && this.singlePerProjectEnabled())) return;
    const minutes = rot.enabled ? rot.idleMinutes : cfg.idleMinutes;
    this.idleCompactTimer = setTimeout(() => {
      this.idleCompactTimer = null;
      this.tryIdleCompact().catch((e) => this.output.appendLine(`[compactar] automático falhou: ${e.message}`));
    }, minutes * 60000);
  }

  clearPostTurnCompact() {
    if (this.postTurnCompactTimer) {
      clearTimeout(this.postTurnCompactTimer);
      this.postTurnCompactTimer = null;
    }
  }

  // Compactação logo depois do turno, sem esperar o usuário ficar ausente:
  // - depois de um failover a reserva começa do resumo e a conversa tende a crescer muito
  //   (cada pedido reprocessa o histórico todo), então compacta cedo;
  // - em qualquer IA, quando o contexto passa de compact.hardPercent ou compact.maxChars.
  postTurnCompactReason() {
    const cfg = this.autoCompactConfig();
    if (this.rotationReady() && this.contextTokens() >= this.rotateConfig().maxTokens) return { reason: 'rotate', percent: this.contextPercent() };
    if (!cfg.enabled || this.transcript.length < 8) return null;
    const percent = this.contextPercent();
    const failoverActive = !!(this.fallback && this.orchestrator !== this.preferred) || !!this.unifiedFailover;
    const chars = this.estimateContextChars();
    if (
      failoverActive &&
      cfg.failoverTurns > 0 &&
      (this.turnsSinceCompact >= cfg.failoverTurns || percent >= cfg.failoverPercent || chars >= cfg.failoverChars)
    ) {
      return { reason: 'failover', percent };
    }
    // teto absoluto: em janelas enormes (Gemini, 1M) o percentual demora a subir, mas cada pedido
    // já reprocessa centenas de milhares de tokens
    if (percent >= Math.max(cfg.hardPercent, cfg.threshold) || chars >= cfg.maxChars) return { reason: 'limit', percent };
    // o histórico guarda 60 mensagens e cortaria o começo sem resumo: compacta antes de chegar lá
    if (this.transcript.length >= 56) return { reason: 'limit', percent };
    return null;
  }

  engineIdleForCompact() {
    if (this.session && this.session.paused) return false;
    const po = this.projectOrchestrator;
    return !(
      this.engineBusy() ||
      this.swapDepth ||
      this.queue.length ||
      this.permissions.size ||
      this.pendingVerifyFix ||
      this.pendingSteer ||
      this.agySubs.some((x) => x.status === 'running') ||
      // agentes em segundo plano do Claude Code morrem junto com a sessão: renovar ou compactar
      // enquanto um deles roda jogaria fora o trabalho dele
      this.ownAgents().some((a) => a.background && a.status === 'running') ||
      (po && !this.parent && (po.activeItem || po.queue.length))
    );
  }

  schedulePostTurnCompact() {
    this.clearPostTurnCompact();
    if (this.parent && this.singlePerProjectEnabled()) return;
    if (!this.postTurnCompactReason()) return;
    this.postTurnCompactTimer = setTimeout(() => {
      this.postTurnCompactTimer = null;
      this.tryPostTurnCompact().catch((e) => this.output.appendLine(`[compactar] pós-turno falhou: ${e.message}`));
    }, 1500);
    if (this.postTurnCompactTimer.unref) this.postTurnCompactTimer.unref();
  }

  async tryPostTurnCompact() {
    if (!this.engine || this.compacting || !this.engineIdleForCompact()) return;
    const why = this.postTurnCompactReason();
    if (!why) return;
    // com o Livro, renovar sai mais barato que resumir (o Estado vivo já está pronto)
    if (this.rotationReady()) return this.rotateSession({ reason: why.reason });
    await this.compactConversation({ auto: true, background: true, reason: why.reason, percent: why.percent });
  }

  async tryIdleCompact() {
    const cfg = this.autoCompactConfig();
    const rot = this.rotateConfig();
    if ((!cfg.enabled && !rot.enabled) || !this.engine || this.compacting) return;
    if (!this.engineIdleForCompact()) {
      this.scheduleIdleCompact();
      return;
    }
    if (this.rotationReady()) {
      if (this.contextTokens() >= rot.minTokens) await this.rotateSession({ reason: 'idle', idleMinutes: rot.idleMinutes });
      return;
    }
    if (!cfg.enabled) return;
    if (this.transcript.length < 4) return;
    const percent = this.contextPercent();
    if (percent < cfg.threshold) return;
    await this.compactConversation({ auto: true, percent, idleMinutes: cfg.idleMinutes });
  }

  postContextStats() {
    const chars = this.estimateContextChars();
    const maxChars = this.maxContextChars();
    const percent = this.contextPercent();
    const audit = this.turnAudit || { rules: [], memories: [], skills: [], summary: '' };
    this.post({
      type: 'contextStats',
      chars,
      maxChars,
      percent,
      rules: audit.rules || [],
      memories: audit.memories || [],
      skills: audit.skills || [],
      turnAudit: audit,
    });
  }

  async compactConversation(opts) {
    if (this.compacting) return this.compacting;
    const o = opts || {};
    this.compactBackground = !!o.background;
    this.compactAbandoned = false;
    this.compactPhase = 'summary';
    this.compacting = this.compactInner(o);
    try {
      return await this.compacting;
    } finally {
      this.compacting = null;
      this.compactBackground = false;
      this.compactPhase = null;
    }
  }

  async compactInner(o) {
    this.clearIdleCompact();
    this.clearPostTurnCompact();
    if (this.engineBusy()) {
      if (!o.auto) this.post({ type: 'note', text: 'Aguarde o turno atual terminar para compactar a conversa.' });
      return;
    }
    if (!this.transcript.length) {
      if (!o.auto) this.post({ type: 'note', text: 'A conversa ainda está vazia; nada para compactar.' });
      return;
    }
    const startNote = !o.auto
      ? 'Compactando a conversa…'
      : o.background
        ? o.reason === 'failover'
          ? `Compactando a conversa para ${this.orchestratorName()} não reprocessar o histórico inteiro a cada pedido…`
          : `O contexto ficou grande (${o.percent}% da janela). Compactando a conversa automaticamente…`
        : `Você ficou ${o.idleMinutes} min fora e o contexto chegou a ${o.percent}%. Compactando a conversa automaticamente…`;
    this.post({ type: 'note', text: startNote });
    const source = this.transcript;
    const sourceLen = source.length;
    const controller = new AbortController();
    this.compactAbort = controller;
    let summary = '';
    try {
      const exes = await this.quickAiExes();
      const signal = o.auto ? AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]) : controller.signal;
      const j = await quickAI(compactPrompt(source, o.focus), { ...exes, signal });
      if (j && typeof j === 'object') {
        const lines = [];
        if (j.resumo) lines.push(`Resumo: ${String(j.resumo).trim()}`);
        if (Array.isArray(j.decisoes) && j.decisoes.length) lines.push(`Decisões:\n${j.decisoes.map((d) => `- ${d}`).join('\n')}`);
        if (Array.isArray(j.arquivos) && j.arquivos.length) lines.push(`Arquivos:\n${j.arquivos.map((f) => `- ${f}`).join('\n')}`);
        if (Array.isArray(j.pendencias) && j.pendencias.length) lines.push(`Pendências:\n${j.pendencias.map((p) => `- ${p}`).join('\n')}`);
        summary = lines.join('\n\n').trim();
      }
    } catch (e) {
      if (!controller.signal.aborted) this.output.appendLine(`[compactar] IA rápida falhou, usando resumo local: ${e.message}`);
    } finally {
      if (this.compactAbort === controller) this.compactAbort = null;
    }
    // compactação de fundo cede a vez: se o usuário mandou algo enquanto o resumo era feito,
    // o turno já começou com a engine atual e trocar agora mataria esse turno
    if (o.background && (this.compactAbandoned || this.engineBusy() || this.transcript !== source || source.length !== sourceLen)) {
      this.output.appendLine('[compactar] adiada: chegou um pedido novo durante o resumo');
      return;
    }
    if (controller.signal.aborted) return;
    if (!summary) summary = deterministicCompact(source);
    this.compactPhase = 'apply';
    const why = !o.auto
      ? 'pelo usuário'
      : o.background
        ? o.reason === 'failover'
          ? 'automaticamente depois da troca de IA, para não reprocessar o histórico inteiro'
          : 'automaticamente porque o contexto ficou grande'
        : 'automaticamente enquanto o usuário estava ausente';
    this.handoff = {
      intro: `esta conversa foi compactada ${why}. Continue a partir do resumo estruturado abaixo sem perder decisões nem pendências`,
      summary,
    };
    this.transcript = [{ role: 'assistant', text: summary }];
    this.lastUsageCtx = null;
    this.turnsSinceCompact = 0;
    this.unifiedFailover = false;
    if (this.engine) await this.start(null, true);
    this.saveSession();
    this.postContextStats();
    const doneNote = !o.auto
      ? 'Conversa compactada. O próximo turno segue com o resumo estruturado e contexto renovado.'
      : o.background
        ? 'Conversa compactada automaticamente para economizar contexto. O próximo pedido segue com o resumo.'
        : 'Conversa compactada automaticamente. Ao voltar, o próximo turno segue com o resumo e contexto renovado.';
    this.post({ type: 'note', text: doneNote });
  }

  detectLearningCandidate(text) {
    const clean = String(text || '').trim();
    if (!clean || clean.startsWith('/') || clean.length < 12) return null;
    const isRule = LEARN_RULE_RE.test(clean);
    const isPref = LEARN_PREF_RE.test(clean);
    if (!isRule && !isPref) return null;
    const kind = isRule ? 'regra' : 'preferência';
    const sentences = clean.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
    const picked = sentences.find((s) => (isRule ? LEARN_RULE_RE.test(s) : LEARN_PREF_RE.test(s))) || clean;
    const candidate = picked.replace(/\s+/g, ' ').slice(0, 220).trim();
    if (candidate.length < 10) return null;
    const normCand = normalize(candidate);
    const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
    if (this.rules.list(kbCwd).some((r) => normalize(r.text) === normCand)) return null;
    if (this.memory.all(kbCwd).some((m) => normalize(m.text) === normCand)) return null;
    return { text: candidate, kind, tags: extractLearnTags(candidate, kind) };
  }

  async onMessage(m, senderWebview) {
    switch (m.type) {
      case 'refreshUsage':
        this.refreshUsage(!!m.force);
        break;
      case 'openSettings':
        this.postSettings();
        this.postKb();
        this.postToolsmith();
        break;
      case 'toolAction':
        await this.handleToolAction(m);
        break;
      case 'mcpAction':
        await this.handleMcpAction(m);
        break;
      case 'setSetting': {
        const key = String(m.key || '');
        const range = NUM_SETTINGS[key];
        if (!range && !BOOL_SETTINGS.has(key)) break;
        const val = range ? clampSetting(m.value, range) : !!m.value;
        await config().update(key, val, vscode.ConfigurationTarget.Global);
        if (key === 'verify.enabled') clearRepoMapCache(workspaceCwd());
        this.postSettings();
        break;
      }
      case 'kb':
        await this.kbAction(m);
        break;
      case 'openRules':
        this.openRules();
        break;
      case 'killSubagent':
        await this.killSubagent(m.id, false);
        break;
      case 'killAllSubagents':
        await this.killAllSubagents();
        break;
      case 'setAccess':
        await this.setAccess(m.patch || {});
        break;
      case 'addFolder':
        await this.addFolder();
        break;
      case 'removeFolder':
        await this.setAccess({ folders: this.access().folders.filter((f) => f !== m.folder) });
        break;
      case 'ready': {
        const hadOtherReady = this.readyWebviews.size > 0 && (!!this.engine || !!this.session);
        if (senderWebview) this.readyWebviews.add(senderWebview);
        this.webviewReady = true;
        if (hadOtherReady && senderWebview) {
          this.hydrateWebview(senderWebview);
          this.drainPendingUiAction();
          break;
        }
        this.postActiveFile();
        this.postProviders();
        this.postSubUsage();
        this.postSettings();
        this.postToolsmith();
        this.postQueue();
        this.postContextStats();
        this.postWorktrees().catch(() => {});
        const hubAct = this.pendingHubAction;
        this.pendingHubAction = null;
        if (hubAct) {
          await this.ensureProviders();
          if (hubAct.kind === 'openSession') {
            if (this.restoreSession(hubAct.id)) {
              if (!(this.parent && this.singlePerProjectEnabled())) await this.ensureStarted(true);
            } else {
              await this.onProvidersChanged();
            }
          } else if (hubAct.kind === 'newChat') {
            await this.newChat();
          } else if (hubAct.kind === 'prompt') {
            await this.onProvidersChanged();
            this.post({ type: 'userBubble', text: hubAct.text, attachments: [], label: null });
            await this.prompt(hubAct.text, false, null, []);
          }
          if (!this.usageInitialized) this.refreshUsage();
        } else if (this.parent && this.singlePerProjectEnabled()) {
          await this.ensureProviders();
          if (this.session && Array.isArray(this.session.events) && this.session.events.length && senderWebview) {
            this.hydrateWebview(senderWebview);
          } else {
            this.postSession();
            this.postLocal({ type: 'status', state: 'ready' });
            this.postLocal({ type: 'busy', busy: !!this.busy });
            this.postLocal({
              type: 'note',
              text: `${this.channelLabel} conectado ao orquestrador único do projeto "${path.basename(workspaceCwd())}".`,
            });
          }
          if (!this.usageInitialized) this.refreshUsage();
        } else if (this.engine) {
          this.postSession();
          if (this.session && Array.isArray(this.session.events) && this.session.events.length && senderWebview) {
            senderWebview.postMessage({ type: 'replay', events: this.session.events, live: !!this.busy, liveAgents: this.liveBackgroundAgents() });
          }
          if (this.agySubs.length && senderWebview) senderWebview.postMessage(this.subagentsMsg());
          this.post({ type: 'status', state: 'ready' });
          if (this.busy) this.post({ type: 'busy', busy: true });
          if (!this.usageInitialized) this.refreshUsage();
        } else {
          await this.ensureProviders();
          this.restoreLastOnOpen();
          await this.onProvidersChanged();
        }
        this.postRecent();
        this.postMentions();
        this.drainPendingUiAction();
        break;
      }
      case 'send': {
        // a tela achou que estava livre, mas a IA ainda está respondendo (aviso que se cruzou no
        // caminho): a mensagem vai para a fila visível em vez de entrar no meio da resposta, e o
        // balão que a tela já tinha desenhado sai (volta quando for a vez dela)
        const images = Array.isArray(m.images) ? m.images : [];
        const text = String(m.text || '').trim() || (images.length ? 'Veja a imagem.' : '');
        if (!text) break;
        if (this.busy) {
          this.queue.push(this.queuedRequest(text, m.attach, m.label, images));
          if (senderWebview) senderWebview.postMessage({ type: 'retractUser', text, ...(m.submission != null ? { submission: m.submission } : {}) });
          this.post({ type: 'busy', busy: true });
          this.postQueue();
          break;
        }
        const others = this.chatWebviews().filter((wv) => wv !== senderWebview);
        others.forEach((wv) => wv.postMessage({ type: 'userBubble', text, attachments: images, label: m.label || null }));
        await this.prompt(text, m.attach, m.label, images);
        break;
      }
      case 'enqueue': {
        const text = String(m.text || '').trim();
        const atts = Array.isArray(m.attachments) ? m.attachments : [];
        if (!text && !atts.length) break;
        const item = this.queuedRequest(text || 'Veja a imagem.', m.attach, m.label, atts);
        if (this.busy) {
          this.queue.push(item);
          this.postQueue();
        } else {
          this.postQueue();
          this.post({ type: 'userBubble', text: item.text, attachments: item.attachments, label: item.label });
          await this.prompt(item.text, item.attach, item.label, item.attachments, { editorBlocks: item.editorBlocks });
        }
        break;
      }
      case 'queueRemove': {
        const idx = m.id ? this.queue.findIndex((item) => item.id === m.id) : Number(m.index);
        if (Number.isInteger(idx) && idx >= 0 && idx < this.queue.length) {
          this.queue.splice(idx, 1);
        }
        this.postQueue();
        break;
      }
      case 'steer': {
        const idx = m.index;
        let matchIdx = -1;
        if (m.id) {
          matchIdx = this.queue.findIndex((item) => item.id === m.id);
          if (matchIdx < 0) {
            this.postQueue();
            break;
          }
        } else if (Number.isInteger(idx) && idx >= 0 && idx < this.queue.length) {
          matchIdx = idx;
        } else {
          const fallbackText = String(m.text || '').trim();
          if (fallbackText) matchIdx = this.queue.findIndex((q) => q.text === fallbackText);
        }
        let item = null;
        if (matchIdx >= 0) {
          item = this.queue.splice(matchIdx, 1)[0];
          this.postQueue();
        } else {
          const text = String(m.text || '').trim();
          if (!text) break;
          item = {
            text,
            attachments: Array.isArray(m.attachments) ? m.attachments : [],
            attach: !!m.attach,
            label: m.label || null,
          };
        }
        if (this.busy) {
          this.pendingSteer = item;
          this.post({ type: 'note', text: 'Redirecionando o turno atual com a nova instrução…' });
          this.cancel();
        } else {
          this.post({ type: 'userBubble', text: item.text, attachments: item.attachments || [], label: item.label || null });
          await this.prompt(item.text, !!item.attach, item.label || null, item.attachments || [], { editorBlocks: item.editorBlocks });
        }
        break;
      }
      case 'undoTurn': {
        const id = String(m.id || '').trim();
        if (!id) break;
        if (this.busy) {
          this.post({ type: 'undoResult', id, ok: false, message: 'Aguarde o turno atual terminar antes de desfazer.' });
          break;
        }
        try {
          const r = await this.checkpoints.undo(id, workspaceCwd());
          if (r.ok) this.learnFromUndo(id);
          const parts = [];
          if (r.restored && r.restored.length) parts.push(`${r.restored.length} restaurado(s)`);
          if (r.removed && r.removed.length) parts.push(`${r.removed.length} removido(s)`);
          const message = r.ok
            ? parts.length
              ? `Turno desfeito: ${parts.join(', ')}.`
              : 'Turno desfeito.'
            : `Não foi possível desfazer tudo: ${(r.errors || []).join('; ') || 'erro desconhecido'}`;
          this.post({ type: 'undoResult', id, ok: !!r.ok, message });
        } catch (e) {
          this.post({ type: 'undoResult', id, ok: false, message: e.message });
        }
        break;
      }
      case 'fileDiff':
        await this.openTurnDiff(String(m.id || ''), String(m.path || ''));
        break;
      case 'reviewChanges':
        this.openTurnReview(String(m.id || ''));
        break;
      case 'undoFile': {
        const id = String(m.id || '').trim();
        const rel = String(m.path || '');
        if (!id || !rel) break;
        if (this.busy) {
          this.post({ type: 'undoFileResult', id, path: rel, ok: false, message: 'Aguarde o turno atual terminar antes de desfazer.' });
          break;
        }
        try {
          const r = await this.checkpoints.undo(id, workspaceCwd(), [rel]);
          this.post({ type: 'undoFileResult', id, path: rel, ok: !!r.ok, message: r.ok ? `Desfeito: ${rel}` : (r.errors || []).join('; ') });
        } catch (e) {
          this.post({ type: 'undoFileResult', id, path: rel, ok: false, message: e.message });
        }
        break;
      }
      case 'worktreeAction':
        await this.handleWorktreeAction(m.action, m.id);
        break;
      case 'compact':
        await this.compactConversation();
        break;
      case 'acceptLearning': {
        const id = m.id;
        const text = String(m.text || '').trim();
        if (!text) {
          this.post({ type: 'learningResult', id, ok: false, message: 'Texto vazio.' });
          break;
        }
        const hasProj = hasProjectWorkspace();
        const kbCwd = hasProj ? workspaceCwd() : null;
        const scope = hasProj ? 'project' : 'global';
        const tags = Array.isArray(m.tags) ? m.tags : [];
        try {
          if (m.mode === 'rule') {
            const r = this.rules.add(kbCwd, { text, scope, original: text, source: 'usuario' });
            this.post({
              type: 'learningResult',
              id,
              ok: true,
              message: r.duplicate ? `Essa regra já existe: ${r.text}` : `Regra salva (${scope === 'project' ? 'deste projeto' : 'global'}): ${r.text}`,
            });
          } else {
            const saved = this.memory.save(kbCwd, {
              text,
              tags,
              context: 'Aprendido a partir de correção ou preferência do usuário',
              scope,
              source: 'usuario',
              type: 'preferencia',
            });
            this.post({
              type: 'learningResult',
              id,
              ok: true,
              message: saved.merged ? 'Memória atualizada com essa preferência.' : `Salvo na memória (${scope === 'project' ? 'deste projeto' : 'global'}): ${text}`,
            });
          }
          this.postKb();
        } catch (e) {
          this.post({ type: 'learningResult', id, ok: false, message: e.message || 'Não foi possível salvar.' });
        }
        break;
      }
      case 'command':
        await this.runCommand(m.name, m.arg);
        break;
      case 'export':
        await this.exportSession();
        break;
      case 'openSession':
        if (this.restoreSession(m.id) && !this.engine && !(this.parent && this.singlePerProjectEnabled())) await this.ensureStarted();
        break;
      case 'cancel':
        this.pendingSteer = null;
        this.pendingVerifyFix = null;
        this.verifyCycle = 0;
        this.cancel();
        break;
      case 'pause':
        this.pauseExecution();
        break;
      case 'resumePaused':
        await this.resumePausedExecution();
        break;
      case 'permission':
        this.answerPermission(m.reqId, m.optionId);
        break;
      case 'setConfig':
        await this.setConfig(m.configId, m.value);
        break;
      case 'setModelPolicy':
        await this.setModelPolicy(m.actions || m.action || {});
        break;
      case 'refreshModelCatalog':
        await this.refreshProviders();
        this.postSession();
        break;
      case 'newChat':
        await this.newChat();
        break;
      case 'diagnostics':
        return vscode.commands.executeCommand('apotheosys.diagnostics');
      case 'clientError':
        this.output.appendLine(`[chat] ${String(m.text || '').slice(0, 2000)}`);
        break;
      case 'restart':
        await this.restart();
        break;
      case 'refreshUsageNow':
        return this.refreshUsageNow();
      case 'manageAccounts':
        if (m.provider) this.manageAccounts(m.provider);
        break;
      case 'login':
        if (m.provider) this.login(m.provider);
        else this.login(this.orchestrator.split(':')[0]);
        break;
      case 'toggleProvider':
        await this.setProviderEnabled(m.provider, !!m.on);
        break;
      case 'logout':
        await this.logout(m.provider);
        break;
      case 'install':
        this.install(m.provider);
        break;
      case 'refreshProviders':
        await this.refreshProviders();
        await this.onProvidersChanged();
        break;
      case 'history':
        await this.pickHistory();
        break;
      case 'openLink':
        await this.openLink(m.href, m.line);
        break;
      case 'copy':
        await vscode.env.clipboard.writeText(String(m.text || ''));
        break;
    }
  }

  ensureStarted(keepUi) {
    if (this.engine) return Promise.resolve();
    if (!this.starting) {
      const p = (this.pendingResume ? this.startFromPending() : this.start(null, !!keepUi)).finally(() => {
        if (this.starting === p) this.starting = null;
      });
      this.starting = p;
    }
    return this.starting;
  }

  access() {
    const c = config();
    const level = c.get('access.level', 'auto');
    const wholeComputer = !!c.get('access.wholeComputer', false);
    const folders = (c.get('access.folders', []) || []).filter(Boolean);
    return {
      level: ACCESS_MODES[level] ? level : 'auto',
      wholeComputer,
      folders,
      dirs: wholeComputer ? driveRoots() : folders,
      admin: !!c.get('access.admin', false),
      web: c.get('access.web', true) !== false,
      chatCredentials: c.get('security.allowChatCredentials', false) === true,
      isAdmin: !!this.isAdmin,
    };
  }

  effectiveBridgeAccess() {
    const a = this.access();
    if (vscode.workspace.isTrusted === false || this.autonomy === 'planejar') {
      return { level: 'plan', dirs: [] };
    }
    return { level: a.level, dirs: a.dirs };
  }

  effectiveAccessLevel() {
    return this.effectiveBridgeAccess().level;
  }

  async ensureIdeBridge() {
    if (this.ideBridgeInfo) return this.ideBridgeInfo;
    if (!this.ideBridgeReady) {
      this.ideBridgeReady = this.ideBridge
        .start()
        .then((info) => {
          this.ideBridgeInfo = info;
          return info;
        })
        .catch((err) => {
          this.ideBridgeReady = null;
          throw err;
        });
    }
    return this.ideBridgeReady;
  }

  permissionModeFor(kind) {
    if (this.autonomy === 'planejar' || vscode.workspace.isTrusted === false) return 'plan';
    return ACCESS_MODES[this.access().level][kind];
  }

  automationConfig() {
    const c = config();
    return {
      routingSmart: c.get('routing.smart', true) !== false,
      verifyEnabled: c.get('verify.enabled', true) !== false,
      verifyMaxCycles: Math.max(1, Math.min(5, Number(c.get('verify.maxCycles', 2)) || 2)),
      checkpointsEnabled: c.get('checkpoints.enabled', true) !== false,
      compactAuto: c.get('compact.auto', true) !== false,
      compactIdleMinutes: Math.max(1, Math.min(240, Number(c.get('compact.idleMinutes', 10)) || 10)),
      compactThreshold: Math.max(10, Math.min(95, Number(c.get('compact.threshold', 50)) || 50)),
      // os limites finos da compactação, o alerta de gasto, a conferência do agy e o aviso de versão
      compactHardPercent: clampSetting(c.get('compact.hardPercent', 75), NUM_SETTINGS['compact.hardPercent']),
      compactFailoverTurns: clampSetting(c.get('compact.failoverTurns', 10), NUM_SETTINGS['compact.failoverTurns']),
      compactFailoverPercent: clampSetting(c.get('compact.failoverPercent', 25), NUM_SETTINGS['compact.failoverPercent']),
      compactMaxChars: clampSetting(c.get('compact.maxChars', 600000), NUM_SETTINGS['compact.maxChars']),
      spendAlertTokens: clampSetting(c.get('spend.alertTokens', 20000000), NUM_SETTINGS['spend.alertTokens']),
      probeOnUpdate: c.get('gemini.probeOnUpdate', true) !== false,
      updatesCheck: c.get('updates.check', true) !== false,
    };
  }

  postSettings() {
    this.post({
      type: 'settings',
      access: this.access(),
      limits: { ...this.limitsConfig(), ...this.subLimits() },
      automation: this.automationConfig(),
    });
  }

  postToolsmith() {
    const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
    this.post({
      type: 'toolsmith',
      tools: this.tools.list(kbCwd),
      mcps: this.mcps.list(kbCwd),
    });
  }

  async handleToolAction(m) {
    const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
    const name = String(m.name || '').trim();
    if (!name) return;
    try {
      if (m.action === 'approve') {
        this.tools.approve(kbCwd, name);
        this.post({ type: 'note', text: `Ferramenta "${name}" aprovada.` });
      } else if (m.action === 'remove') {
        this.tools.remove(kbCwd, name);
        this.post({ type: 'note', text: `Ferramenta "${name}" removida.` });
      } else if (m.action === 'open') {
        const t = this.tools.find(kbCwd, name);
        if (t && t.file) {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(t.file));
          await vscode.window.showTextDocument(doc, { preview: true });
        }
        return;
      }
    } catch (e) {
      this.postError(e);
    }
    this.postToolsmith();
  }

  async handleMcpAction(m) {
    const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
    const name = String(m.name || '').trim();
    if (!name) return;
    const activeKey = () =>
      JSON.stringify(
        this.mcps
          .list(kbCwd)
          .filter((s) => s.approved && s.enabled !== false && !RESERVED_MCPS.has(s.name))
          .map((s) => `${s.name}:${s.hash}`)
      );
    const before = activeKey();
    try {
      if (m.action === 'approve') {
        this.mcps.approve(kbCwd, name);
        this.post({ type: 'note', text: `Servidor MCP "${name}" aprovado.` });
      } else if (m.action === 'toggle') {
        this.mcps.setEnabled(kbCwd, name, !!m.enabled);
      } else if (m.action === 'remove') {
        this.mcps.remove(kbCwd, name);
        this.post({ type: 'note', text: `Servidor MCP "${name}" removido.` });
      }
    } catch (e) {
      this.postError(e);
    }
    const after = activeKey();
    this.postToolsmith();
    if (before !== after && this.engine) {
      if (this.busy) {
        this.pendingAccessRestart = true;
        this.post({ type: 'note', text: 'Servidores MCP atualizados. O motor será reiniciado ao fim deste turno.' });
      } else {
        this.post({ type: 'note', text: 'Servidores MCP atualizados. Aplicando sem perder a conversa.' });
        await this.restartKeepingChat();
      }
    }
  }

  notifyPendingToolsmith() {
    const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
    const pendingTools = this.tools.list(kbCwd).filter((t) => !t.approved);
    const pendingMcps = this.mcps.list(kbCwd).filter((s) => !s.approved && s.enabled !== false);
    const fresh = [];
    pendingTools.forEach((t) => {
      const k = `tool:${t.name}:${t.hash}`;
      if (!this.notifiedToolsmith.has(k)) {
        this.notifiedToolsmith.add(k);
        fresh.push(`ferramenta "${t.name}"`);
      }
    });
    pendingMcps.forEach((s) => {
      const k = `mcp:${s.name}:${s.hash}`;
      if (!this.notifiedToolsmith.has(k)) {
        this.notifiedToolsmith.add(k);
        fresh.push(`MCP "${s.name}"`);
      }
    });
    if (!fresh.length) return;
    const msg =
      fresh.length === 1
        ? `Apotheosys: ${fresh[0]} aguarda sua aprovação para ser usada.`
        : `Apotheosys: ${fresh.length} itens aguardam sua aprovação (${fresh.slice(0, 3).join(', ')}).`;
    vscode.window.showInformationMessage(msg, 'Abrir Ferramentas').then((pick) => {
      if (pick === 'Abrir Ferramentas') this.openOverlay('settings', 'ferramentas').catch((e) => this.postError(e));
    });
  }

  async runDeterministicVerify(cwd, changes, request) {
    const { roots, checks } = planVerification(cwd, changes, request);
    if (!checks.length) {
      this.post({ type: 'verifyStatus', status: 'skipped', output: roots.length ? 'Nenhuma verificação do projeto foi detectada.' : 'A alteração envolve apenas documentação.' });
      return { ran: false };
    }
    const label = ({ dir, cmd }) => dir === cwd ? cmd : `[${path.relative(cwd, dir)}] ${cmd}`;
    const commands = checks.map(label);
    const ac = new AbortController();
    this.verifyAbort = ac;
    const logs = [];
    let failedCmd = null;
    let state = 'passed';
    let ran = false;
    this.post({ type: 'verifyStatus', status: 'running', commands, output: '' });
    try {
      for (const check of checks) {
        if (ac.signal.aborted) {
          state = 'cancelled';
          break;
        }
        const { cmd, dir } = check;
        const parts = splitCommand(cmd);
        if (!parts.length) continue;
        const evidence = this.providerChecks?.get(cmd);
        if (dir === cwd && evidence && changes?.length && changes.every(({ path: file }) => {
          const absolute = path.resolve(cwd, file);
          const stamp = verificationFileStamp(absolute);
          return stamp !== null && evidence.get(absolute) === stamp;
        })) {
          logs.push(`$ ${label(check)}\nOK · executado pelo agente nesta versão dos arquivos`);
          ran = true;
          continue;
        }
        const [exe, ...args] = parts;
        let tail = '';
        let lastPost = 0;
        const r = await proc.run(exe, args, { cwd: dir, timeoutMs: 90000, signal: ac.signal, onOutput: (chunk) => {
          tail = (tail + chunk).slice(-2000);
          if (Date.now() - lastPost < 500) return;
          lastPost = Date.now();
          this.post({ type: 'verifyStatus', status: 'running', commands, output: [...logs, `$ ${label(check)}\n${tail}`].join('\n\n') });
        } });
        ran = true;
        const combined = [r.out, r.err].filter(Boolean).join('\n').trim();
        logs.push(`$ ${label(check)}\n${combined ? combined.length > 4500 ? combined.slice(0, 1600) + '\n…\n' + combined.slice(-2800) : combined : (r.code === 0 ? 'OK' : `exit ${r.code}`)}`);
        if (r.cancelled) {
          state = 'cancelled';
          break;
        }
        if (r.code !== 0) {
          failedCmd = label(check);
          state = r.timedOut ? 'timeout' : r.missing ? 'unavailable' : 'failed';
          break;
        }
      }
    } finally {
      if (this.verifyAbort === ac) this.verifyAbort = null;
    }
    const output = logs.join('\n\n').trim();
    this.post({ type: 'verifyStatus', status: state, commands, output });
    return { ran, ok: state === 'passed', cancelled: state === 'cancelled', retryable: state === 'failed', failedCmd, commands, output };
  }

  async setAccess(patch) {
    const c = config();
    if (patch.level === 'full' && c.get('access.level') !== 'full') {
      const ok = await vscode.window.showWarningMessage(
        'Dar ACESSO TOTAL aos agentes?',
        {
          modal: true,
          detail:
            'Eles vão poder rodar qualquer comando, instalar programas, apagar e editar arquivos nas pastas liberadas, sem pedir permissão. ' +
            'Use quando você confia na tarefa e consegue acompanhar. Dá para voltar a qualquer momento nas configurações.',
        },
        'Dar acesso total'
      );
      if (ok !== 'Dar acesso total') return this.postSettings();
    }
    if (patch.wholeComputer === true && !c.get('access.wholeComputer')) {
      const ok = await vscode.window.showWarningMessage(
        'Liberar o computador inteiro?',
        { modal: true, detail: `Os agentes vão poder ler e editar arquivos em todas as unidades (${driveRoots().join(', ')}), não só no projeto.` },
        'Liberar'
      );
      if (ok !== 'Liberar') return this.postSettings();
    }
    const KEYS = {
      level: 'access.level',
      wholeComputer: 'access.wholeComputer',
      folders: 'access.folders',
      admin: 'access.admin',
      web: 'access.web',
      chatCredentials: 'security.allowChatCredentials',
      autoSwitch: 'limits.autoSwitch',
      threshold: 'limits.threshold',
      maxMinutes: 'subagents.maxMinutes',
      maxSteps: 'subagents.maxSteps',
      autoKill: 'subagents.autoKill',
    };
    this.applyingAccess = true;
    try {
      for (const [k, v] of Object.entries(patch)) {
        if (KEYS[k]) await c.update(KEYS[k], v, vscode.ConfigurationTarget.Global);
      }
    } finally {
      this.applyingAccess = false;
    }
    await this.onAccessChanged();
  }

  async addFolder() {
    const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: true, openLabel: 'Liberar para os agentes' });
    if (!pick || !pick.length) return;
    const folders = new Set(this.access().folders);
    pick.forEach((u) => folders.add(u.fsPath));
    await this.setAccess({ folders: [...folders] });
  }

  async onAccessChanged() {
    this.postSettings();
    const key = JSON.stringify({ access: this.access(), trusted: vscode.workspace.isTrusted !== false, autonomy: this.autonomy });
    if (key === this.lastAccessKey) return;
    this.lastAccessKey = key;
    if (!this.engine) return;
    if (this.engineBusy()) {
      this.pendingAccessRestart = true;
      this.post({ type: 'note', text: `Acesso dos agentes: ${ACCESS_LABEL[this.access().level]}. Será aplicado ao fim deste turno.` });
      return;
    }
    this.post({ type: 'note', text: `Acesso dos agentes: ${ACCESS_LABEL[this.access().level]}. Aplicado sem perder a conversa.` });
    await this.restartKeepingChat();
  }

  async createEngine(resumeFrom) {
    // conta Google da vez no agy (troca o login antes de o agy subir)
    await this.applyGeminiCredential().catch((e) => this.output.appendLine(`[contas] Gemini: ${e.message}`));
    let bridgeInfo = null;
    try {
      bridgeInfo = await this.ensureIdeBridge();
    } catch (e) {
      this.output.appendLine(`[ide] falha ao iniciar ponte da IDE: ${e.message}`);
    }
    // id desta janela da IDE: as pontes mandam em todo pedido à ponte nativa (navegador integrado,
    // controle da IDE), para os agentes desta janela nunca agirem na janela de outro projeto
    const ideWindowId = await ownIdeWindowId();
    const cwd = workspaceCwd();
    const hasProj = hasProjectWorkspace();
    const kbCwd = hasProj ? cwd : null;
    const kind = this.orchestrator.split(':')[0];
    const model = this.engineModelId();
    const helpers = this.helperAvailability();
    const access = this.access();
    const bridgeAccess = this.effectiveBridgeAccess();
    const promptAccess =
      bridgeAccess.level === 'plan'
        ? { ...access, level: 'ask', wholeComputer: false, dirs: [] }
        : { ...access, dirs: bridgeAccess.dirs };
    const kbc = this.kbConfig();
    const activeRules = kbc.rulesOn ? this.rules.active(kbCwd) : [];
    this.rulesKey = kbc.rulesOn ? JSON.stringify(activeRules.map((r) => `${r.scope}:${r.text}`)) : '__disabled__';
    const activeSkills = kbc.skillsOn ? this.skills.list(kbCwd, kbc.disabledSkills).filter((s) => s.enabled) : [];
    const selfAllowed = this.autonomy !== 'planejar' && vscode.workspace.isTrusted !== false;
    const kb = {
      rules: activeRules,
      memoryOn: kbc.memoryOn,
      autoSave: kbc.autoSave,
      skills: activeSkills,
      selfOn: selfAllowed,
    };
    const c = config();
    const routing = c.get('routing.smart', true) !== false;
    const verify = {
      enabled: c.get('verify.enabled', true) !== false,
      maxCycles: Math.max(1, Math.min(5, Number(c.get('verify.maxCycles', 2)) || 2)),
    };
    const repoMap = hasProj ? buildRepoMap(cwd) : null;
    this.lastRepoMap = repoMap;
    const limitsPolicy = this.modelPolicy();
    const fullCatalog = this.modelCatalog();
    const policyNote = modelPolicy.guidance(limitsPolicy, fullCatalog);
    const policyEnv = { APO_MODEL_POLICY: JSON.stringify(limitsPolicy), APO_MODEL_CATALOG: JSON.stringify(fullCatalog) };
    const systemPrompt = orchestratorPrompt({
      cwd,
      lead: kind,
      helpers,
      modelPolicy: limitsPolicy,
      access: promptAccess,
      kb,
      repos: detectReposCached(cwd),
      repoMap,
      routing,
      verify,
      ideControl: true,
      browser: config().get('browser.enabled', true) !== false,
      singlePerProject: this.singlePerProjectEnabled(),
      leanTools: c.get('tools.lean', true) !== false,
      ledger: c.get('livro.enabled', true) !== false,
      projectIndex: !!(projectIndexManager && projectIndexManager.enabled()),
    });
    this.lastSystemPromptLen = systemPrompt.length + policyNote.length;
    const addDirsEnv = bridgeAccess.dirs.join('|');
    const apoServerEnv = {
      APO_CWD: cwd,
      APO_STORAGE: this.kbDir,
      APO_INDEX_DATA: projectIndexManager && projectIndexManager.enabled() ? projectIndexManager.dataDir : '',
      APO_HAS_PROJECT: hasProj ? '1' : '0',
      APO_ACCESS: bridgeAccess.level,
      APO_ADD_DIRS: addDirsEnv,
      APO_MEMORY: kbc.memoryOn ? '1' : '0',
      APO_MEMORY_AUTOSAVE: kbc.autoSave ? '1' : '0',
      APO_SKILLS: kbc.skillsOn ? '1' : '0',
      APO_DISABLED_SKILLS: kbc.disabledSkills.join('|'),
      APO_SELF: selfAllowed ? '1' : '0',
      // Livro da conversa: as ferramentas conversa_* leem a conversa aberta por este ponteiro
      ...(c.get('livro.enabled', true) !== false ? { APO_LEDGER_POINTER: this.ledgerPointerFile() } : {}),
    };
    if (bridgeInfo && bridgeInfo.url && bridgeInfo.token) {
      apoServerEnv.APO_IDE_URL = bridgeInfo.url;
      apoServerEnv.APO_IDE_TOKEN = bridgeInfo.token;
    }
    const apoServer = {
      file: 'apotheosys-server.mjs',
      env: apoServerEnv,
    };
    const ideEnv = {
      APO_ACCESS: bridgeAccess.level,
      APO_CWD: cwd,
      APO_IDE_NATIVE: isApotheosysIde() ? '1' : '0',
    };
    if (ideWindowId) ideEnv.APO_IDE_WINDOW_ID = ideWindowId;
    if (bridgeInfo && bridgeInfo.url && bridgeInfo.token) {
      ideEnv.APO_IDE_URL = bridgeInfo.url;
      ideEnv.APO_IDE_TOKEN = bridgeInfo.token;
    }
    if (process.env.APO_IDE_NATIVE_URL) ideEnv.APO_IDE_NATIVE_URL = process.env.APO_IDE_NATIVE_URL;
    if (process.env.APO_IDE_NATIVE_TOKEN) ideEnv.APO_IDE_NATIVE_TOKEN = process.env.APO_IDE_NATIVE_TOKEN;
    const ideServer = {
      file: 'ide-control-server.mjs',
      env: ideEnv,
    };
    const browserOn = c.get('browser.enabled', true) !== false;
    const browserEnv = { APO_ACCESS: bridgeAccess.level, APO_BROWSER_PORT: String(Number(c.get('browser.port', 9333)) || 9333), APO_CHAT_CREDENTIALS: access.chatCredentials ? '1' : '0' };
    if (c.get('browser.chromePath')) browserEnv.APO_CHROME_PATH = String(c.get('browser.chromePath'));
    const browserTarget = c.get('browser.target', 'ide');
    if (c.get('browser.connectUrl')) browserEnv.APO_BROWSER_URL = String(c.get('browser.connectUrl'));
    else if (browserTarget === 'ide' && process.env.APO_IDE_BROWSER_URL) browserEnv.APO_BROWSER_URL = process.env.APO_IDE_BROWSER_URL;
    browserEnv.APO_BROWSER_MODE = browserTarget === 'chrome-isolado' ? 'own' : browserTarget === 'ide' && isApotheosysIde() ? 'ide' : 'user';
    if (ideWindowId) browserEnv.APO_IDE_WINDOW_ID = ideWindowId;
    const browserServer = { file: 'browser-server.mjs', env: browserEnv };
    const browserTools = browserOn ? ['mcp__apotheosys-browser'] : [];
    const ownServers = () => [['apotheosys', apoServer], ['apotheosys-ide', ideServer], ...(browserOn ? [['apotheosys-browser', browserServer]] : [])];
    const ideTools = (bridgeAccess.level === 'plan' ? IDE_PLAN_TOOLS : IDE_ALL_TOOLS).map((t) => `mcp__apotheosys-ide__${t}`);
    const apoTools = [
      'project_environment',
      'memory_search',
      'memory_topics',
      'memory_save',
      'skill_load',
      'skill_save',
      'rule_add',
      'tool_create',
      'tool_list',
      'tool_run',
      'mcp_add',
      'self_inventory',
      'worktree_create',
      'worktree_list',
      'worktree_diff',
      'project_chats_list',
      'project_chat_notify',
    ].map((t) => `mcp__apotheosys__${t}`);
    const customMcps = this.mcps.list(kbCwd).filter((s) => s.approved && s.enabled !== false && !RESERVED_MCPS.has(s.name));
    let engine;
    const bridges = {
      claude: {
        file: 'claude-bridge.mjs',
        env: { ...this.accountEnv('claude'), ...(guardSettingsFile(this.storageDir, this.guardLedgerPtr()) ? { APO_GUARD_SETTINGS: guardSettingsFile(this.storageDir, this.guardLedgerPtr()) } : {}), CLAUDE_PATH: PROVIDERS.claude.exe(c), ...cliRestrictEnv(c), APO_CWD: cwd, APO_ACCESS: bridgeAccess.level, APO_ADD_DIRS: addDirsEnv, APO_CONTEXT_FILE: this.bridgeContextFile(), APO_USAGE_FILE: this.bridgeUsageFile() },
      },
      gemini: {
        file: 'gemini-agy.mjs',
        env: { ...this.accountEnv('gemini'), AGY_PATH: PROVIDERS.gemini.exe(c), ...cliRestrictEnv(c), APO_CWD: cwd, APO_ACCESS: bridgeAccess.level, APO_ADD_DIRS: addDirsEnv, APO_CONTEXT_FILE: this.bridgeContextFile(), APO_USAGE_FILE: this.bridgeUsageFile() },
      },
      gpt: {
        file: 'codex-bridge.mjs',
        env: {
          ...this.accountEnv('gpt'),
          CODEX_PATH: PROVIDERS.gpt.exe(c),
          ...cliRestrictEnv(c),
          APO_PATH_MAPPINGS: JSON.stringify(c.get('wsl.pathMappings', {})),
          CODEX_MODELS: JSON.stringify(this.allowedModels('gpt')),
          APO_CWD: cwd,
          APO_ACCESS: bridgeAccess.level,
          APO_ADD_DIRS: addDirsEnv,
          APO_CONTEXT_FILE: this.bridgeContextFile(),
          APO_USAGE_FILE: this.bridgeUsageFile(),
          APO_AGENT_EVENTS_FILE: this.codexAgentEventsFile(),
          APO_AGENT_MIN: String(Math.max(0, Number(c.get('agents.budget.minutes', 0)) || 0)),
        },
      },
    };
    const bridgeIdsFor = (leadKind) => bridgeProviders(leadKind, helpers, limitsPolicy);
    const bridgeIds = bridgeIdsFor(kind);
    const bridgeTools = (ids) => ids.flatMap((id) => [`mcp__${id}__ask_${id}`, `mcp__${id}__ask_status`]);
    const mcpPath = (f) => path.join(this.context.extensionPath, 'mcp', f);
    const rt = nodeRuntime();
    // o agy derruba chamadas MCP em 3 min: as pontes respondem antes disso e seguem em segundo plano
    // Gemini e GPT carregam a definição de todas as ferramentas em toda sessão (o Claude busca sob
    // demanda): neles os servidores do Apotheosys mostram só as mais usadas + uma "outras" (APO_TOOLSET)
    const leanTools = c.get('tools.lean', true) !== false;
    const leadEnv = (leadKind) => ({
      ...policyEnv,
      APO_QUOTA_THRESHOLD: String(this.limitsConfig().threshold),
      APO_DELEGATION_EVENTS_FILE: this.codexAgentEventsFile(),
      APO_AGENT_WRITES_DIR: path.join(this.storageDir, 'agent-writes'),
      APO_AGENT_STEPS: String(Math.max(0, Number(c.get('agents.budget.steps', 60)) || 0)),
      APO_AGENT_CTX: String(Math.max(0, Number(c.get('agents.budget.contextTokens', 120000)) || 0)),
      APO_AGENT_MIN: String(Math.max(0, Number(c.get('agents.budget.minutes', 0)) || 0)),
      APO_CHAT_CREDENTIALS: access.chatCredentials ? '1' : '0',
      APO_CALL_DEADLINE_S: String(BRIDGE_CALL_DEADLINE_S),
      ...(leanTools && (leadKind === 'gemini' || leadKind === 'gpt') ? { APO_TOOLSET: 'core' } : {}),
    });
    const toAcpList = (leadKind) => [
      ...[...bridgeIdsFor(leadKind).map((id) => [id, bridges[id]]), ...ownServers()].map(([name, b]) => ({
        name,
        command: rt.command,
        args: [mcpPath(b.file)],
        env: Object.entries({ ...rt.env, ...b.env, ...leadEnv(leadKind) }).map(([k, value]) => ({ name: k, value: String(value) })),
      })),
      ...customMcps.map((s) => ({
        name: s.name,
        command: s.command,
        args: Array.isArray(s.args) ? s.args.map(String) : [],
        env: Object.entries(s.env && typeof s.env === 'object' ? s.env : {}).map(([k, value]) => ({ name: k, value: String(value) })),
      })),
    ];
    const toPlainList = (leadKind) =>
      [...bridgeIdsFor(leadKind).map((id) => [id, bridges[id]]), ...ownServers()]
        .map(([name, b]) => ({ name, command: rt.command, args: [mcpPath(b.file)], env: { ...rt.env, ...b.env, ...leadEnv(leadKind) } }))
        .concat(customMcps.map((s) => ({ name: s.name, command: s.command, args: Array.isArray(s.args) ? s.args.map(String) : [], env: s.env && typeof s.env === 'object' ? { ...s.env } : {} })));
    const acpServers = toAcpList(kind);
    const common = {
      cwd,
      pathMappings: c.get('wsl.pathMappings', {}),
      autonomy: this.autonomy,
      model,
      systemPrompt: systemPrompt + policyNote,
      modelPolicy: limitsPolicy,
      modelCatalog: fullCatalog,
      helpers,
      addDirs: bridgeAccess.dirs,
      log: (s) => this.output.append(s),
      onUpdate: (u) => this.onUpdate(engine, u),
      onPermission: (toolCall, options) => this.askPermission(engine, toolCall, options),
      onExit: (info) => this.onEngineExit(engine, info),
    };
    if (kind === 'unified') {
      // agyc (Claude via Antigravity) roda no agy: mesma configuração, MCP e permissões do Gemini
      const providerOf = { claude: 'claude', codex: 'gpt', agy: 'gemini', agyc: 'gemini' };
      const leadOf = { claude: 'claude', codex: 'gpt', agy: 'gemini', agyc: 'gemini' };
      // prompt de cada IA montado uma vez e reaproveitado: se mudasse no meio (lista de repos, por
      // exemplo), a IA reiniciaria com o cache de prompt frio e reprocessaria a conversa inteira
      const promptOf = {};
      engine = new UnifiedEngine({
        ...common,
        model: this.orchestrator.split(':').slice(1).join(':') || 'auto',
        systemPrompt: (id) =>
          promptOf[id] ||
          (promptOf[id] = orchestratorPrompt({
            cwd,
            lead: 'unified',
            member: id,
            helpers,
            modelPolicy: limitsPolicy,
            access: promptAccess,
            kb,
            repos: detectReposCached(cwd),
            repoMap,
            routing,
            verify,
            ideControl: true,
            browser: config().get('browser.enabled', true) !== false,
            singlePerProject: this.singlePerProjectEnabled(),
            leanTools: c.get('tools.lean', true) !== false,
      ledger: c.get('livro.enabled', true) !== false,
            projectIndex: !!(projectIndexManager && projectIndexManager.enabled()),
          }) + policyNote),
        resume: resumeFrom && resumeFrom.sessionId,
        history: this.transcript,
        mcpServers: (id) => toPlainList(leadOf[id] || id),
        allowedTools: (id) => (id === 'claude' ? [...bridgeTools(bridgeIdsFor('claude')), ...apoTools, ...ideTools, ...browserTools, ...customMcps.map((s) => `mcp__${s.name}`)] : undefined),
        available: () => [...this.unifiedMembers(), ...(this.claudeViaAgyAvailable() ? ['agyc'] : [])],
        statusOf: (id) => this.quota(QUOTA_OF[id]),
        learnedFactor: (tier, id) => {
          const st = (this.parent || this).routerStats;
          return st ? st.factor(tier, id) : 1;
        },
        weights: { claude: c.get('unified.weightClaude', 1), codex: c.get('unified.weightGpt', 1), agy: c.get('unified.weightGemini', 1), agyc: c.get('unified.weightClaudeViaAntigravity', 1) },
        balance: c.get('unified.balance', true) !== false,
        onLimit: (id, quotaKey) => {
          // outra conta da mesma IA na fila desta janela: o membro recomeça nela no próximo uso
          if (this.rotateAccount(quotaKey, this.quota(quotaKey).until || null)) {
            if (engine && engine.resetMember) engine.resetMember(id);
            // Gemini: troca o login do agy já, antes de o membro subir de novo
            if (quotaKey === 'gemini') this.applyGeminiCredential().catch((e) => this.output.appendLine(`[contas] Gemini: ${e.message}`));
            return;
          }
          this.forceExhausted(quotaKey, 'deu erro de limite', this.quota(quotaKey).until || null);
        },
        modeFor: (id) => this.permissionModeFor(providerOf[id]),
        autoSwitch: () => this.limitsConfig().autoSwitch,
        choices: () => this.orchestratorChoices(),
        web: access.web,
        exe: { claude: c.get('claudePath'), codex: PROVIDERS.gpt.exe(c), agy: c.get('path'), agyc: c.get('path') },
        // conta da vez de cada IA nesta janela (lida de novo quando o membro reinicia)
        env: { claude: () => ({ ...nodeRuntime().env, ...this.accountEnv('claude'), ...policyEnv }), codex: () => ({ ...this.accountEnv('gpt'), ...policyEnv }), agy: () => ({ ...this.accountEnv('gemini'), ...policyEnv }), agyc: () => ({ ...this.accountEnv('gemini'), ...policyEnv }) },
        guardSettings: guardSettingsFile(this.storageDir, this.guardLedgerPtr()),
        restrictCli: cliRestricted(c),
        onModels: (id, list) => (id === 'codex' ? this.onGptModels(list) : null),
      });
      return engine;
    }
    if (kind === 'gemini') {
      engine = new GeminiEngine({
        ...common,
        exe: c.get('path'),
        mcpServers: acpServers,
        env: { ...this.accountEnv('gemini'), ...policyEnv },
        mode: this.permissionModeFor('gemini'),
        resume: resumeFrom && resumeFrom.sessionId,
      });
    } else if (kind === 'gpt') {
      engine = new CodexEngine({
        ...common,
        kind: 'gpt',
        exe: PROVIDERS.gpt.exe(c),
        env: { ...this.accountEnv('gpt'), ...policyEnv },
        effort: this.currentEffort(),
        mcpServers: toPlainList('gpt'),
        mode: this.permissionModeFor('gpt'),
        resume: resumeFrom && resumeFrom.sessionId,
        onModels: (list) => this.onGptModels(list),
      });
    } else {
      const mcpServers = {};
      bridgeIds.forEach((id) => {
        mcpServers[id] = { type: 'stdio', command: rt.command, args: [mcpPath(bridges[id].file)], env: { ...rt.env, ...bridges[id].env, ...leadEnv('claude') } };
      });
      mcpServers.apotheosys = { type: 'stdio', command: rt.command, args: [mcpPath(apoServer.file)], env: { ...rt.env, ...apoServer.env, APO_CHAT_CREDENTIALS: access.chatCredentials ? '1' : '0' } };
      mcpServers['apotheosys-ide'] = { type: 'stdio', command: rt.command, args: [mcpPath(ideServer.file)], env: { ...rt.env, ...ideServer.env, APO_CHAT_CREDENTIALS: access.chatCredentials ? '1' : '0' } };
      if (browserOn) mcpServers['apotheosys-browser'] = { type: 'stdio', command: rt.command, args: [mcpPath(browserServer.file)], env: { ...rt.env, ...browserServer.env } };
      customMcps.forEach((s) => {
        if (mcpServers[s.name]) return;
        mcpServers[s.name] = {
          type: 'stdio',
          command: s.command,
          args: Array.isArray(s.args) ? s.args.map(String) : [],
          env: s.env && typeof s.env === 'object' ? { ...s.env } : {},
        };
      });
      const tools = ['Task', 'Bash', 'PowerShell', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite', 'NotebookEdit'];
      if (access.web) tools.push('WebSearch', 'WebFetch');
      engine = new ClaudeEngine({
        ...common,
        permissionMode: this.permissionModeFor('claude'),
        effort: this.currentEffort(),
        resume: resumeFrom && resumeFrom.sessionId,
        baseTotals: resumeFrom && resumeFrom.totals,
        exe: c.get('claudePath'),
        // ELECTRON_RUN_AS_NODE: o hook do guarda roda com o Node da própria IDE
        env: { ...nodeRuntime().env, ...this.accountEnv('claude'), ...policyEnv },
        guardSettings: guardSettingsFile(this.storageDir, this.guardLedgerPtr()),
        restrictCli: cliRestricted(c),
        mcpConfig: { mcpServers },
        allowedTools: [...bridgeTools(bridgeIds), ...apoTools, ...ideTools, ...browserTools],
        tools,
      });
    }
    return engine;
  }

  async start(resumeFrom, keepUi) {
    this.clearSaveTimer();
    if (!resumeFrom && !keepUi && this.session) this.saveSession();
    this.stop();
    this.sentMemoryIds.clear();
    const gen = ++this.startSeq;
    if (this.detecting) await this.detecting;
    if (gen !== this.startSeq) return;
    if (!Object.keys(this.providers).length) await this.refreshProviders();
    if (gen !== this.startSeq) return;
    if (!this.resolveOrchestrator()) {
      this.postSession();
      this.post({ type: 'status', state: 'noProviders' });
      return;
    }
    if (!resumeFrom) this.post({ type: 'status', state: 'starting', text: `Iniciando ${this.orchestratorName()}…` });
    const engine = await this.createEngine(resumeFrom);
    if (gen !== this.startSeq) {
      try {
        engine.dispose();
      } catch {}
      return;
    }
    this.engine = engine;
    this.lastAccessKey = JSON.stringify({ access: this.access(), trusted: vscode.workspace.isTrusted !== false, autonomy: this.autonomy });
    try {
      await engine.start();
    } catch (e) {
      if (gen !== this.startSeq || this.engine !== engine) {
        try {
          engine.dispose();
        } catch {}
        return;
      }
      this.stop();
      throw e;
    }
    if (gen !== this.startSeq || this.engine !== engine) {
      try {
        engine.dispose();
      } catch {}
      return;
    }
    this.lastResumeFrom = null;
    this.helperNoteKey = this.helperKey();
    if (!resumeFrom && !keepUi) {
      this.post({ type: 'reset' });
      this.setTitle('');
      this.transcript = [];
      this.gatePending = [];
      this.gateTier = null;
      this.effortTier = null;
      this.autoLevel = null;
      this.lastUsageCtx = null;
      this.turnAudit = null;
      this.newSessionRecord();
      this.postWorktrees().catch(() => {});
    }
    if (!this.session) this.newSessionRecord();
    if (engine.resumeFailed && this.transcript.length) this.handoff = { intro: 'esta conversa foi reaberta e você está continuando de onde ela parou' };
    this.postSession();
    this.post({ type: 'status', state: 'ready' });
    this.postContextStats();
    if (this.chatWebviews().length && this.webviewReady && this.pendingUiAction) this.drainPendingUiAction();
  }

  async restartKeepingChat() {
    const old = this.engine;
    const resumeFrom = old && old.sessionId ? { sessionId: old.sessionId, totals: old.totals } : this.lastResumeFrom;
    if (!resumeFrom) return this.restart();
    if (this.busy) this.cancel();
    this.lastResumeFrom = resumeFrom;
    this.silentDepth++;
    try {
      await this.start(resumeFrom, true);
    } finally {
      this.silentDepth = Math.max(0, this.silentDepth - 1);
    }
  }

  onUpdate(engine, u) {
    if (engine !== this.engine || this.silentDepth > 0) return;
    const delegate = /^(gpt|claude|gemini)$/.test(u.kind || '');
    const delegatedPrompt = u.rawInput?.prompt || u.args?.prompt;
    if (delegate && delegatedPrompt) u.nativePromptKey = promptKey(delegatedPrompt);
    const delegatedEnd = !u.bridgeEvent && /^(completed|failed)$/.test(u.status || '') &&
      (delegate || this.agentLog?.get(u.toolCallId)?.bridgeManaged);
    if (delegatedEnd) this.flushCodexAgentEvents();
    const tracked = u.toolCallId && this.agentLog?.get(u.toolCallId);
    if (delegatedEnd && tracked?.bridgeManaged) return;
    if (tracked && /^(done|failed|stopped|killed|unconfirmed)$/.test(tracked.status) && /^(pending|in_progress|running)$/.test(u.status || '')) return;
    const output = u.rawOutput?.output;
    const reportedLimit = typeof output === 'string' && /(?:^|\n)LIMITE:\s+(?:a cota do Gemini|o (?:Claude|GPT) atingiu o limite de uso)\b/i.test(output);
    const agentProvider = tracked?.engine || (/^(gemini|claude|gpt)$/.test(u.kind || '') ? u.kind : '');
    const quotaKey = !u.bridgeEvent && (reportedLimit || (u.status === 'failed' && isLimitError(output))) &&
      (agentProvider || (tracked && (u.engine === 'claude' || engine?.kind === 'claude') ? 'claude' : null));
    if (quotaKey) u = { ...u, status: 'failed' };
    if (u.status === 'failed' && (delegate || tracked || u.kind === 'agent') && !u.agentStats?.failureReason) {
      const message = typeof output === 'string' ? output : typeof u.rawOutput?.error === 'string' ? u.rawOutput.error :
        (u.content || []).find?.(item => item?.content?.type === 'text')?.content.text;
      const failureReason = redactAll(message || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(0, 2).join(' ').slice(0, 240);
      if (failureReason) u = { ...u, agentStats: { ...u.agentStats, failureReason } };
    }
    if (u.toolCallId && !u.bridgeEvent && u.status === 'completed') {
      const detached = typeof u.rawOutput?.output === 'string' && /^\s*\[TAREFA EM SEGUNDO PLANO:/.test(u.rawOutput.output);
      if (detached) this.flushCodexAgentEvents();
      const agent = this.agentLog?.get(u.toolCallId);
      if (agent?.bridgeJob) {
        if (detached || agent.status === 'running') return;
      } else if (detached && agent) {
        agent.bridgeHeartbeat = Date.now();
        u = { ...u, status: 'in_progress', background: true };
      }
    }
    if (u.sessionUpdate === 'codex_agents') {
      const list = (u.list || []).filter(sub => !(/^(in_progress|running)$/.test(sub.status) && this.agentLog.get(`codex:${sub.id}`)?.status === 'unconfirmed'));
      u = { ...u, list };
      for (const sub of list) {
        this.recordAgent({ toolCallId: `codex:${sub.id}`, kind: 'gpt', status: sub.status === 'cancelled' ? 'completed' : sub.status,
          title: sub.task || sub.name, rawInput: { subagent_type: sub.name, model: sub.model },
          agentStats: { model: sub.model, activity: sub.activity },
        });
        const entry = this.agentLog.get(`codex:${sub.id}`);
        if (entry) {
          entry.nativeAgent = true;
          entry.parentId = sub.parentId !== u.rootId ? `codex:${sub.parentId}` : (this.ownAgents().find(a => !a.nativeAgent && a.nativePromptKey === u.promptKey) || {}).id || null;
          if (sub.status === 'cancelled') entry.status = 'stopped';
        }
      }
      const limited = list.filter(sub => sub.status === 'failed' && sub.limit);
      if (limited.length) this.onSubagentLimit(limited.map(sub => ({ ...sub,
        id: `codex:${sub.id}`, role: sub.name, quotaKey: 'gpt' })));
    }
    // Resposta que uma IA começou sozinha enquanto o pedido do usuário roda (no modo unificado, outra
    // IA pode estar respondendo): guarda e mostra depois do pedido, como resposta separada, em vez
    // de misturar o texto das duas no chat e no histórico.
    const sameAgentTurn = (this.agentHold || this.synthesizingAgents) && (!u.engine || !this.turnEngine || u.engine === this.turnEngine);
    if (u && u.idle && !sameAgentTurn && (this.turnRunning || this.autoDeferred)) {
      (this.autoDeferred || (this.autoDeferred = [])).push(u);
      if (this.autoDeferred.length > 5000) this.autoDeferred.splice(0, this.autoDeferred.length - 5000);
      return;
    }
    if (!u.bridgeEvent && /^(agent_message_chunk|agent_thought_chunk|engine_selected|tool_call|tool_call_update)$/.test(u.sessionUpdate)) {
      const operation = this.agentOperation;
      const active = operation?.engine === engine && !u.idle ? operation : this.autoTurn;
      if (active && !active.finishing) {
        active.lastActivityAt = Date.now();
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && u.content.text?.trim()) active.lastReplyAt = active.lastActivityAt;
        if (u.sessionUpdate === 'engine_selected') active.quotaKey = QUOTA_OF[u.engine] || null;
      }
    }
    this.noteUsageActivity();
    if (u.sessionUpdate === 'engine_notice' && u.text) {
      this.post({ type: 'note', text: u.text });
      return;
    }
    const owner = this._activeRequester || this;
    if (u.sessionUpdate === 'session_info_update' && u.title) {
      owner.setTitle(u.title);
      if (owner.session) owner.session.title = u.title;
      if (owner !== this) {
        owner.channelLabel = `Chat #${owner.channelNumber}: ${u.title.slice(0, 28)}`;
        if (this.projectOrchestrator) this.projectOrchestrator.updateChannelLabel(owner.channelId, owner.channelLabel);
      }
    }
    if (!this.busy && this.session) {
      this.clearSaveTimer();
      this.saveTimer = setTimeout(() => this.saveSession(), 4000);
    }
    if (u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text') this.turnText += u.content.text;
    if ((u.kind === 'edit' && Array.isArray(u.locations)) || Array.isArray(u.subFiles)) {
      (Array.isArray(u.locations) ? u.locations : []).forEach((l) => l && l.path && this.turnFiles.add(String(l.path)));
      (u.subFiles || []).forEach((f) => this.turnFiles.add(String(f)));
      if (this.turnRunning && this.session && this.inflight) this.inflight.files(this.session.id, [...this.turnFiles]);
    }
    if (/^tool_call/.test(u.sessionUpdate || '')) this.noteCheckpointFiles(u);
    // comandos do turno, para o Livro (uma vez por chamada)
    if (u.sessionUpdate === 'tool_call' && u.kind === 'execute' && this.turnCommands && this.turnCommands.length < 30) {
      const cmd = (u.rawInput && (u.rawInput.command || u.rawInput.CommandLine)) || u.title;
      const entry = String(cmd || '').replace(/\s+/g, ' ').slice(0, 200);
      if (entry && !this.turnCommands.includes(entry)) this.turnCommands.push(entry);
    }
    if (u.kind === 'execute' && u.toolCallId && typeof u.rawInput?.command === 'string' && this.providerChecks && this.providerChecksInProgress) {
      const command = u.rawInput.command.trim();
      if (u.sessionUpdate === 'tool_call' && u.status === 'in_progress') {
        const cwd = workspaceCwd();
        if ((!u.rawInput.cwd || path.resolve(cwd, u.rawInput.cwd) === cwd) && this.turnFiles?.size) {
          const snapshots = new Map();
          for (const file of this.turnFiles) {
            const absolute = path.resolve(cwd, file);
            snapshots.set(absolute, verificationFileStamp(absolute));
          }
          this.providerChecksInProgress.set(u.toolCallId, snapshots);
        }
      } else if (u.status === 'completed' || u.status === 'failed') {
        const snapshots = this.providerChecksInProgress.get(u.toolCallId);
        this.providerChecksInProgress.delete(u.toolCallId);
        if (snapshots && u.rawOutput?.exitCode === 0 && [...snapshots].every(([file, stamp]) => stamp && verificationFileStamp(file) === stamp)) {
          this.providerChecks.set(command, snapshots);
        }
      }
    }
    if (u.sessionUpdate === 'usage_update' && u.size) {
      this.lastUsageCtx = { used: u.used || 0, size: u.size };
      this.postContextStats();
    }
    if (/^tool_call/.test(u.sessionUpdate) && u.toolCallId && (/^(agent|gemini|claude|gpt)$/.test(u.kind || '') || tracked)) {
      this.recordAgent(u);
      if (this.agentLog.get(u.toolCallId)?.status === 'running') {
        this.runningAgents.set(u.toolCallId, !!u.asyncAgent || this.runningAgents.get(u.toolCallId) === true);
      } else this.runningAgents.delete(u.toolCallId);
    }
    if (/^tool_call/.test(u.sessionUpdate || '') && u.toolCallId) this.noteDiary(u);
    if (u.sessionUpdate === 'autonomous_turn') {
      if (sameAgentTurn) {
        if (u.phase === 'end') this.agentAutonomousUsage = combineTurnUsage(this.agentAutonomousUsage, u.usage);
        return;
      }
      this.onAutonomousTurn(u).catch((err) => this.postError(err));
      return;
    }
    if (u.sessionUpdate === 'subagents_status') {
      this.onSubagents(u.list || [], u.engine);
      if (engine !== this.engine) return;
      u = { ...u, list: this.agySubs };
      this.recordSubagents(u.list);
    }
    if (u.sessionUpdate === 'rate_limits') {
      this.liveLimits = { ...this.liveLimits, ...(u.windows || {}) };
      if (u.status !== 'rejected' && !u.idle && (u.engine === 'claude' || engine.kind === 'claude')) {
        const operation = this.agentOperation || this.autoTurn;
        if (operation?.quotaKey === 'claude' && this.auditTurnQuota(operation, Date.now(), u.windows || {})) return;
      }
      if (u.status === 'rejected') {
        // trava só até a volta da janela que de fato estourou (antes pegava o reset mais distante de
        // todas, e uma janela de 5h estourada travava o Claude até o reset da semana). Sublimite de
        // um modelo (semana do Opus) não trava o Claude inteiro: os outros modelos seguem.
        const wins = Object.entries(u.windows || {}).filter(([, w]) => w && w.resetsAt);
        const hit = wins.filter(([, w]) => w.status === 'rejected' || (w.utilization != null && Number(w.utilization) >= 0.99));
        const pool = hit.length ? hit : wins;
        const general = pool.filter(([k]) => !MODEL_WINDOW.test(k));
        if (pool.length && !general.length) {
          this.output.appendLine(`[limite] Claude: limite só de um modelo (${pool.map(([k]) => k).join(', ')}); os outros modelos seguem`);
        } else {
          const until = general.length ? Math.max(...general.map(([, w]) => Number(w.resetsAt) || 0)) : Date.now() / 1000 + 3600;
          const native = (engine?.kind === 'claude' || u.engine === 'claude') ? [...(this.agentLog?.values() || [])].filter(agent =>
            agent.status === 'running' && !agent.engine && !agent.id.startsWith('sub:') && this.turnAgentIds?.has(agent.id)) : [];
          if (native.length) {
            this.onSubagentLimit(native.map(agent => ({ ...agent, quotaKey: 'claude', status: 'failed', limit: true, resetAt: until })));
          } else this.forceExhausted('claude', 'o Claude recusou por limite', until || Date.now() / 1000 + 3600);
        }
      }
    }
    if (u.sessionUpdate === 'engine_selected') {
      this.turnEngine = u.engine;
      // o modelo que está orquestrando este turno, para o painel de agentes
      this.turnModel = [u.name, u.model && u.model !== 'auto' ? modelLabel(u.model) : '', u.effort ? `esforço ${u.effort}` : ''].filter(Boolean).join(' · ');
      this.scheduleSideViews();
      if (u.tier) this.turnRoute = { tier: u.tier, engine: u.engine };
      if (u.failoverFrom) this.unifiedFailover = true;
    }
    this.post({ type: 'update', update: u });
    if (quotaKey && u.toolCallId) {
      this.onSubagentLimit([{ id: tracked?.bridgeJob ? `bridge:${tracked.bridgeJob}` : u.toolCallId,
        role: tracked?.role || u.title || QUOTA_NAME[quotaKey], quotaKey, status: 'failed', limit: true }]);
    }
  }

  // ids dos agentes em segundo plano que a IA de agora ainda está rodando (para o desenho do chat)
  liveBackgroundAgents() {
    return this.ownAgents().filter((a) => a.background && a.status === 'running').map((a) => a.id);
  }

  // agentes em segundo plano do Claude Code morrem junto com o processo dele: não podem ficar
  // "rodando" para sempre no painel nem no desenho do chat
  markBackgroundKilled(status = 'failed') {
    let any = false;
    for (const a of this.ownAgents()) {
      if ((a.background || this.turnAgentIds?.has(a.id) || a.id.startsWith('sub:')) && (a.status === 'running' || a.status === 'pending')) {
        a.status = 'killed';
        a.endedAt = Date.now();
        any = true;
        this.post({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId: a.id, status, rawOutput: { output: 'O processo da IA que rodava este agente foi encerrado.' } } });
      }
    }
    if (any) this.scheduleSideViews();
  }

  onEngineExit(engine, info) {
    if (engine !== this.engine) return;
    this.output.appendLine(`[motor] encerrou: ${info}`);
    this.interruptAgentOperation(engine, `A IA encerrou (${info}).`);
    this.engine = null;
    this.failPermissions();
    this.markBackgroundKilled();
    this.clearAgentHold('unconfirmed');
    // com turno em andamento, o prompt pendente é rejeitado pela engine e o próprio turno
    // libera busy no finally (e pode retomar ou trocar de IA); soltar aqui abriria um prompt paralelo
    if (this.turnRunning || this.swapDepth) {
      this.post({ type: 'status', state: 'stopped', text: `${this.orchestratorName()} parou (${info}).` });
      return;
    }
    if (this.autoTurn) {
      void this.onAutonomousTurn({ phase: 'end', error: `a IA encerrou (${info})` }).catch(error => this.postError(error));
      return;
    }
    this.busy = false;
    this.post({ type: 'busy', busy: false });
    this.post({ type: 'status', state: 'stopped', text: `${this.orchestratorName()} parou (${info}).` });
  }

  // busy cobre o chat desta instância; turnRunning cobre turnos de outros chats que rodam na
  // engine dela (orquestrador único do projeto). Reiniciar a engine em qualquer um dos dois mata o turno.
  engineBusy() {
    return !!(this.busy || this.turnRunning);
  }

  stop() {
    this.gateAbort?.abort();
    this.compactAbort?.abort();
    this.flushCodexAgentEvents();
    clearInterval(this._codexAgentEventsTimer);
    this._codexAgentEventsTimer = null;
    this.startSeq++;
    this.clearSaveTimer();
    if (this.verifyAbort) {
      this.verifyAbort.abort();
      this.verifyAbort = null;
    }
    // numa troca de engine dentro do turno, o ciclo de verificação em curso continua valendo
    if (!this.swapDepth) {
      this.pendingVerifyFix = null;
      this.verifyCycle = 0;
    }
    this.failPermissions();
    this.clearIdleCompact();
    const hadRunning = this.agySubs.some((x) => x.status === 'running');
    if (hadRunning) {
      this.agySubs = this.agySubs.map((sub) => sub.status === 'running' ? { ...sub, status: 'killed', lastAt: Date.now() } : sub);
      this.post(this.subagentsMsg());
    }
    this.agySubs = [];
    this.subWarned.clear();
    this.pendingKills.clear();
    this.runningAgents.clear();
    // a resposta que a IA tinha começado sozinha morre junto com a engine
    this.autoDeferred = null;
    this.clearAgentHold();
    if (this.autoTurn) {
      clearInterval(this.autoTurn.timer);
      clearTimeout(this.autoTurn.cancelTimer);
      this.autoTurn = null;
      this.post({ type: 'turnEnd', stopReason: 'cancelled', agentsSettled: true });
    }
    const engine = this.engine;
    this.engine = null;
    this.interruptAgentOperation(engine, 'O processo da IA foi encerrado.');
    if (!this.swapDepth && !this.turnRunning) this.busy = false;
    if (engine) {
      this.markBackgroundKilled('stopped');
      try { engine.dispose(); } catch (error) { this.output.appendLine(`[motor] falha ao encerrar: ${error.message}`); }
    }
  }

  // Sobe uma engine nova no meio de um turno sem abrir a janela em que busy fica falso.
  async swapEngine(fn) {
    this.swapDepth++;
    try {
      return await fn();
    } finally {
      this.swapDepth = Math.max(0, this.swapDepth - 1);
    }
  }

  async restart() {
    this.stop();
    await this.ensureStarted();
  }

  async newChat() {
    if (this.busy) this.cancel();
    this.queue = [];
    this.pendingSteer = null;
    this.pendingVerifyFix = null;
    this.verifyCycle = 0;
    this.lastResumeFrom = null;
    this.agySubs = [];
    this.subWarned.clear();
    this.pendingKills.clear();
    this.postQueue();
    this.pendingResume = null;
    this.resumedFrom = null;
    this.lastUsageCtx = null;
    this.turnAudit = null;
    this.clearPostTurnCompact();
    if (!(this.parent && this.singlePerProjectEnabled())) {
      this.turnsSinceCompact = 0;
      this.unifiedFailover = false;
    }
    if (this.orchestrator !== this.preferred && !this.quota(quotaOf(this.preferred)).exhausted) {
      this.orchestrator = this.preferred;
      this.fallback = null;
    }
    this.handoff = null;
    this.rotatedFrom = null;
    if (this.parent && this.singlePerProjectEnabled()) {
      this.transcript = [];
      this.gatePending = [];
      this.gateTier = null;
      this.effortTier = null;
      this.autoLevel = null;
      this.session = null;
      this.writeLedgerPointer();
      this.channelLabel = `Chat #${this.channelNumber}`;
      this.projectOrchestrator.updateChannelLabel(this.channelId, this.channelLabel);
      this.setTitle('');
      this.postLocal({ type: 'reset' });
      this.postSession();
      this.postRecent();
      this.postContextStats();
      this.postLocal({ type: 'status', state: 'ready' });
      this.postLocal({ type: 'note', text: `Nova thread em ${this.channelLabel} ligada ao orquestrador único do projeto.` });
      return;
    }
    await this.restart();
    this.postWorktrees().catch(() => {});
  }

  kbConfig() {
    const c = config();
    return {
      rulesOn: c.get('rules.enabled', true) !== false,
      memoryOn: c.get('memory.enabled', true) !== false,
      autoSave: c.get('memory.autoSave', true) !== false,
      perMessage: Math.max(0, Number(c.get('memory.perMessage', 3)) || 0),
      minScore: Math.max(0.5, Math.min(10, Number(c.get('memory.minScore', 3)) || 3)),
      skillsOn: c.get('skills.enabled', true) !== false,
      disabledSkills: c.get('skills.disabled', []) || [],
    };
  }

  rulesNote() {
    const kbc = this.kbConfig();
    const running = this.agySubs.filter((x) => x.status === 'running');
    const relay = running.length
      ? `\nAinda há ${running.length} subagente(s) rodando (${running.map((x) => `"${x.role}"`).join(', ')}): repasse as regras novas para eles agora (send_message).`
      : '';
    if (!kbc.rulesOn) {
      if (this.rulesKey === '__disabled__') return null;
      this.rulesKey = '__disabled__';
      return `[Apotheosys: o usuário desligou as regras. Ignore as regras anteriores a partir de agora.${relay}]`;
    }
    const active = this.rules.active(hasProjectWorkspace() ? workspaceCwd() : null);
    const key = JSON.stringify(active.map((r) => `${r.scope}:${r.text}`));
    if (key === this.rulesKey) return null;
    this.rulesKey = key;
    return active.length
      ? `[Apotheosys: as regras do usuário mudaram. Valem a partir de agora, no lugar das anteriores:\n${active
          .map((r) => `- ${r.text}${r.scope === 'project' ? ' (deste projeto)' : ''}`)
          .join('\n')}${relay}]`
      : `[Apotheosys: o usuário desativou todas as regras. Ignore as regras anteriores.${relay}]`;
  }

  memoryMatches(text) {
    const k = this.kbConfig();
    if (!k.memoryOn || !k.perMessage) return [];
    const kbCwd = hasProjectWorkspace() ? workspaceCwd() : null;
    const sent = this.sentMemoryIds;
    const file = this.activeRequest?.editorBlocks?.find((block) => block.type === 'resource_link' || block.type === 'resource');
    const contextPath = file?.name || file?.resource?.uri || '';
    const query = [text, contextPath && path.basename(contextPath)].filter(Boolean).join(' ');
    const wide = this.memory.search(kbCwd, { query, limit: k.perMessage + sent.size, minScore: k.minScore });
    const fresh = wide.filter((m) => !sent.has(m.id)).slice(0, k.perMessage);
    if (fresh.length) this.memory.touch(fresh.map((m) => m.id));
    return fresh;
  }

  relevantSkills(skills, text) {
    const query = normalize(text);
    const tokens = new Set(query.split(/[^a-z0-9]+/).filter((word) => word.length > 3));
    return skills.filter((skill) => {
      const name = normalize(skill.name);
      if (name && query.includes(name)) return true;
      const description = new Set(normalize(skill.description || '').split(/[^a-z0-9]+/).filter((word) => tokens.has(word)));
      return description.size >= 2;
    }).slice(0, 4);
  }

  memoryNote(text, prefetched) {
    const found = prefetched || this.memoryMatches(text);
    if (!found.length) return null;
    found.forEach((m) => this.sentMemoryIds.add(m.id));
    // cada memória entra curta (fica na conversa e é relida em todo turno): 300 + 150 caracteres
    const cut = (s, n) => {
      const t = String(s || '').replace(/\s+/g, ' ').trim();
      return t.length > n ? t.slice(0, n - 1) + '…' : t;
    };
    return `[Apotheosys, memórias que podem ajudar nesta mensagem:\n${found.map((m) => `- ${cut(m.text, 300)}${m.context ? ` (útil quando: ${cut(m.context, 150)})` : ''}`).join('\n')}]`;
  }

  async ensureProviders() {
    if (this.detecting) return this.detecting;
    const known = Object.values(this.providers);
    if (known.length && known.every((x) => x.status !== 'checking')) return;
    await this.refreshProviders();
  }

  async quickAiExes() {
    await (this.parent || this)._modelPolicyUpdate;
    await this.ensureProviders();
    const build = () => {
      const c = config();
      return {
        modelPolicy: this.modelPolicy(),
        modelCatalog: this.modelCatalog(),
        claudeExe: this.connected('claude') ? PROVIDERS.claude.exe(c) : null,
        agyExe: this.connected('gemini') ? PROVIDERS.gemini.exe(c) : null,
        gptExe: this.connected('gpt') ? PROVIDERS.gpt.exe(c) : null,
        order: ['gemini', 'claude', 'gpt'],
        quotaStatus: id => this.quota(id),
      };
    };
    let exes = build();
    if (!exes.claudeExe && !exes.agyExe && !exes.gptExe) {
      await this.refreshProviders();
      exes = build();
    }
    if (!exes.claudeExe && !exes.agyExe && !exes.gptExe) {
      throw new Error('nenhuma IA conectada. Conecte o Claude, o Gemini ou o GPT no painel IAs');
    }
    return exes;
  }

  mentionables() {
    const cwd = workspaceCwd();
    const kbCwd = hasProjectWorkspace() ? cwd : null;
    const k = this.kbConfig();
    const list = [];
    if (this.helperAvailable('claude') && !modelPolicy.restricted(this.modelPolicy(), 'claude')) {
      this.agents.list(cwd).forEach((a) => list.push({ kind: 'agent', name: a.name, description: a.description }));
    }
    ['claude', 'gemini', 'gpt'].forEach((id) => {
      if (this.helperAvailable(id)) list.push({ kind: 'ia', name: id, description: `Usar o ${PROVIDERS[id].name} como agente` });
    });
    if (config().get('browser.enabled', true) !== false) list.push({ kind: 'tool', name: 'browser', description: 'Controlar o navegador (abrir aba, navegar, ler, clicar, digitar, print)' });
    if (k.skillsOn) this.skills.list(kbCwd, k.disabledSkills).filter((s) => s.enabled).forEach((s) => list.push({ kind: 'skill', name: s.name, description: s.description }));
    return list;
  }

  postMentions() {
    this.post({ type: 'mentions', list: this.mentionables() });
  }

  mentionsNote(text) {
    const names = [...new Set((String(text).match(/(^|\s)@([\w.-]+)/g) || []).map((m) => m.trim().slice(1)))];
    if (!names.length) return null;
    const all = this.mentionables();
    const lead = this.orchestrator.split(':')[0];
    const delegation = id => lead === 'unified' ? `a ponte para ${PROVIDERS[id].name} anunciada nesta sessão` : bridgeCall(lead, id);
    const lines = [];
    names.forEach((n) => {
      const it = all.find((x) => x.name.toLowerCase() === n.toLowerCase());
      if (!it) return;
      if (it.kind === 'agent') {
        if (!this.helperAvailable('claude')) return;
        const how = lead === 'claude' ? ' (ferramenta Task, subagent_type)' : ` (use ${delegation('claude')} com agent)`;
        lines.push(`- @${it.name}: o usuário chamou este agente pelo nome. Delegue a parte que cabe a ele para o agente "${it.name}"${how}.`);
      } else if (it.kind === 'ia') {
        if (!this.helperAvailable(it.name)) return;
        const how = lead === it.name ? 'Faça a parte diretamente.' :
          lead === 'unified' ? `Se essa IA já conduz o pedido, faça a parte diretamente. Caso contrário, use ${delegation(it.name)}.` :
          `Delegue com ${delegation(it.name)}.`;
        lines.push(`- @${it.name}: o usuário quer o ${PROVIDERS[it.name].name} trabalhando nisso. ${how}`);
      } else if (it.kind === 'tool' && it.name === 'browser') {
        lines.push('- @browser: o usuário quer que você use o navegador conectado (servidor "apotheosys-browser"). Comece com browser_status ou browser_new_tab, leia com browser_snapshot e aja com browser_click, browser_type e browser_navigate. Faça você mesmo, sem delegar.');
      } else lines.push(`- @${it.name}: use a skill "${it.name}" (carregue com skill_load e siga).`);
    });
    return lines.length ? `[Apotheosys, menções do usuário nesta mensagem (obrigatório respeitar):\n${lines.join('\n')}]` : null;
  }

  async runCommand(name, arg) {
    const hasProj = hasProjectWorkspace();
    const kbCwd = hasProj ? workspaceCwd() : null;
    const scope = hasProj ? 'project' : 'global';
    arg = String(arg || '').trim();
    const note = (text) => this.post({ type: 'note', text });
    switch (name) {
      case 'nova':
        return this.newChat();
      case 'conversas':
        return this.pickHistory();
      case 'exportar':
        return this.exportSession();
      case 'context':
      case 'contexto':
        return note(this.contextReport());
      case 'voltar-sessao':
        return this.undoRotation();
      case 'compact':
      case 'compactar':
        // /compact <foco>: o resumo preserva isso com prioridade
        return this.compactConversation(arg ? { focus: arg } : undefined);
      case 'regra':
      case 'regra-global':
      case 'lembrar':
      case 'lembrar-global':
      case 'skill': {
        if (!arg) return note(`Use /${name} seguido do texto.`);
        const action = name.startsWith('regra') ? 'addRule' : name.startsWith('lembrar') ? 'addMemory' : 'createSkill';
        const sc = name.endsWith('-global') || name === 'skill' ? 'global' : scope;
        const key = { addRule: 'rule', addMemory: 'memory', createSkill: 'skill' }[action];
        note({ rule: 'Validando a regra…', memory: 'Guardando na memória…', skill: 'Escrevendo a skill…' }[key]);
        const r = (await this.kbAction({ action, text: arg, scope: sc })) || { ok: false, message: 'sem resposta' };
        return note(`${r.ok ? '' : 'Não deu: '}${r.message}${r.ok ? ` (${sc === 'project' ? 'deste projeto' : 'global'})` : ''}`);
      }
      case 'memoria': {
        const found = arg ? this.memory.search(kbCwd, { query: arg, limit: 8, minScore: 0.5 }) : this.memory.all(kbCwd).slice(-8);
        if (!found.length) return note(arg ? `Nada na memória sobre "${arg}".` : 'A memória está vazia.');
        return note(`Memória${arg ? ` sobre "${arg}"` : ''}:\n${found.map((m) => `• ${m.text} [${(m.tags || []).join(', ')}]`).join('\n')}`);
      }
      case 'regras':
        return this.openRules();
      case 'editor':
        return this.parent && this.docked ? this.parent.undockToEditor(this) : this.openInEditor();
    }
  }

  sessionMarkdown(s) {
    const out = [`# ${s.title || 'Conversa'}`, '', `_${new Date(s.created).toLocaleString('pt-BR')} · ${s.orchestratorName || ''} · ${s.cwd || ''}_`, ''];
    let text = '';
    const flush = () => {
      if (text.trim()) out.push(text.trim(), '');
      text = '';
    };
    (s.events || []).forEach((e) => {
      if (e.type === 'user') {
        flush();
        const extra = (e.label ? `\n\n_anexo: ${e.label}_` : '') + (e.images ? `\n\n_${e.images} imagem(ns)_` : '');
        out.push('## Você', '', e.text + extra, '', `## ${s.orchestratorName || 'Orquestrador'}`, '');
      } else if (e.type === 'update') {
        const u = e.update || {};
        if (u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text') text += u.content.text;
        else if (u.sessionUpdate === 'tool_call' && /^(agent|gemini|claude|gpt)$/.test(u.kind || '')) {
          flush();
          const ri = u.rawInput || {};
          out.push(`> **Agente ${ri.subagent_type || u.kind}**: ${ri.description || u.title || ''}`, '');
        }
      } else if (e.type === 'note') {
        flush();
        out.push(`> _${e.text}_`, '');
      }
    });
    flush();
    return out.join('\n');
  }

  async exportSession() {
    this.saveSession();
    if (!this.session || !this.session.events.some((e) => e.type === 'user')) {
      vscode.window.showInformationMessage('Essa conversa ainda está vazia.');
      return;
    }
    const doc = await vscode.workspace.openTextDocument({ content: this.sessionMarkdown(this.session), language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  cwd() {
    return workspaceCwd();
  }

  openRules() {
    this.rulesPanel.show();
  }

  postKb() {
    this.postMentions();
    if (this.rulesPanel.panel) this.rulesPanel.state();
    const hasProj = hasProjectWorkspace();
    const kbCwd = hasProj ? workspaceCwd() : null;
    const k = this.kbConfig();
    const rulesList = this.rules.list(kbCwd);
    const skillsList = this.skills.list(kbCwd, k.disabledSkills);
    this.post({
      type: 'kb',
      config: k,
      hygiene: kbHygiene({ rules: rulesList, skills: skillsList }),
      rules: rulesList,
      memories: this.memory
        .all(kbCwd)
        .sort((a, b) => (b.updated || b.created) - (a.updated || a.created))
        .slice(0, 500),
      topics: this.memory.topics(kbCwd).slice(0, 40),
      skills: skillsList,
      hasProject: hasProj,
    });
  }

  async kbAction(m) {
    const hasProj = hasProjectWorkspace();
    const kbCwd = hasProj ? workspaceCwd() : null;
    const c = config();
    const busy = (key, on) => this.post({ type: 'kbBusy', key, on });
    const res = await this.kbActionInner(m, kbCwd, hasProj, c, busy);
    this.postKb();
    return res || { ok: true, message: '' };
  }

  async kbActionInner(m, cwd, hasProject, c, busy) {
    const wantedProject = m.scope === 'project';
    const effectiveScope = wantedProject && hasProject ? 'project' : 'global';
    const forcedGlobal = wantedProject && !hasProject;
    const emit = (key, ok, message) => {
      this.post({ type: 'kbResult', key, ok, message });
      return { ok, message };
    };
    switch (m.action) {
      case 'addRule': {
        const text = String(m.text || '').trim();
        if (!text) return { ok: false, message: 'Regra vazia.' };
        busy('rule', true);
        try {
          const j = await quickAI(validateRulePrompt(text, this.rules.active(cwd)), await this.quickAiExes());
          if (!j || !j.valida) {
            return emit('rule', false, (j && j.motivo) || 'A IA não aprovou a regra.');
          }
          const rule = this.rules.add(cwd, {
            text: String(j.regra || text).trim(),
            scope: effectiveScope,
            original: text,
            category: j.categoria,
          });
          if (rule.duplicate) {
            return emit('rule', false, `Essa regra já existe: ${rule.text}`);
          }
          const msg = forcedGlobal ? `Sem pasta de projeto aberta: regra salva como global (${rule.text}).` : `Regra ativa: ${rule.text}`;
          return emit('rule', true, msg);
        } catch (e) {
          return emit('rule', false, `Não consegui validar agora (${e.message}).`);
        } finally {
          busy('rule', false);
        }
      }
      case 'ruleToggle':
        this.rules.update(cwd, m.id, { enabled: !!m.enabled });
        return { ok: true, message: '' };
      case 'ruleScope':
        if (wantedProject && !hasProject) {
          return emit('rule', false, 'Abra uma pasta de projeto para usar o escopo deste projeto.');
        }
        this.rules.update(cwd, m.id, { scope: effectiveScope });
        return { ok: true, message: '' };
      case 'ruleRemove':
        this.rules.remove(cwd, m.id);
        return { ok: true, message: '' };
      case 'addMemory': {
        const text = String(m.text || '').trim();
        if (!text) return { ok: false, message: 'Memória vazia.' };
        busy('memory', true);
        try {
          let tags = [];
          let context = '';
          try {
            const j = await quickAI(tagMemoryPrompt(text, this.memory.topics(cwd).map((t) => t.tag)), await this.quickAiExes());
            tags = (j && j.etiquetas) || [];
            context = (j && j.contexto) || '';
          } catch (e) {
            this.output.appendLine(`[memória] etiquetas pela IA falharam: ${e.message}`);
          }
          const saved = this.memory.save(cwd, { text, tags, context, scope: effectiveScope, source: 'usuario' });
          const baseMsg = saved.merged ? 'Já existia uma parecida; atualizei.' : 'Memória guardada.';
          const msg = forcedGlobal ? `Sem pasta de projeto aberta: salva como global. ${baseMsg}` : baseMsg;
          return emit('memory', true, msg);
        } catch (e) {
          return emit('memory', false, e.message);
        } finally {
          busy('memory', false);
        }
      }
      case 'memoryRemove':
        this.memory.remove(cwd, m.id);
        return { ok: true, message: '' };
      case 'skillToggle': {
        const off = new Set(c.get('skills.disabled', []) || []);
        if (m.enabled) off.delete(m.name);
        else off.add(m.name);
        await c.update('skills.disabled', [...off], vscode.ConfigurationTarget.Global);
        return { ok: true, message: '' };
      }
      case 'addSkill':
      case 'createSkill': {
        const text = String(m.text || '').trim();
        if (!text) return { ok: false, message: 'Descrição da skill vazia.' };
        busy('skill', true);
        try {
          const j = await quickAI(draftSkillPrompt(text), await this.quickAiExes());
          if (!j || !j.nome || !j.instrucoes) throw new Error('a IA não conseguiu montar a skill');
          const name = this.skills.create(cwd, { name: j.nome, description: j.descricao, body: j.instrucoes, scope: effectiveScope });
          const msg = forcedGlobal ? `Sem pasta de projeto aberta: skill "${name}" criada como global.` : `Skill "${name}" criada.`;
          return emit('skill', true, msg);
        } catch (e) {
          return emit('skill', false, e.message);
        } finally {
          busy('skill', false);
        }
      }
      case 'skillRemove':
        try {
          this.skills.remove(cwd, m.name);
          return { ok: true, message: '' };
        } catch (e) {
          return emit('skill', false, e.message);
        }
      case 'skillOpen': {
        const s = this.skills.list(cwd).find((x) => x.name === m.name);
        if (s) await vscode.window.showTextDocument(vscode.Uri.file(s.file), { preview: true });
        return { ok: true, message: '' };
      }
      case 'config': {
        const KEYS = { rulesOn: 'rules.enabled', memoryOn: 'memory.enabled', autoSave: 'memory.autoSave', perMessage: 'memory.perMessage', skillsOn: 'skills.enabled' };
        for (const [k, v] of Object.entries(m.patch || {})) if (KEYS[k]) await c.update(KEYS[k], v, vscode.ConfigurationTarget.Global);
        return { ok: true, message: '' };
      }
    }
    return { ok: true, message: '' };
  }

  subLimits() {
    const c = config();
    return {
      maxMinutes: Number(c.get('subagents.maxMinutes', 10)) || 0,
      maxSteps: Number(c.get('subagents.maxSteps', 80)) || 0,
      autoKill: c.get('subagents.autoKill', false) === true,
    };
  }

  onSubagents(list, engineId) {
    this.agySubs = list;
    const limited = this.onSubagentLimit(list, engineId);
    this.agySubs = list.map(sub => sub.status === 'running' && this.subsHalted?.has(sub.id) ? { ...sub, status: 'killed' } : sub);
    if (limited) return;
    this.checkAgentHold();
    for (const [id, isAsync] of this.runningAgents) if (isAsync) this.runningAgents.delete(id);
    const lim = this.subLimits();
    list.forEach((sub) => {
      if (sub.status !== 'running' || this.subWarned.has(sub.id) || (this.subsHalted && this.subsHalted.has(sub.id))) return;
      const mins = (Date.now() - (sub.startedAt || Date.now())) / 60000;
      const overTime = lim.maxMinutes && mins > lim.maxMinutes;
      const overSteps = lim.maxSteps && sub.steps > lim.maxSteps;
      if (!overTime && !overSteps) return;
      this.subWarned.add(sub.id);
      const why = `${Math.round(mins)} min e ${sub.steps} passos${sub.activity ? `, agora em ${sub.activity}` : ''}`;
      if (lim.autoKill) {
        this.post({ type: 'note', text: `O subagente "${sub.role}" passou do limite (${why}). Encerrando sozinho, como está nas configurações.` });
        this.killSubagent(sub.id, true).catch((e) => this.postError(e));
        return;
      }
      this.post({ type: 'note', text: `Atenção: o subagente "${sub.role}" já está com ${why}. Pode estar preso numa busca sem fim.` });
      vscode.window.showWarningMessage(`Apotheosys: o subagente "${sub.role}" está rodando há ${why}.`, 'Encerrar', 'Deixar rodar').then((a) => {
        if (a === 'Encerrar') this.killSubagent(sub.id, true).catch((e) => this.postError(e));
      });
    });
    this.hub.schedule();
  }

  onSubagentLimit(list, engineId, { keepTurn = false } = {}) {
    this.subLimitSeen = this.subLimitSeen || new Set();
    const occurrence = sub => `${sub.id}:${sub.failedAt || sub.resetAt || 0}`;
    const hit = list.filter(sub => sub.status === 'failed' && sub.limit && !this.subLimitSeen.has(occurrence(sub)) &&
      (!this.turnRunning || !sub.failedAt || !this.turnAgentStarted || sub.failedAt >= this.turnAgentStarted));
    if (!hit.length) return false;
    hit.forEach(sub => this.subLimitSeen.add(occurrence(sub)));
    const windows = new Map();
    const protectedQuota = hit.every(sub => sub.quotaProtection);
    for (const sub of hit) {
      const key = sub.quotaKey || (/claude|gpt/i.test(sub.model || '') ? 'agy3p' : /gemini/i.test(sub.model || '') ? 'gemini' : QUOTA_OF[engineId] || 'gemini');
      windows.set(key, Math.max(windows.get(key) || 0, Number(sub.resetAt) || 0) || null);
    }
    for (const [key, until] of windows) this.forceExhausted(key, protectedQuota ? 'margem de cota atingida por agente' : 'subagente parou por falta de cota', until);
    const names = hit.map(sub => `"${sub.role || 'Subagente'}"`).join(', ');
    const quotas = [...windows].map(([key, until]) => `${QUOTA_NAME[key]}${until ? ` (volta ${untilText(until)})` : ''}`).join(', ');
    const notice = `${protectedQuota ? `A margem de cota de ${quotas} foi atingida.` : `A cota de ${quotas} acabou.`} ${hit.length === 1 ? `O agente ${names} parou.` : `Os agentes ${names} pararam.`}`;
    this.output.appendLine(`[agentes] ${notice}`);
    if (keepTurn) {
      this.post({ type: 'note', text: `${notice} O resultado desta frente ficou disponível para a consolidação.` });
      this.hub.schedule();
      return true;
    }
    const others = list.filter((s) => s.status === 'running');
    this.subsHalted = new Set([...(this.subsHalted || []), ...others.map((s) => s.id)]);
    const canResume = this.turnRunning && this.activeRequest && !this.cancelPending;
    if (canResume && this.limitsConfig().autoSwitch) {
      const pending = this.subagentQuotaInterrupt;
      this.subagentQuotaInterrupt = { keys: [...new Set([...(pending?.keys || []), ...windows.keys()])], notice: [pending?.notice, notice].filter(Boolean).join(' ') };
      if (!pending) this.stopAgentQuotaWait();
      this.hub.schedule();
      return true;
    }
    const wasHolding = !!this.agentHold;
    if (this.turnRunning || this.autoTurn) this.cancelPending = true;
    this.stopAgentQuotaWait();
    this.post({
      type: 'note',
      text:
        `${notice} O progresso nos arquivos foi preservado. ` +
        (canResume ? 'A troca automática está desativada.' : 'O trabalho pode ser retomado em outro pedido.'),
    });
    if (wasHolding && !this.turnRunning && !this.autoTurn) {
      this.busy = false;
      this.post({ type: 'busy', busy: false });
      this.drainNext();
    }
    this.hub.schedule();
    return true;
  }

  stopAgentQuotaWait() {
    const engine = this.engine;
    if (!this.agentHold && this.synthesizingAgents) this.post({ type: 'update', update: { sessionUpdate: 'agent_wait', pending: 0 } });
    if (engine && (this.turnRunning || this.autoTurn)) {
      queueMicrotask(() => {
        if (this.engine !== engine) return;
        const autonomous = !this.turnRunning && this.autoTurn && !this.autoTurn.finishing;
        this.stopAfterDelegation();
        if (autonomous) {
          this.post({ type: 'busy', busy: false });
          this.drainNext({ wasCancelled: true });
        }
      });
      if (!this.agentHold) {
        try { engine.cancel(); } catch {}
      }
    }
    this.clearAgentHold('quota');
  }

  async finishTurnAfterSubagentQuota(engine, result, blocks, text) {
    try {
      if (!this.subagentQuotaInterrupt) result = await this.finishDelegatedTurn(engine, result);
    } catch (error) {
      if (!this.subagentQuotaInterrupt) throw error;
    }
    const quota = this.subagentQuotaInterrupt;
    if (!quota) return result;
    result = this.withAutonomousUsage(result);
    this.subagentQuotaInterrupt = null;
    if (this.cancelPending) {
      this.stopAfterDelegation();
      return { ...result, stopReason: 'cancelled' };
    }

    const unified = engine.kind === 'unified';
    const member = unified ? engine.plan(text).order.find(step => !quota.keys.includes(QUOTA_OF[step.engine]))?.engine : null;
    const choices = unified ? [] : this.orchestratorChoices();
    const currentQuota = quotaOf(this.orchestrator);
    const currentAllowed = choices.some(choice => choice.value === this.orchestrator) && !quota.keys.includes(currentQuota) && !this.quota(currentQuota).exhausted;
    const model = unified ? null : currentAllowed ? this.orchestrator : pickFallback(this.orchestrator, choices, key => this.quota(key), quota.keys);
    if (!member && !model) {
      this.stopAfterDelegation();
      this.post({ type: 'note', text: `${quota.notice} Nenhuma IA permitida com cota está disponível para retomar. O progresso nos arquivos foi preservado.` });
      return { ...result, stopReason: 'error' };
    }

    const files = [...this.turnFiles].slice(0, 20);
    const partial = this.turnText.trim().slice(0, 1500);
    const context = !unified && this.transcript.length ? this.handoffText(text, { intro: 'você está assumindo esta conversa após o limite de cota de um agente' }) : '';
    const note = `[Apotheosys: retome o pedido original abaixo. ${quota.notice} ` +
      `Neste pedido, evite rotas que usam a cota de ${quota.keys.map(key => QUOTA_NAME[key]).join(', ')}. ` +
      'Confira o estado atual do projeto, inclusive o que os agentes já salvaram. Termine apenas o que ficou pendente e verifique o resultado. Preserve operações e alterações já concluídas.]' +
      (files.length ? `\nArquivos que apareceram no turno: ${files.join(', ')}` : '') +
      (partial ? `\nTrecho do que já foi dito: ${partial}` : '') + (context ? `\n\n${context}` : '');
    const previous = this.orchestrator;
    if (model) this.orchestrator = model;
    try {
      await this.swapEngine(() => this.start(null, true));
      const reserve = this.engine;
      if (this.cancelPending) return { ...result, stopReason: 'cancelled' };
      if (!reserve || !this.engineUsesModelPolicy(reserve) || (member && reserve.kind !== 'unified') || (model && this.orchestrator !== model)) {
        throw new Error('A IA escolhida para retomar ficou indisponível.');
      }
      if (model && model !== previous) {
        this.fallback = { from: quota.keys.map(key => QUOTA_NAME[key]).join(', '), reason: 'cota de um agente', until: this.quota(quota.keys[0]).until };
        this.postSession();
      } else if (unified) this.unifiedFailover = true;
      this.post({ type: 'note', text: `${quota.notice} Retomando automaticamente com ${member ? ENGINE_NAME[member] : this.orchestratorName()}.` });
      const options = member ? { onlyEngine: member } : undefined;
      const resumed = await this.watchAgentOperation(reserve, () => reserve.prompt([{ type: 'text', text: note }, ...blocks], options));
      const usage = combineTurnUsage(result?.usage, resumed?.usage, result?.engine || engine.kind, resumed?.engine || reserve.kind);
      result = { ...resumed, usage };
      if (!this.subagentQuotaInterrupt) result = await this.finishDelegatedTurn(reserve, result, options);
      if (!this.subagentQuotaInterrupt) {
        this.handoff = null;
        this.resumedFrom = null;
        this.steerNote = null;
        return result;
      }
    } catch (error) {
      if (this.unconfirmedAgents && !this.subagentQuotaInterrupt && !this.cancelPending) return { ...result, stopReason: 'error' };
      if (!this.subagentQuotaInterrupt && !this.cancelPending) {
        if (model && !this.engine) this.orchestrator = previous;
        throw error;
      }
    }
    const stopped = this.subagentQuotaInterrupt;
    result = this.withAutonomousUsage(result);
    this.stopAfterDelegation();
    if (this.cancelPending) return { ...result, stopReason: 'cancelled' };
    this.post({ type: 'note', text: `${stopped.notice} A retomada parou. O progresso nos arquivos foi preservado.` });
    return { ...result, stopReason: 'error' };
  }

  backgroundNote() {
    const running = this.agySubs.filter((x) => x.status === 'running');
    if (!running.length) return null;
    const list = running
      .map((x) => `- "${x.role}" (${x.steps} passos, ${Math.max(1, Math.round((Date.now() - (x.startedAt || Date.now())) / 60000))} min${x.activity ? `, agora em ${x.activity}` : ''})`)
      .join('\n');
    return `[Apotheosys: ainda rodando em segundo plano:\n${list}\nVeja se eles ainda servem para a mensagem abaixo. Se não servirem, encerre com manage_subagents (kill) antes de seguir.]`;
  }

  async killAllSubagents() {
    const running = this.agySubs.filter((x) => x.status === 'running');
    if (!running.length) return;
    const ok = await vscode.window.showWarningMessage(
      `Encerrar ${running.length === 1 ? 'o subagente' : `os ${running.length} subagentes`} rodando em segundo plano?`,
      { modal: true, detail: running.map((x) => x.role).join(', ') },
      'Encerrar'
    );
    if (ok !== 'Encerrar') return;
    for (const sub of running) this.pendingKills.add(sub.id);
    if (this.agentHold) await this.stopHeldSubagents();
    else if (!this.busy) this.flushKills();
  }

  async stopHeldSubagents() {
    const hold = this.agentHold;
    if (!hold || hold.stopping || !this.engine?.killSubagent) return;
    const targets = this.agySubs.filter((sub) => sub.status === 'running' && this.pendingKills.has(sub.id));
    if (!targets.length) return;
    targets.forEach((sub) => this.pendingKills.delete(sub.id));
    hold.stopping = true;
    const engine = this.engine;
    try {
      const result = await this.watchAgentOperation(engine, () => engine.killSubagent(targets.length === 1 ? targets[0] : targets), 'kill');
      this.agentAutonomousUsage = combineTurnUsage(this.agentAutonomousUsage, result?.usage);
    } catch (e) {
      if (hold === this.agentHold) this.postError(e);
    } finally {
      hold.stopping = false;
      if (hold === this.agentHold) {
        this.checkAgentHold();
        if (this.pendingKills.size) void this.stopHeldSubagents();
      }
    }
  }

  async killSubagent(id, confirmed, drainOpts) {
    const sub = this.agySubs.find((x) => x.id === id);
    if (!sub || sub.status !== 'running') {
      if (drainOpts) this.drainNext(drainOpts);
      return;
    }
    if (!this.engine || !this.engine.killSubagent) {
      vscode.window.showInformationMessage('Só dá para encerrar subagentes do Gemini com o Gemini como orquestrador.');
      if (drainOpts) this.drainNext(drainOpts);
      return;
    }
    if (!confirmed) {
      const ok = await vscode.window.showWarningMessage(`Encerrar o subagente "${sub.role}"?`, { modal: true, detail: 'O orquestrador encerra ele e conta o que ele já tinha descoberto.' }, 'Encerrar');
      if (ok !== 'Encerrar') return;
    }
    if (this.agentHold) {
      this.pendingKills.add(id);
      await this.stopHeldSubagents();
      return;
    }
    if (this.busy) {
      this.pendingKills.add(id);
      this.post({ type: 'note', text: `Vou encerrar "${sub.role}" assim que o orquestrador terminar a resposta atual.` });
      return;
    }
    this.post({ type: 'note', text: `Encerrando o subagente "${sub.role}"…` });
    this.busy = true;
    this.cancelPending = false;
    this.unconfirmedAgents = false;
    this.post({ type: 'busy', busy: true });
    const engine = this.engine;
    let wasCancelled = false;
    try {
      this.turnText = '';
      const res = await this.watchAgentOperation(engine, () => engine.killSubagent(sub), 'kill');
      wasCancelled = this.cancelPending || res?.stopReason === 'cancelled';
      this.post({ type: 'turnEnd', stopReason: wasCancelled ? 'cancelled' : res?.stopReason, usage: res?.usage, model: this.orchestratorName(), engine: res?.engine || engine.kind });
    } catch (e) {
      wasCancelled = this.cancelPending;
      this.post({ type: 'turnEnd', stopReason: wasCancelled ? 'cancelled' : 'error', agentsSettled: true });
      if (!wasCancelled && !this.unconfirmedAgents) throw e;
    } finally {
      this.cancelPending = false;
      this.busy = false;
      this.post({ type: 'busy', busy: false });
      this.saveSession();
      this.drainNext({ ...drainOpts, wasCancelled: wasCancelled || drainOpts?.wasCancelled, hadError: this.unconfirmedAgents || drainOpts?.hadError });
    }
  }

  async flushKills(drainOpts) {
    const ids = [...this.pendingKills];
    this.pendingKills.clear();
    const subs = ids.map((id) => this.agySubs.find((x) => x.id === id && x.status === 'running')).filter(Boolean);
    if (!subs.length || !this.engine || !this.engine.killSubagent) {
      this.drainNext(drainOpts);
      return;
    }
    if (subs.length === 1) {
      try {
        await this.killSubagent(subs[0].id, true, drainOpts);
      } catch (e) {
        this.postError(e);
      }
      return;
    }
    this.post({ type: 'note', text: `Encerrando ${subs.length} subagentes: ${subs.map((x) => x.role).join(', ')}…` });
    this.busy = true;
    this.post({ type: 'busy', busy: true });
    try {
      const res = await this.engine.killSubagent(subs);
      this.post({ type: 'turnEnd', stopReason: res && res.stopReason, usage: res && res.usage, model: this.orchestratorName(), engine: (res && res.engine) || (this.engine && this.engine.kind) });
    } catch (e) {
      this.post({ type: 'turnEnd', stopReason: 'error' });
      this.postError(e);
    } finally {
      this.busy = false;
      this.post({ type: 'busy', busy: false });
      this.saveSession();
      this.drainNext(drainOpts);
    }
  }

  limitsConfig() {
    const c = config();
    return { autoSwitch: c.get('limits.autoSwitch', true) !== false, threshold: Number(c.get('limits.threshold', 0.95)) || 0.95 };
  }

  quota(key) {
    const threshold = this.limitsConfig().threshold;
    const st = quotaStatus(key, { subUsage: this.subUsage, live: this.liveLimits, forced: this.forcedLimits, threshold });
    // A trava (erro de limite ou aviso do CLI) não vence uma leitura de uso mais nova que ela: se a
    // leitura real mostra cota sobrando, a trava cai. Antes a IDE dizia "sem cota" por horas ou dias
    // com a conta cheia de uso.
    const f = this.forcedLimits && this.forcedLimits[key];
    if (f && st.exhausted && f.until === st.until) {
      const reading = this.subUsage && this.subUsage[key === 'agy3p' ? 'gemini' : key];
      if (reading && reading.ok !== false && reading.at && f.at && reading.at > f.at + 30000) {
        const real = quotaStatus(key, { subUsage: this.subUsage, live: this.liveLimits, forced: {}, threshold });
        if (!real.exhausted) {
          delete this.forcedLimits[key];
          const member = { claude: 'claude', gpt: 'codex', gemini: 'agy', agy3p: 'agyc' }[key];
          if (this.engine && this.engine.clearCooldown && member) this.engine.clearCooldown(member);
          this.output.appendLine(`[limite] ${QUOTA_NAME[key]} liberado: a leitura de uso mostra cota sobrando (${Math.round((real.worst || 0) * 100)}% na janela mais cheia)`);
          return real;
        }
      }
    }
    return st;
  }

  helperAvailable(id) {
    if (!this.allowedModels(id).length) return false;
    if (this.disabledProviders().has(id) || this.quota(id).exhausted) return false;
    if (this.connected(id)) return true;
    return id === 'gpt' && !!(this.providers.gpt && this.providers.gpt.loggedIn);
  }

  helperKey() {
    return JSON.stringify(this.helperAvailability());
  }

  helperAvailability() {
    return Object.fromEntries(modelPolicy.PROVIDERS.map(id => [id, this.helperAvailable(id)]));
  }

  engineUsesCurrentHelpers(engine) {
    return !engine.opts?.helpers || this.helperKey() === JSON.stringify(engine.opts.helpers);
  }

  // ---------- várias contas de Claude e GPT ----------
  // A fila é desta janela (workspaceState): duas janelas podem usar contas diferentes ao mesmo tempo.
  // as contas (testes trocam por uma pasta temporária)
  acctStore() {
    return (this.parent || this).accountStoreOverride || accountStore;
  }

  // Claude e GPT: fila e conta da vez de cada janela (workspaceState).
  // Gemini: da máquina (globalState), porque o agy tem um login só para a máquina toda.
  accountState(provider) {
    const root = this.parent || this;
    return (root.context && (provider === 'gemini' ? root.context.globalState : root.context.workspaceState)) || null;
  }

  accountQueue(provider) {
    const st = this.accountState(provider);
    const saved = ((st && st.get('apotheosys.accountQueue', {})) || {})[provider];
    return orderQueue(this.acctStore().list(provider), saved);
  }

  async saveAccountQueue(provider, queue) {
    const st = this.accountState(provider);
    if (!st) return;
    const all = { ...(st.get('apotheosys.accountQueue', {}) || {}), [provider]: queue };
    await st.update('apotheosys.accountQueue', all);
  }

  // a conta em uso: fica a mesma até bater o limite ou você trocar a fila
  activeAccountId(provider) {
    if (!ACCOUNT_PROVIDERS.includes(provider)) return null;
    const root = this.parent || this;
    root.activeAccounts = root.activeAccounts || {};
    const q = this.accountQueue(provider);
    const st = provider === 'gemini' ? this.accountState(provider) : null;
    let id = st ? st.get('apotheosys.geminiActive') : root.activeAccounts[provider];
    if (!id || !q.includes(id)) id = activeAccount(q, (x) => this.acctStore().isExhausted(provider, x)) || q[0] || MACHINE_ACCOUNT;
    root.activeAccounts[provider] = id;
    return id;
  }

  setActiveAccount(provider, id) {
    const root = this.parent || this;
    root.activeAccounts = root.activeAccounts || {};
    root.activeAccounts[provider] = id || null;
    if (provider === 'gemini') {
      const st = this.accountState('gemini');
      if (st) st.update('apotheosys.geminiActive', id || undefined);
    }
  }

  // ---------- login do Google do agy: guardar e trocar (Windows) ----------
  geminiAccountsSupported() {
    return process.platform === 'win32';
  }

  async agyCred(op, payload) {
    const root = this.parent || this;
    const script = path.join(root.context.extensionPath, 'lib', 'wincred.ps1');
    const r = await proc.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Op', op, '-Target', 'gemini:antigravity'], {
      timeoutMs: 30000,
      input: payload ? JSON.stringify(payload) : undefined,
    });
    if (r.code !== 0) throw new Error(((r.err || r.out || '') + '').trim().slice(0, 300) || 'falha no Gerenciador de Credenciais do Windows');
    return JSON.parse((r.out || '').trim() || '{}');
  }

  // o login fica criptografado no cofre da IDE (SecretStorage), nunca em arquivo comum
  async saveGeminiLogin(id) {
    const c = await this.agyCred('read');
    if (!c.found || !c.blob) return false;
    await (this.parent || this).context.secrets.store(`apotheosys.agyLogin.${id}`, JSON.stringify({ user: c.user, persist: c.persist, blob: c.blob }));
    return true;
  }

  async loadGeminiLogin(id) {
    const s = await (this.parent || this).context.secrets.get(`apotheosys.agyLogin.${id}`);
    if (!s) return false;
    await this.agyCred('write', JSON.parse(s));
    return true;
  }

  // antes de iniciar o agy: põe no lugar o login da conta Google da vez (se mudou desde a última vez)
  async applyGeminiCredential() {
    if (!this.geminiAccountsSupported() || this.acctStore().list('gemini').length < 2) return;
    const st = this.accountState('gemini');
    if (!st) return;
    const want = this.activeAccountId('gemini');
    const applied = st.get('apotheosys.geminiApplied', MACHINE_ACCOUNT);
    if (want === applied) return;
    // guarda o login da conta que sai (o agy pode ter renovado o token dela)
    await this.saveGeminiLogin(applied).catch((e) => this.output.appendLine(`[contas] Gemini: não guardei o login de ${applied}: ${e.message}`));
    if (!(await this.loadGeminiLogin(want))) {
      this.output.appendLine(`[contas] Gemini: a conta ${want} ainda não tem login salvo; seguindo com a atual`);
      return;
    }
    await st.update('apotheosys.geminiApplied', want);
    this.output.appendLine(`[contas] Gemini agora usa a conta "${this.accountLabel('gemini', want)}"`);
  }

  // Login de uma conta Google: guarda o login atual, deixa o agy sem login para o Google pedir a
  // conta nova no navegador, guarda o login novo e devolve o que estava em uso.
  async geminiLoginFlow(id, label) {
    if (!this.geminiAccountsSupported()) {
      vscode.window.showInformationMessage('Várias contas Google no Gemini funcionam no Windows por enquanto.');
      return null;
    }
    const st = this.accountState('gemini');
    const applied = (st && st.get('apotheosys.geminiApplied', MACHINE_ACCOUNT)) || MACHINE_ACCOUNT;
    const before = await this.agyCred('read');
    if (before.found && !(await this.saveGeminiLogin(applied))) throw new Error('não consegui guardar o login atual do Gemini; nada foi alterado');
    await this.agyCred('delete');
    let r = null;
    try {
      r = await this.uiLogin('gemini', undefined, label);
      if (r && !(await this.saveGeminiLogin(id))) r = null;
    } finally {
      // volta o login que estava em uso; a conta nova entra na fila
      if (before.found) await this.loadGeminiLogin(applied).catch((e) => vscode.window.showWarningMessage(`Não consegui devolver o login anterior do Gemini (${e.message}). Entre de novo em Conectar.`));
    }
    return r;
  }

  accountEnv(provider) {
    return this.acctStore().env(provider, this.activeAccountId(provider));
  }

  accountLabel(provider, id = this.activeAccountId(provider)) {
    const a = this.acctStore().get(provider, id);
    return a ? a.label + (a.email && a.email !== a.label ? ` (${a.email})` : '') : '';
  }

  // Bateu o limite: passa para a próxima conta da fila desta janela que tenha cota. Só quando todas
  // as contas daquela IA acabaram é que o Apotheosys troca de IA. Quem chama reinicia o motor.
  rotateAccount(provider, until) {
    if (!ACCOUNT_PROVIDERS.includes(provider)) return false;
    const root = this.parent || this;
    const cur = this.activeAccountId(provider);
    const q = this.accountQueue(provider);
    if (q.length < 2) return false;
    this.acctStore().markExhausted(provider, cur, until || Date.now() / 1000 + 3600);
    const next = activeAccount(q, (x) => this.acctStore().isExhausted(provider, x));
    if (!next || next === cur) return false;
    this.setActiveAccount(provider, next);
    // limites e uso lidos eram da conta anterior
    delete this.forcedLimits[provider];
    if (this.subUsage && this.subUsage[provider]) this.subUsage = { ...this.subUsage, [provider]: undefined };
    if (provider === 'claude') this.liveLimits = {};
    const msg = `${QUOTA_NAME[provider]}: a conta "${this.accountLabel(provider, cur)}" ficou sem cota${until ? `, volta ${untilText(until)}` : ''}. Segui com a conta "${this.accountLabel(provider, next)}".`;
    this.output.appendLine(`[contas] ${msg}`);
    this.post({ type: 'note', text: msg });
    if (config().get('limits.notify', true) !== false) vscode.window.showInformationMessage(msg);
    this.scheduleSideViews();
    this.postProviders();
    return true;
  }

  // Menu "Contas e fila de uso": a ordem é desta janela; setas sobem e descem na fila.
  async manageAccounts(provider) {
    if (!ACCOUNT_PROVIDERS.includes(provider)) {
      const pick = await vscode.window.showQuickPick(
        ACCOUNT_PROVIDERS.map((id) => ({ label: QUOTA_NAME[id], id, description: `${this.accountQueue(id).length} ${this.accountQueue(id).length === 1 ? 'conta' : 'contas'}` })),
        { placeHolder: 'Contas de qual IA?' }
      );
      if (!pick) return;
      provider = pick.id;
    }
    const name = QUOTA_NAME[provider];
    const up = { iconPath: new vscode.ThemeIcon('arrow-up'), tooltip: 'Usar antes (subir na fila)' };
    const down = { iconPath: new vscode.ThemeIcon('arrow-down'), tooltip: 'Usar depois (descer na fila)' };
    const trash = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Remover esta conta' };
    const build = () => {
      const q = this.accountQueue(provider);
      const active = this.activeAccountId(provider);
      const items = q.map((id, i) => {
        const a = this.acctStore().get(provider, id) || { label: id };
        const out = this.acctStore().isExhausted(provider, id);
        const state = id === active ? 'em uso nesta janela' : out ? `sem cota, volta ${untilText(a.exhaustedUntil)}` : '';
        return {
          label: `${i + 1}. ${a.label}`,
          description: [a.email && a.email !== a.label ? a.email : '', a.plan || '', state].filter(Boolean).join(' · '),
          id,
          buttons: [...(i > 0 ? [up] : []), ...(i < q.length - 1 ? [down] : []), ...(a.machine ? [] : [trash])],
        };
      });
      return [
        { label: `Fila de ${name} ${provider === 'gemini' ? 'nesta máquina' : 'nesta janela'} (de cima para baixo)`, kind: vscode.QuickPickItemKind.Separator },
        ...items,
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: `$(add) Adicionar conta de ${name}`, action: 'add' },
      ];
    };
    const qp = vscode.window.createQuickPick();
    qp.title = `Contas de ${name}`;
    qp.placeholder = 'Escolha uma conta para usar agora, fazer login ou renomear. As setas mudam a ordem desta janela.';
    qp.items = build();
    qp.onDidTriggerItemButton(async (e) => {
      const id = e.item.id;
      if (e.button === trash) {
        qp.hide();
        const ok = await vscode.window.showWarningMessage(`Remover a conta "${this.accountLabel(provider, id)}"?`, { modal: true, detail: 'O login dela no Apotheosys é apagado. A conta em si (no site) não é afetada.' }, 'Remover');
        if (ok === 'Remover') {
          this.acctStore().remove(provider, id);
          const root = this.parent || this;
          if (root.activeAccounts && root.activeAccounts[provider] === id) await this.useAccountNow(provider, null);
          this.postProviders();
          this.scheduleSideViews();
        }
        return this.manageAccounts(provider);
      }
      await this.saveAccountQueue(provider, moveInQueue(this.accountQueue(provider), id, e.button === up ? -1 : 1));
      qp.items = build();
      this.postProviders();
      this.scheduleSideViews();
    });
    qp.onDidAccept(async () => {
      const item = qp.selectedItems[0];
      qp.hide();
      if (!item) return;
      if (item.action === 'add') return this.addAccount(provider);
      const a = this.acctStore().get(provider, item.id);
      const acts = [
        { label: provider === 'gemini' ? '$(play) Usar agora' : '$(play) Usar agora nesta janela', act: 'use' },
        ...(a.machine ? [] : [{ label: '$(sign-in) Fazer login nesta conta', description: 'abre o login no navegador', act: 'login' }]),
        { label: '$(edit) Renomear', act: 'rename' },
      ];
      const pick = await vscode.window.showQuickPick(acts, { placeHolder: a.label });
      if (!pick) return;
      if (pick.act === 'use') await this.useAccountNow(provider, item.id);
      else if (pick.act === 'login') this.loginAccount(provider, item.id);
      else if (pick.act === 'rename') {
        const label = await vscode.window.showInputBox({ prompt: 'Nome da conta', value: a.label });
        if (label && label.trim()) this.acctStore().update(provider, item.id, { label: label.trim() });
        this.postProviders();
        this.scheduleSideViews();
      }
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  // ações dos cartões de conta da Central (arrastar, usar agora, + conta, remover)
  async accountAction(m) {
    const [provider, acct] = String(m.id || '').split(':');
    if (!ACCOUNT_PROVIDERS.includes(provider)) return;
    if (m.type === 'addAccount') return this.addAccount(provider);
    if (m.type === 'reorderAccounts') {
      const known = this.accountQueue(provider);
      const order = String(m.order || '').split(',').filter((id) => known.includes(id));
      if (!order.length) return;
      await this.saveAccountQueue(provider, [...order, ...known.filter((id) => !order.includes(id))]);
      // a conta da vez passa a ser a primeira da nova ordem que tiver cota
      const first = activeAccount(this.accountQueue(provider), (x) => this.acctStore().isExhausted(provider, x));
      if (first && first !== this.activeAccountId(provider)) await this.useAccountNow(provider, first);
      this.postProviders();
      this.scheduleSideViews();
      return;
    }
    if (!acct || !this.acctStore().get(provider, acct)) return;
    if (m.type === 'retryAccountUsage') return (this.parent || this).refreshOtherAccountsUsage(true, 0, acct);
    if (m.type === 'useAccount') return this.useAccountNow(provider, acct);
    if (m.type === 'removeAccount') {
      const label = this.accountLabel(provider, acct);
      const ok = await vscode.window.showWarningMessage(`Remover a conta "${label}"?`, { modal: true, detail: 'O login dela no Apotheosys é apagado. A conta em si não é afetada.' }, 'Remover');
      if (ok !== 'Remover') return;
      const wasActive = this.activeAccountId(provider) === acct;
      this.acctStore().remove(provider, acct);
      if (provider === 'gemini') await (this.parent || this).context.secrets.delete(`apotheosys.agyLogin.${acct}`).catch(() => {});
      if (wasActive) await this.useAccountNow(provider, null);
      this.postProviders();
      this.scheduleSideViews();
    }
  }

  async addAccount(provider) {
    const name = QUOTA_NAME[provider];
    if (provider === 'gemini' && !this.geminiAccountsSupported()) {
      vscode.window.showInformationMessage('Várias contas Google no Gemini funcionam no Windows por enquanto.');
      return;
    }
    const label = await vscode.window.showInputBox({ prompt: `Nome para a nova conta de ${name}`, placeHolder: provider === 'gemini' ? 'ex.: pessoal, trabalho, estudos' : 'ex.: trabalho, pessoal 2, cliente X' });
    if (label === undefined) return;
    const a = this.acctStore().add(provider, label);
    await this.saveAccountQueue(provider, this.accountQueue(provider));
    this.loginAccount(provider, a.id);
  }

  // login de uma conta extra pela interface. Claude e GPT: o CLI roda com a pasta daquela conta.
  // Gemini: o agy pede a conta nova no navegador e o login dela fica guardado no cofre da IDE.
  loginAccount(provider, id) {
    const a = this.acctStore().get(provider, id);
    if (!PROVIDERS[provider] || !a) return;
    if (a.machine && provider !== 'gemini') return;
    const go = provider === 'gemini' ? this.geminiLoginFlow(id, a.label) : this.uiLogin(provider, this.acctStore().env(provider, id), a.label);
    go.then(
      (r) => {
        if (!r) {
          // conta nova que nunca logou: não fica na lista
          if (!a.machine && !a.email && !a.checkedAt) this.acctStore().remove(provider, id);
          this.postProviders();
          this.scheduleSideViews();
          return;
        }
        this.acctStore().update(provider, id, { email: r.email || '', plan: r.plan || '', checkedAt: Date.now() });
        const where = provider === 'gemini' ? 'na fila de contas Google' : `na fila de contas de ${PROVIDERS[provider].name} desta janela`;
        vscode.window.showInformationMessage(`A conta "${a.label}" está pronta e entrou ${where}.`);
        this.postProviders();
        this.scheduleSideViews();
      },
      (e) => {
        vscode.window.showWarningMessage(`Não deu para conectar a conta "${a.label}": ${e.message}`);
        this.output.appendLine(`[contas] login de ${a.label}: ${e.message}`);
      }
    );
  }

  // escolhe a conta da vez nesta janela (null = a primeira da fila com cota) e reinicia a IA nela
  async useAccountNow(provider, id) {
    const root = this.parent || this;
    root.activeAccounts = root.activeAccounts || {};
    const prev = this.activeAccountId(provider);
    this.setActiveAccount(provider, id || null);
    const now = this.activeAccountId(provider);
    if (id) this.acctStore().clearExhausted(provider, id);
    // Gemini: troca o login do agy já, para a Central e as leituras de uso mostrarem a conta certa
    if (provider === 'gemini') await this.applyGeminiCredential().catch((e) => this.output.appendLine(`[contas] Gemini: ${e.message}`));
    delete this.forcedLimits[provider];
    if (this.subUsage && this.subUsage[provider]) this.subUsage = { ...this.subUsage, [provider]: undefined };
    if (provider === 'claude') this.liveLimits = {};
    this.postProviders();
    this.scheduleSideViews();
    if (now === prev) return;
    // a sessão da IA é da conta anterior: a nova começa com o resumo da conversa
    const uses = this.orchestrator.startsWith('unified') || quotaOf(this.orchestrator) === provider;
    if (this.engine && uses && !this.busy) {
      if (this.transcript.length) this.handoff = { intro: `você está continuando esta conversa em outra conta de ${QUOTA_NAME[provider]}` };
      await this.swapEngine(() => this.start(null, true)).catch((e) => this.postError(e));
    }
    this.post({ type: 'note', text: `${QUOTA_NAME[provider]} agora usa a conta "${this.accountLabel(provider, now)}" nesta janela.` });
    this.refreshUsage(true);
  }

  forceExhausted(key, reason, until) {
    const prev = this.forcedLimits[key];
    this.forcedLimits[key] = { reason, until: until || Date.now() / 1000 + 3600, at: Date.now() };
    this.output.appendLine(`[limite] ${QUOTA_NAME[key]} travado até ${new Date(this.forcedLimits[key].until * 1000).toLocaleString('pt-BR')}: ${reason}`);
    // confere com a leitura real de uso daqui a pouco: se ainda houver cota, a trava cai (quota())
    const recheck = setTimeout(() => this.refreshUsage(true), 3 * 60 * 1000);
    if (recheck.unref) recheck.unref();
    // uma notificação por bloqueio (não a cada turno que esbarra no mesmo limite)
    if (!prev || prev.until * 1000 < Date.now()) this.notifyLimit(key, this.forcedLimits[key].until);
  }

  notifyLimit(key, until) {
    if (config().get('limits.notify', true) === false) return;
    const host = this.parent || this;
    host._limitNotified = host._limitNotified || {};
    const stamp = Math.round(until / 60);
    if (host._limitNotified[key] === stamp) return;
    host._limitNotified[key] = stamp;
    const others = this.orchestratorChoices().map((c) => quotaOf(c.value)).filter((k, i, a) => k && k !== key && k !== 'unified' && a.indexOf(k) === i && !this.quota(k).exhausted);
    const next = others.length ? `Cota disponível em ${others.map((k) => QUOTA_NAME[k]).join(' / ')}.` : 'Nenhuma outra IA conectada tem cota agora.';
    const when = untilText(until);
    vscode.window.showInformationMessage(`${QUOTA_NAME[key]} sem cota${when ? `, volta ${when}` : ''}. ${next}`, 'Ver uso').then((pick) => {
      if (pick === 'Ver uso') vscode.commands.executeCommand('apotheosys.usage');
    }, () => {});
  }

  async failover(reason, tried) {
    const from = this.orchestrator;
    const fromName = this.orchestratorName();
    const st = this.quota(quotaOf(from));
    const skip = tried ? [...tried] : [];
    const fb = pickFallback(from, this.orchestratorChoices(), (k) => this.quota(k), skip);
    if (!fb) {
      this.post({ type: 'note', text: `${fromName} atingiu o limite (${reason}) e nenhuma outra IA conectada tem limite sobrando agora.${st.until ? ' Volta ' + untilText(st.until) + '.' : ''}` });
      return false;
    }
    const prevFallback = this.fallback;
    const prevHandoff = this.handoff;
    if (tried) {
      tried.add(quotaOf(from));
      tried.add(quotaOf(fb));
    }
    this.orchestrator = fb;
    this.fallback = { from: fromName, reason, until: st.until };
    if (this.transcript.length) this.handoff = { intro: `você está assumindo esta conversa porque ${fromName} atingiu o limite de uso` };
    try {
      await this.swapEngine(() => this.start(null, true));
    } catch (e) {
      this.orchestrator = from;
      this.fallback = prevFallback;
      this.handoff = prevHandoff;
      // start() derruba a engine atual antes de subir a reserva: se a reserva falhou,
      // tenta recuperar a original em vez de deixar o chat sem engine.
      if (!this.engine) {
        try {
          await this.swapEngine(() => this.start(null, true));
        } catch (re) {
          this.output.appendLine(`[limite] não consegui recuperar ${fromName}: ${re.message}`);
        }
      }
      throw e;
    }
    // a reserva começa uma sessão nova; a partir daqui a conversa é compactada mais cedo
    this.turnsSinceCompact = 0;
    this.post({
      type: 'note',
      text: `${fromName} atingiu o limite (${reason}${st.until ? ', volta ' + untilText(st.until) : ''}). Segui com ${this.orchestratorName()} a partir daqui${this.transcript.length ? ', com o resumo da conversa' : ''}.`,
    });
    this.postSession();
    return true;
  }

  handoffText(userText, handoff = this.handoff) {
    if (!handoff) return '';
    // sessão renovada: o pacote é montado agora, com o Estado vivo já atualizado e a busca no
    // Livro feita com o pedido atual
    if (handoff.rotate) {
      const led = this.ledger();
      let pack = '';
      try {
        pack = led ? rehydrationPack(led, userText || '') : '';
      } catch (e) {
        this.output.appendLine(`[renovar] pacote do Livro falhou: ${e.message}`);
      }
      if (pack) {
        return (
          `[Apotheosys: ${handoff.intro}. O histórico completo desta conversa está no Livro da conversa: ` +
          'use conversa_buscar, conversa_ler e conversa_arquivo só se o pedido depender de algo que não está abaixo. ' +
          'Não peça ao usuário para repetir o que está no Livro.]\n\n' +
          `${pack}\n\n[Mensagem atual do usuário:]`
        );
      }
    }
    if (handoff.summary) {
      return `[Apotheosys: ${handoff.intro}.]\n\n${handoff.summary}\n\n[Mensagem atual do usuário:]`;
    }
    if (!this.transcript.length) return '';
    const MAX = 12000;
    const lines = [];
    let size = 0;
    for (let i = this.transcript.length - 1; i >= 0 && size < MAX; i--) {
      const t = this.transcript[i];
      const s = `${t.role === 'user' ? 'Usuário' : 'Orquestrador'}: ${t.text.length > 3000 ? t.text.slice(0, 3000) + '…' : t.text}`;
      lines.unshift(s);
      size += s.length;
    }
    return (
      `[Apotheosys: ${handoff.intro}. ` +
      `Abaixo está o que foi conversado até agora. Continue de onde parou, sem repetir o que já foi feito.]\n\n${lines.join('\n\n')}\n\n[Mensagem atual do usuário:]`
    );
  }

  helperNote() {
    const key = this.helperKey();
    if (key === this.helperNoteKey) return null;
    this.helperNoteKey = key;
    const unavailable = modelPolicy.PROVIDERS.filter(id => !this.helperAvailable(id)).map(id => PROVIDERS[id].name);
    return unavailable.length ? `[Apotheosys: provedores indisponíveis para delegação neste turno: ${unavailable.join(', ')}. Use as rotas disponíveis na sessão.]` : null;
  }

  cancelLocalEngine() {
    if (this.cancelAgentHold()) return;
    // a engine pode estar sendo trocada (failover) ou ainda subindo: o turno confere isto antes
    // de cada envio, então o Parar não se perde
    if (this.turnRunning || this.autoTurn || this.agentOperation) this.cancelPending = true;
    this.gateAbort?.abort();
    this.compactAbort?.abort();
    if (this.verifyAbort) {
      this.verifyAbort.abort();
      this.verifyAbort = null;
    }
    const operation = this.agentOperation;
    if (operation && !operation.cancelTimer) {
      operation.cancelTimer = setTimeout(() => {
        if (this.agentOperation === operation && this.engine === operation.engine) this.stopAfterDelegation();
      }, AGENT_INTERRUPT_MS);
      operation.cancelTimer.unref?.();
    }
    const automatic = this.autoTurn;
    if (!operation && automatic && !automatic.cancelTimer) {
      automatic.cancelTimer = setTimeout(() => {
        if (this.autoTurn === automatic && !automatic.finishing) this.endStalledAutonomousTurn();
      }, AGENT_INTERRUPT_MS);
      automatic.cancelTimer.unref?.();
    }
    try { this.engine?.cancel(); } catch {
      if (automatic && !automatic.finishing) this.endStalledAutonomousTurn();
      else this.stopAfterDelegation();
    }
    this.failPermissions();
  }

  cancel() {
    if (this.singlePerProjectEnabled()) {
      this.projectOrchestrator.cancelChannel(this.channelId).catch(() => {});
      return;
    }
    this.cancelLocalEngine();
  }

  pauseExecution() {
    if (!this.session || (!this.busy && !this.turnRunning) || this.session.paused) return;
    const lastUser = [...(this.session.events || [])].reverse().find((e) => e.type === 'user');
    const request = this.activeRequest || (lastUser && { text: lastUser.text });
    if (!request || !request.text) return;
    this.session.paused = { ...request, at: Date.now(), queue: this.queue.slice() };
    this.queue = [];
    this.postQueue();
    this.clearIdleCompact();
    this.clearPostTurnCompact();
    this.saveSession();
    this.post({ type: 'pauseState', paused: true });
    this.cancel();
    this.post({ type: 'note', text: 'Pausa solicitada. O turno será interrompido; o pedido e o progresso ficam salvos para Continuar, inclusive após recarregar a janela.' });
  }

  async resumePausedExecution() {
    const paused = this.session && this.session.paused;
    if (!paused || this.busy || this.turnRunning) return;
    this.session.paused = null;
    this.queue = [...(paused.queue || []), ...this.queue];
    this.saveSession();
    this.post({ type: 'pauseState', paused: false });
    const text = 'Retome a execução pausada do pedido abaixo, usando o histórico e o Livro deste chat. ' +
      'Confira o estado do que ficou em andamento antes de agir; preserve o que já foi concluído e não repita operações externas já realizadas.\n\nPedido original:\n' + paused.text;
    const attachments = paused.attachments || [];
    this.post({ type: 'userBubble', text: 'Continuar execução pausada', label: 'Retomar', attachments });
    this.postQueue();
    await this.prompt(text, !!paused.attach, paused.label, attachments, { resumePaused: true, editorBlocks: paused.editorBlocks });
  }

  buildPrompt(text, attach, images) {
    const blocks = [{ type: 'text', text }];
    (images || []).forEach((img) => {
      const mime = String((img && img.mimeType) || '').toLowerCase();
      if (img && img.data && ALLOWED_IMG_MIME.has(mime)) blocks.push({ type: 'image', mimeType: mime, data: img.data });
    });
    const ed = attach ? this.validEditor() : null;
    if (!ed) return blocks;
    const doc = ed.document;
    const sel = ed.selection;
    const rel = vscode.workspace.asRelativePath(doc.uri);
    if (!sel.isEmpty) {
      const a = sel.start.line + 1;
      const b = sel.end.line + 1;
      blocks.push({ type: 'resource', resource: { uri: `${rel}#L${a}-L${b}`, mimeType: 'text/plain', text: doc.getText(sel) } });
    } else if (doc.uri.scheme === 'file') {
      blocks.push({ type: 'resource_link', uri: doc.uri.toString(), name: rel });
    } else {
      blocks.push({ type: 'resource', resource: { uri: doc.uri.toString(), mimeType: 'text/plain', text: doc.getText() } });
    }
    return blocks;
  }

  modelPolicyNote() {
    const guidance = modelPolicy.guidance(this.modelPolicy(), this.modelCatalog());
    const revision = guidance ? crypto.createHash('sha256').update(guidance).digest('hex') : '';
    const previous = this.sentModelPolicyRevision !== undefined ? this.sentModelPolicyRevision : this.session && this.session.modelPolicyRevision;
    if (previous === revision || (previous === undefined && !revision)) return null;
    this.sentModelPolicyRevision = revision;
    if (this.session) this.session.modelPolicyRevision = revision;
    return guidance || '[Configuração atualizada: os limites adicionais de modelos anteriores foram removidos. Use o catálogo e as escolhas atuais do Apotheosys.]';
  }

  credentialPolicyNote() {
    const enabled = config().get('security.allowChatCredentials', false) === true;
    const previous = this.sentCredentialPolicy !== undefined ? this.sentCredentialPolicy : this.session && this.session.chatCredentialsEnabled;
    if (enabled === previous || (!enabled && previous !== true)) return null;
    this.sentCredentialPolicy = enabled;
    if (this.session) this.session.chatCredentialsEnabled = enabled;
    return enabled ? credentialGuidance(true) : '[Configuração do usuário alterada: credenciais pelo chat desativadas. Volte a usar o cofre ou o preenchimento manual para credenciais; a permissão anterior desta opção foi revogada.]';
  }

  drainNext(opts) {
    if (this.session && this.session.paused) return;
    if (this.busy || this.drainingEnginePending) return;
    const wasCancelled = !!(opts && opts.wasCancelled);
    const hadError = !!(opts && opts.hadError);
    if (this.pendingKills.size) {
      this.flushKills(opts).catch((e) => this.postError(e));
      return;
    }
    if (this.pendingProviderChanges?.size || this.pendingAccessRestart || this.pendingModelConfig?.size) {
      this.drainingEnginePending = true;
      this.applyEnginePending().finally(() => {
        this.drainingEnginePending = false;
        this.drainNext(opts);
      });
      return;
    }
    if (this.pendingSteer) {
      const steer = this.pendingSteer;
      this.pendingSteer = null;
      this.pendingVerifyFix = null;
      this.steerNote = 'O usuário interrompeu o turno anterior para redirecionar o trabalho. Ajuste imediatamente conforme a nova instrução abaixo, mantendo o contexto anterior.';
      this.post({ type: 'userBubble', text: steer.text, attachments: steer.attachments || [], label: steer.label || null });
      setImmediate(() => this.prompt(steer.text, !!steer.attach, steer.label || null, steer.attachments || [], { editorBlocks: steer.editorBlocks }).catch((e) => this.postError(e)));
      return;
    }
    if (wasCancelled || hadError || this.transcript?.at(-1)?.gateClarification) {
      this.pendingVerifyFix = null;
      return;
    }
    if (this.pendingVerifyFix) {
      const fix = this.pendingVerifyFix;
      this.pendingVerifyFix = null;
      this.post({ type: 'note', text: `Verificação falhou. Iniciando correção automática (ciclo ${fix.cycle}/${fix.maxCycles})…` });
      setImmediate(() => this.prompt(fix.text, false, null, [], { isVerifyFix: true }).catch((e) => this.postError(e)));
      return;
    }
    if (this.queue.length) {
      const next = this.queue.shift();
      this.postQueue();
      this.post({ type: 'userBubble', text: next.text, attachments: next.attachments || [], label: next.label || null });
      setImmediate(() => this.prompt(next.text, !!next.attach, next.label || null, next.attachments || [], { editorBlocks: next.editorBlocks }).catch((e) => this.postError(e)));
    }
  }

  async executeProjectTurn(req, sink, contextNote) {
    if (req.isRemote) throw new Error('A outra janela não transmitiu o histórico isolado deste chat. Continue pela janela que hospeda o projeto; nenhuma sessão de outro chat foi usada.');
    const isSelf = req.channelId === this.channelId;
    const requester = isSelf ? this : [this, ...this.tabs].find((x) => x.channelId === req.channelId) || null;
    // A project queue coordinates execution, not conversation state. Routing all
    // channels through this.engine silently replaced a reopened child's history
    // with the principal chat's session (including its ledger and bridge files).
    if (!requester) throw new Error('O contexto deste chat não está nesta janela. Abra a conversa salva nesta janela antes de continuar; nenhuma sessão de outro chat foi usada.');
    if (requester !== this) {
      this._projectExecutor = requester;
      try {
        return await requester.executeProjectTurn(req, sink, contextNote);
      } finally {
        this._projectExecutor = null;
      }
    }
    this._activeSink = null;
    this._bgSink = null;
    this._activeRequester = requester;
    this._activeChannelId = req.channelId;
    this._activeChannelNote = contextNote || '';
    this.lastTurnStop = null;
    try {
      await this.prompt(req.text, req.attach, req.labelTag, req.images, {
        ...(req.opts || {}),
        _fromOrchestrator: true,
      });
      return { ok: true, text: this.turnText.trim(), stopReason: this.lastTurnStop || undefined };
    } finally {
      this._activeSink = null;
      this._activeRequester = null;
      this._activeChannelId = null;
      this._activeChannelNote = '';
      // o próximo pedido da fila do projeto só começa depois disto: aplica aqui o que ficou
      // esperando a engine ficar livre (troca de acesso ou de IA pedida durante o turno de outro chat)
      await this.applyEnginePending();
    }
  }

  async applyEnginePending() {
    if (this.busy || this.turnRunning) return;
    try {
      const changes = [...(this.pendingProviderChanges?.values() || [])];
      this.pendingProviderChanges?.clear();
      const accessChanged = this.pendingAccessRestart;
      this.pendingAccessRestart = false;
      if (changes.length) {
        const active = this.orchestrator.split(':')[0];
        const ch = changes.find((item) => item.id === active && !item.on) || changes.at(-1);
        await this.applyProviderChange(ch.id, ch.on);
      } else if (accessChanged) await this.restartKeepingChat();
    } catch (e) {
      this.postError(e);
    }
    for (const configId of ['orchestrator', 'effort']) {
      if (!this.pendingModelConfig?.has(configId)) continue;
      const value = this.pendingModelConfig.get(configId);
      this.pendingModelConfig.delete(configId);
      try {
        await this.setConfig(configId, value);
      } catch (e) {
        this.postError(e);
      }
    }
  }

  // arquivo que os bridges ask_* leem para dar à IA consultada a conversa do usuário (só deste chat)
  // Gasto das pontes (ask_claude, ask_gpt, ask_gemini): cada chamada grava uma linha aqui e o turno
  // soma o que entrou desde o último. Sem isso o que os agentes gastam ficava fora dos números.
// ---------- Livro da conversa ----------
  ledgerDir() {
    return path.join(this.storageDir, 'livro');
  }

  ledger() {
    if (config().get('livro.enabled', true) === false || !this.session || !this.session.id) return null;
    try {
      return new Ledger(this.ledgerDir(), this.session.ledgerId || this.session.id);
    } catch {
      return null;
    }
  }

  // o ponteiro e o settings do guarda são deste chat: saem junto com ele. Os que ficaram de uma
  // janela que caiu são apagados na próxima ativação (pruneLedgerPointers)
  removeLedgerPointer() {
    const ptr = this._ledgerPtr;
    if (!ptr) return;
    this._ledgerPtr = null;
    for (const f of [ptr, path.join(this.storageDir, `guard-settings-${path.basename(ptr, '.json')}.json`)]) {
      try {
        fs.rmSync(f, { force: true });
      } catch {}
    }
  }

  pruneLedgerPointers() {
    const old = Date.now() - 3 * 86400000;
    const scan = (dir, re) => {
      try {
        for (const f of fs.readdirSync(dir)) {
          if (!re.test(f)) continue;
          const full = path.join(dir, f);
          if (fs.statSync(full).mtimeMs < old) fs.rmSync(full, { force: true });
        }
      } catch {}
    };
    scan(this.ledgerDir(), /^ptr-[\w-]+\.json$/);
    scan(this.storageDir, /^guard-settings-ptr-[\w-]+\.json$/);
  }

  // apagar a conversa apaga também o Livro dela (pedidos, respostas, resumos e Estado vivo)
  removeLedgerOf(sessionId) {
    try {
      new Ledger(this.ledgerDir(), sessionId).remove();
      new Ledger(this.ledgerDir(), `${sessionId}-isolated`).remove();
    } catch (e) {
      this.output.appendLine(`[livro] não apaguei o Livro de ${sessionId}: ${e.message}`);
    }
  }

  guardLedgerPtr() {
    return config().get('livro.enabled', true) !== false ? this.ledgerPointerFile() : '';
  }

  // arquivo que diz às ferramentas conversa_* qual conversa está aberta neste chat
  ledgerPointerFile() {
    if (!this._ledgerPtr) {
      const dir = this.ledgerDir();
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {}
      this._ledgerPtr = path.join(dir, `ptr-${crypto.randomUUID()}.json`);
    }
    this.writeLedgerPointer();
    return this._ledgerPtr;
  }

  writeLedgerPointer() {
    if (!this._ledgerPtr) return;
    try {
      const id = this.session && (this.session.ledgerId || this.session.id);
      fs.writeFileSync(this._ledgerPtr, JSON.stringify(id ? { dir: this.ledgerDir(), id } : {}));
    } catch {}
  }

  // fim de um pedido: entra no Livro e o Estado vivo é atualizado em segundo plano (IA barata)
  recordLedger(userText, answer, engine, { skipSummary = false } = {}) {
    const led = this.ledger();
    if (!led) return;
    let entry;
    try {
      entry = led.append({ user: userText, answer, files: [...(this.turnFiles || [])], commands: this.turnCommands || [], engine: engine || (this.engine && this.engine.kind) });
    } catch (e) {
      this.output.appendLine(`[livro] não gravei a entrada: ${e.message}`);
      return;
    }
    this.writeLedgerPointer();
    // pedido trivial (resposta curta, nada alterado) não muda o Estado vivo: não gasta uma chamada
    if (skipSummary || (String(answer || '').length < 200 && !entry.files.length)) return;
    // Uma atualização leva ~1 min. Os pedidos que chegam enquanto ela roda esperam juntos e vão
    // todos na próxima chamada (lote), em vez de formar uma fila de chamadas.
    const root = this.parent || this;
    if (!root._ledgerPending) root._ledgerPending = new Map();
    const job = root._ledgerPending.get(led.file) || { led, ns: [] };
    job.ns.push(entry.n);
    root._ledgerPending.set(led.file, job);
    if (root._ledgerDraining) return;
    root._ledgerDraining = true;
    root._ledgerQueue = (async () => {
      try {
        while (root._ledgerPending.size) {
          const [key, next] = root._ledgerPending.entries().next().value;
          root._ledgerPending.delete(key);
          await this.updateLedgerState(next.led, next.ns);
        }
      } finally {
        root._ledgerDraining = false;
      }
    })();
  }

  async updateLedgerState(led, ns) {
    try {
      const all = led.entries();
      // lote grande (muitos pedidos seguidos): os mais recentes; os antigos ficam com o resumo provisório
      const batch = ns
        .slice(-6)
        .map((n) => all.find((e) => e.n === n))
        .filter(Boolean);
      if (!batch.length) return;
      const exes = await this.quickAiExes();
      const j = await quickAI(ledgerUpdatePrompt(led.stateText(), batch), exes);
      applyLedgerUpdate(led, j, batch);
    } catch (e) {
      this.output.appendLine(`[livro] Estado vivo não atualizado: ${e.message}`);
    }
  }

  // espera a atualização do Estado vivo em andamento (com limite), para o pacote não sair atrasado
  async ledgerSettled(maxMs) {
    const root = this.parent || this;
    if (!root._ledgerDraining || !root._ledgerQueue) return true;
    let timer;
    const done = await Promise.race([root._ledgerQueue.then(() => true), new Promise((r) => (timer = setTimeout(() => r(false), maxMs)))]);
    clearTimeout(timer);
    return done;
  }

  bridgeUsageFile() {
    if (this._bridgeUsageFile) return this._bridgeUsageFile;
    const dir = path.join(this.storageDir, 'bridge-usage');
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}
    this._bridgeUsageFile = path.join(dir, `${crypto.randomUUID()}.jsonl`);
    this._bridgeUsageOffset = 0;
    return this._bridgeUsageFile;
  }

  codexAgentEventsFile() {
    const file = this.bridgeUsageFile() + '.agents';
    if (!this._codexAgentEventsTail) this._codexAgentEventsTail = new JsonlTail();
    if (!this._codexAgentEventsTimer) {
      this._codexAgentEventsTimer = setInterval(() => this.flushCodexAgentEvents(), 500);
      if (this._codexAgentEventsTimer.unref) this._codexAgentEventsTimer.unref();
    }
    return file;
  }

  flushCodexAgentEvents() {
    if (!this._bridgeUsageFile || !this._codexAgentEventsTail || !this.engine) return;
    this._codexAgentEventsTail.read(this._bridgeUsageFile + '.agents', (u) => {
      if (u.sessionUpdate === 'codex_agents' && Array.isArray(u.list)) this.onUpdate(this.engine, u);
      if (u.sessionUpdate === 'bridge_agent') this.onDelegatedAgent(u);
    });
  }

  onDelegatedAgent(event) {
    const active = this.turnRunning || this.autoTurn;
    if (active && this.turnAgentStarted && event.startedAt < this.turnAgentStarted) return;
    const agents = this.ownAgents().reverse();
    const matching = agents.find((agent) =>
      agent.bridgeJob === event.id || (!event.parentJob && event.promptKey && !agent.bridgeJob && this.turnAgentIds?.has(agent.id) &&
        agent.nativePromptKey === event.promptKey && agent.engine === event.kind));
    if (!active && (!matching || event.status === 'in_progress')) return;
    const id = matching?.id || `bridge:${event.id}`;
    if (event.status === 'delivered') {
      if (matching) matching.bridgeDelivered = true;
      return;
    }
    const heartbeat = event.status === 'in_progress';
    if (heartbeat && matching && /^(done|failed|stopped|killed|unconfirmed)$/.test(matching.status)) {
      matching.bridgeJob = event.id;
      return;
    }
    if (matching && heartbeat) {
      matching.bridgeHeartbeat = event.at;
      matching.bridgeDetached ||= !!event.detached;
      if (event.deadlineAt) matching.bridgeDeadlineAt = event.deadlineAt;
      if (matching.bridgeJob && !event.activity) return;
    }
    const bridgeStatus = event.status === 'cancelled' ? 'stopped' : event.status;
    const parentAgent = event.parentJob && agents.find((agent) => agent.bridgeJob === event.parentJob);
    const parent = event.parentJob && (parentAgent?.id || `bridge:${event.parentJob}`);
    const extra = { status: bridgeStatus, background: true, bridgeEvent: true,
      agentStats: { startedAt: event.startedAt, ...(event.managed && event.deadlineAt ? { deadlineAt: event.deadlineAt } : {}),
        ...(event.activity ? { activity: event.activity, lastProgressAt: event.at } : {}), ...(!heartbeat ? { durationMs: event.at - event.startedAt } : {}),
        ...(typeof event.workerStarted === 'boolean' ? { workerStarted: event.workerStarted } : {}) },
      ...(parent ? { nativeParentId: parent, delegationScope: event.scope } : {}),
      ...(event.tree ? { delegationTree: true } : {}),
      ...(event.result ? { rawOutput: { output: event.result } } : {}),
    };
    this.onUpdate(this.engine, { sessionUpdate: matching ? 'tool_call_update' : 'tool_call', toolCallId: id,
      kind: event.kind, name: 'Agente delegado', title: event.title, ...extra });
    const entry = this.agentLog.get(id);
    if (entry) {
      entry.bridgeJob = event.id;
      if (event.taskKey) entry.bridgeTaskKey = event.taskKey;
      entry.bridgeManaged ||= !!event.managed;
      entry.bridgeDetached ||= !!event.detached || !!parentAgent?.bridgeDetached;
      if (parent) entry.bridgeDelivered = true;
      entry.bridgeHeartbeat = heartbeat ? event.at : 0;
      if (event.deadlineAt) entry.bridgeDeadlineAt = event.deadlineAt;
      if (event.result) entry.bridgeResult = event.result;
      if (event.status === 'failed' && event.managed && event.recovery?.goal) {
        entry.bridgeRecovery = {
          goal: redactAll(event.recovery.goal), cwd: event.recovery.cwd, mode: event.recovery.mode, files: event.recovery.files,
          failureCode: event.recovery.failureCode, workerStarted: event.workerStarted, quota: event.quota?.key,
        };
      }
    }
    if (event.status === 'failed' && event.quota && /^(claude|gemini|gpt|agy3p)$/.test(event.quota.key)) {
      this.onSubagentLimit([{ id: `bridge:${event.id}`, role: entry?.role || event.title || event.kind,
        status: 'failed', limit: true, quotaKey: event.quota.key, quotaProtection: event.quota.protection, resetAt: event.quota.resetAt, failedAt: event.at }], undefined, { keepTurn: !!event.managed });
    }
  }

  // { claude: { tokens, input, output, cacheRead, cacheWrite, costUsd, calls }, ... } desde a última leitura
  takeBridgeUsage() {
    const file = this._bridgeUsageFile;
    if (!file) return null;
    let raw = '';
    try {
      const st = fs.statSync(file);
      if (st.size <= (this._bridgeUsageOffset || 0)) return null;
      const fd = fs.openSync(file, 'r');
      try {
        const len = st.size - (this._bridgeUsageOffset || 0);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, this._bridgeUsageOffset || 0);
        raw = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
      // só linhas completas; o resto fica para a próxima
      const cut = raw.lastIndexOf('\n') + 1;
      this._bridgeUsageOffset = (this._bridgeUsageOffset || 0) + Buffer.byteLength(raw.slice(0, cut));
      raw = raw.slice(0, cut);
    } catch {
      return null;
    }
    const out = {};
    raw.split('\n').forEach((line) => {
      if (!line.trim()) return;
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        return;
      }
      const k = String(r.engine || 'agente');
      const a = out[k] || (out[k] = { tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, calls: 0, byModel: {}, costIncomplete: false });
      a.input += r.input || 0;
      a.output += r.output || 0;
      a.cacheRead += r.cacheRead || 0;
      a.cacheWrite += r.cacheWrite || 0;
      a.costUsd += r.costUsd || 0;
      a.tokens += (r.input || 0) + (r.output || 0) + (r.cacheRead || 0) + (r.cacheWrite || 0);
      a.calls += 1;
      const model = String(r.model || `${k.toUpperCase()} (modelo não registrado)`);
      const m = a.byModel[model] || (a.byModel[model] = { tokens: 0, costUsd: 0 });
      m.tokens += (r.input || 0) + (r.output || 0) + (r.cacheRead || 0) + (r.cacheWrite || 0);
      if (r.costUsd == null) a.costIncomplete = true;
      else m.costUsd += r.costUsd || 0;
    });
    return Object.keys(out).length ? out : null;
  }

  bridgeContextFile() {
    if (this._bridgeCtxFile) return this._bridgeCtxFile;
    const dir = path.join(this.storageDir, 'bridge-ctx');
    this._bridgeCtxFile = path.join(dir, `${crypto.randomUUID()}.json`);
    // sobras de sessões que fecharam sem dispose (IDE derrubada): apaga as de mais de 2 dias
    if (!ApotheosysProvider._bridgeCtxSwept) {
      ApotheosysProvider._bridgeCtxSwept = true;
      try {
        const old = Date.now() - 2 * 86400000;
        for (const f of fs.readdirSync(dir)) {
          const full = path.join(dir, f);
          if (/\.json(?:\.budget)?$/.test(f) && fs.statSync(full).mtimeMs < old) fs.unlinkSync(full);
        }
      } catch {}
    }
    return this._bridgeCtxFile;
  }

  writeBridgeContext(current, continuation = false) {
    try {
      // turno de outro chat rodando na engine deste (orquestrador único do projeto): vale a conversa de quem pediu
      const src = this._activeRequester && this._activeRequester !== this ? this._activeRequester : this;
      const entries = (src.transcript || [])
        .slice(-24)
        .filter((e) => e && typeof e.text === 'string' && e.text.trim())
        .map((e) => ({ role: e.role === 'user' ? 'user' : 'assistant', text: e.text.length > 4000 ? e.text.slice(0, 4000) + '…' : e.text }));
      if (current) entries.push({ role: 'user', text: current, current: true });
      const file = this.bridgeContextFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const id = (src.session && src.session.id) || src.channelId || 'chat';
      if (!continuation || this._bridgeTurnBudget?.channel !== id) {
        const limit = Math.round(Number(config().get('agents.budget.turnTokens', 4000000))) || 0;
        const offset = fs.statSync(`${file}.budget`, { throwIfNoEntry: false })?.size || 0;
        this._bridgeTurnBudget = { id: crypto.randomUUID(), channel: id, limit, offset };
      }
      fs.writeFileSync(file, JSON.stringify({ id: String(id), entries, budget: this._bridgeTurnBudget }), { mode: 0o600 });
    } catch (e) {
      this.output.appendLine(`[contexto] não gravei o contexto das consultas: ${e.message}`);
    }
  }

  removeBridgeContext() {
    if (!this._bridgeCtxFile) return;
    for (const file of [this._bridgeCtxFile, `${this._bridgeCtxFile}.budget`]) {
      try { fs.unlinkSync(file); } catch {}
    }
    this._bridgeTurnBudget = null;
  }

  async prompt(text, attach, label, images, opts) {
    this.noteUsageActivity();
    text = String(text || '').trim() || ((images || []).length ? 'Veja a imagem.' : '');
    if (!text) return;
    const request = this.queuedRequest(text, attach, label, images, opts?.editorBlocks);
    if (!(opts && opts._fromOrchestrator)) this.noteRedoComplaint(text);
    this.clearIdleCompact();
    this.clearPostTurnCompact();
    if (this.compacting) {
      // compactação de fundo ainda resumindo: desiste dela em vez de fazer o usuário esperar
      if (this.compactBackground && this.compactPhase === 'summary') {
        this.compactAbandoned = true;
        this.compactAbort?.abort();
      }
      else await this.compacting.catch(() => {});
    }
    const isVerifyFix = !!(opts && opts.isVerifyFix);
    const fromOrchestrator = !!(opts && opts._fromOrchestrator);
    if (!isVerifyFix && !fromOrchestrator && !(opts && opts.agentFollowUp)) {
      this.agentFollowUps = 0;
      this.autoTurnsInRow = 0;
      this.verifyFailures = new Set();
    }
    if (this.session && this.session.paused && !this.busy && !this.turnRunning) {
      this.queue = [...(this.session.paused.queue || []), ...this.queue];
      this.session.paused = null;
      this.post({ type: 'pauseState', paused: false });
    }

    if (!fromOrchestrator && this.singlePerProjectEnabled()) {
      if (this.busy) {
        this.queue.push(request);
        this.postQueue();
        return;
      }
      if (!isVerifyFix) {
        this.verifyCycle = 0;
        this.pendingVerifyFix = null;
      }
      this.busy = true;
      this.activeRequest = request;
      this.postLocal({ type: 'busy', busy: true });
      let wasCancelled = false;
      let hadError = false;
      try {
        if (!this.session) this.newSessionRecord();
        this.store.record(this.session, { type: 'user', text, label: label || null, images: (images || []).length || 0 });
        if (!this.session.title) {
          this.session.title = text.replace(/\s+/g, ' ').slice(0, 70);
          if (this.parent) {
            this.channelLabel = `${this.channelLabel.split(':')[0]}: ${this.session.title.slice(0, 28)}`;
            this.setTitle(this.session.title);
          }
          this.projectOrchestrator.updateChannelLabel(this.channelId, this.channelLabel);
        }
        this._selfTurnRecorded = false;
        const res = await this.projectOrchestrator.dispatch(
          {
            channelId: this.channelId,
            label: this.channelLabel,
            text,
            attach: !!attach,
            labelTag: label || null,
            images: images || [],
            opts: { ...opts, editorBlocks: request.editorBlocks },
          },
          { post: (msg) => this.postLocal(msg) }
        );
        wasCancelled = !!(res && res.stopReason === 'cancelled');
        // quando esta mesma instância executou o turno (chat principal do host), o caminho da
        // engine já registrou a troca no transcript; registrar de novo duplicava o contexto
        if (!wasCancelled && !this._selfTurnRecorded) {
          this.transcript.push({ role: 'user', text }, { role: 'assistant', text: (res && res.text) || '' });
          if (this.transcript.length > 60) this.transcript = this.transcript.slice(-60);
        }
      } catch (e) {
        hadError = true;
        throw e;
      } finally {
        this.busy = false;
        this.activeRequest = null;
        this.postLocal({ type: 'busy', busy: false });
        this.saveSession();
        this.drainNext({ wasCancelled, hadError });
      }
      return;
    }

    if (!fromOrchestrator && this.busy) {
      this.queue.push(request);
      this.postQueue();
      return;
    }
    if (!isVerifyFix && !fromOrchestrator) {
      this.verifyCycle = 0;
      this.pendingVerifyFix = null;
    }
    if (!fromOrchestrator) {
      this.busy = true;
      this.post({ type: 'busy', busy: true });
    }
    let wasCancelled = false;
    let hadError = false;
    let cpId = null;
    const cwd = workspaceCwd();
    this.turnRunning = true;
    this.detachedTurn = null;
    this.activeRequest = request;
    this.cancelPending = false;
    this.subagentQuotaInterrupt = null;
    this.gateHint = null;
    this.delegationRecoveryAttempted = false;
    this.gateEngine = null;
    this.gateRewrite = null;
    this.turnFiles = new Set();
    this.turnCommands = [];
    this.providerChecks = new Map();
    this.providerChecksInProgress = new Map();
    this.turnAgentIds = new Set();
    this.turnAgentStarted = Date.now();
    this.unconfirmedAgents = false;
    this.agentAutonomousUsage = null;
    this.subWarned = new Set();
    this.clearPostTurnCompact();
    let lastTurnSave = Date.now();
    const agentWatch = setInterval(() => {
      this.auditAgentProgress();
      if (!this.agentHold && Date.now() - lastTurnSave >= 30000) {
        lastTurnSave = Date.now();
        this.saveSession();
      }
    }, 10000);
    agentWatch.unref?.();
    try {
      if (!fromOrchestrator) {
        if (!this.session) this.newSessionRecord();
        this.store.record(this.session, { type: 'user', text, label: label || null, images: (images || []).length || 0 });
        if (!this.session.title) this.session.title = text.replace(/\s+/g, ' ').slice(0, 70);
      }
      if (this.session && this.inflight) {
        this.inflight.start(this.session.id, { text, cwd, engine: this.orchestrator, appVersion: this.store.version });
        this.saveSession();
      }
      await (this.parent || this)._modelPolicyUpdate;
      let turnDiagnostics = '';
      if (!isVerifyFix && !opts?.agentFollowUp && !opts?.resumePaused) {
        const wantsLog = asksForTurnLog(text);
        if (wantsLog || refersToTurnFailure(text)) turnDiagnostics = recentTurnDiagnostics(this.session?.events);
        if (!this.cancelPending && wantsLog && !attach && !(images || []).length && !request.editorBlocks.length) {
          this.finishQuickAnswer(text, turnDiagnostics || 'O histórico desta conversa não contém uma falha recente registrada.', 'Diagnóstico da conversa', 'local');
          return;
        }
        if (!this.cancelPending && await this.tryGate(text, images, { ...opts, _fromOrchestrator: false, editorBlocks: request.editorBlocks, attach, turnDiagnostics })) {
          wasCancelled = this.cancelPending;
          return;
        }
        if (!this.cancelPending && !this.gateRewrite && !this.transcript.at(-1)?.gateClarification &&
            !attach && !(images || []).length && !request.editorBlocks.length && await this.tryLocalLookup(text)) return;
      }
      if (this.cancelPending) {
        wasCancelled = true;
        this.lastTurnStop = 'cancelled';
        this.post({ type: 'turnEnd', stopReason: 'cancelled' });
        return;
      }
      const promptText = this.gateRewrite || text;
      const clarification = !this.gateRewrite && gate.clarificationContext(this.transcript);
      this.writeBridgeContext(promptText, isVerifyFix || opts?.agentFollowUp);
      this.pickAutoEffort(promptText);
      await this.swapEngine(() => this.ensureEngineModelPolicy());
      await this.syncAutoEffort();
      if (!this.engine) {
        this.post({ type: 'turnEnd', stopReason: 'error' });
        this.post({ type: 'status', state: 'noProviders' });
        hadError = true;
        return;
      }
      const auto = this.limitsConfig().autoSwitch;
      const triedQuotas = new Set();
      if (auto) {
        const st = this.quota(quotaOf(this.orchestrator));
        if (st.exhausted && this.rotateAccount(quotaOf(this.orchestrator), st.until)) {
          try {
            if (this.transcript.length) this.handoff = { intro: `você está continuando esta conversa em outra conta de ${QUOTA_NAME[quotaOf(this.orchestrator)]}, porque a anterior atingiu o limite de uso` };
            await this.swapEngine(() => this.start(null, true));
          } catch (e) {
            this.output.appendLine(`[contas] falha ao trocar de conta: ${e.message}`);
          }
        } else if (st.exhausted) {
          triedQuotas.add(quotaOf(this.orchestrator));
          try {
            await this.failover(st.reason, triedQuotas);
          } catch (e) {
            this.output.appendLine(`[limite] falha no failover preventivo: ${e.message}`);
          }
        }
      }
      const canCheckpoint =
        hasProjectWorkspace() &&
        config().get('checkpoints.enabled', true) !== false &&
        this.autonomy !== 'planejar' &&
        vscode.workspace.isTrusted !== false;
      if (canCheckpoint) {
        try {
          const cpRes = await this.checkpoints.capture(cwd, { text: text.slice(0, 120) });
          cpId = cpRes && cpRes.id;
          this.activeCheckpoint = cpId ? { id: cpId, cwd } : null;
          if (cpId && !fromOrchestrator && this.turnSession() && this.inflight) this.inflight.setCheckpoint(this.turnSession().id, cpId);
        } catch (e) {
          this.output.appendLine(`[checkpoint] falha ao capturar: ${e.message}`);
        }
      }

      const kbc = this.kbConfig();
      const kbCwd = hasProjectWorkspace() ? cwd : null;
      const activeRules = kbc.rulesOn ? this.rules.active(kbCwd) : [];
      const activeSkills = kbc.skillsOn ? this.relevantSkills(this.skills.list(kbCwd, kbc.disabledSkills).filter((s) => s.enabled), promptText) : [];
      const editorFile = request.editorBlocks.find((b) => b.type === 'resource_link' || b.type === 'resource');
      const relative = editorFile?.name || editorFile?.resource?.uri?.split('#')[0];
      const focusedDir = relative && relative !== '.' && !/^[a-z]+:/i.test(relative) ? verificationRoots(cwd, [{ path: relative }])[0] : null;
      const focusedMap = focusedDir && focusedDir !== cwd ? buildRepoMap(focusedDir) : null;
      this.lastRepoMap = kbCwd ? focusedMap || buildRepoMap(kbCwd) : null;
      const environment = await projectEnvironmentNote(focusedDir || cwd, { project: Boolean(kbCwd), projectRoot: kbCwd });
      const matchedMemories = this.memoryMatches(promptText);
      const indexContext = kbCwd && projectIndexManager ? await projectIndexManager.contextFor(kbCwd, promptText) : null;
      const repoMapSummary = this.lastRepoMap ? `${this.lastRepoMap.name} (${this.lastRepoMap.sizeTier}, ~${this.lastRepoMap.approxFiles} arquivos)` : '';
      this.turnAudit = {
        rules: activeRules.map((r) => r.text),
        memories: matchedMemories.map((m) => m.text),
        skills: activeSkills.map((s) => s.name),
        repoMap: repoMapSummary,
        summary: repoMapSummary ? `Mapa do projeto: ${repoMapSummary}` : '',
        index: indexContext && indexContext.hits ? `${indexContext.hits} trecho${indexContext.hits === 1 ? '' : 's'} do índice (${indexContext.chars} caracteres, ${indexContext.ms} ms)` : indexContext && indexContext.dropped ? `nenhum trecho com relação clara com o pedido (${indexContext.dropped} descartado${indexContext.dropped === 1 ? '' : 's'})` : '',
      };
      this.postContextStats();

      let res;
      let turnBlocks;
      let turnRunner;
      let resumedOnce = false;
      let failovers = 0;
      let accountRotations = 0;
      this.turnFiles = new Set();
      this.turnCommands = [];
      const resumeGone = async () => {
        this.output.appendLine('[sessões] a IA não achou a sessão antiga; seguindo com o resumo');
        this.resumedFrom = null;
        if (this.transcript.length) this.handoff = { intro: 'esta conversa foi reaberta e você está continuando de onde ela parou' };
        await this.swapEngine(() => this.start(null, true));
      };
      for (let attempt = 0; ; attempt++) {
        // Parar chegou enquanto a engine estava subindo ou sendo trocada: não envia o pedido
        if (this.cancelPending) {
          this.turnText = '';
          res = { stopReason: 'cancelled' };
          break;
        }
        let engine = this.engine;
        if (!engine && !resumedOnce && this.resumedFrom) {
          resumedOnce = true;
          await resumeGone();
          engine = this.engine;
        }
        if (!engine) throw new Error('Nenhuma IA disponível agora.');
        turnRunner = engine;
        if (!this.engineUsesModelPolicy(engine)) throw new Error('A trava de modelos mudou durante a preparação. Envie o pedido novamente para aplicar as permissões atuais.');
        const blocks = [...this.buildPrompt(promptText, false, images), ...request.editorBlocks.map((block) =>
          block.type === 'resource' ? { ...block, resource: { ...block.resource } } : block)];
        const notes = [environment];
        if (this._activeChannelNote) {
          notes.push(this._activeChannelNote);
        }
        if (this.steerNote) {
          notes.push(`[Apotheosys: ${this.steerNote}]`);
        }
        if (this.gatePending && this.gatePending.length) {
          notes.push(gate.pendingNote(this.gatePending));
          this.gatePending = [];
        }
        if (this.gateHint) {
          notes.push(this.gateHint);
          this.gateHint = null;
        }
        if (clarification) notes.push(`[Apotheosys: histórico do pedido encaminhado pela porta. Use a troca abaixo se a mensagem atual continua o pedido. Perguntas da porta não são requisitos confirmados pelo usuário.]\n${clarification}`);
        if (turnDiagnostics) notes.push(`[Apotheosys: registro operacional desta conversa. Use este registro para interpretar referências à falha anterior e descreva os fatos registrados.]\n${turnDiagnostics}`);
        if (focusedMap) notes.push('[Apotheosys: o arquivo anexado pertence ao pacote abaixo:\n' + formatRepoMap(focusedMap) + ']');
        if (activeSkills.length) notes.push('[Apotheosys: skills candidatas para este pedido. Use skill_load se a descrição se aplicar.]\n' +
          activeSkills.map(s => `- ${s.name} · ${String(s.description || '').replace(/\s+/g, ' ').slice(0, 220)}`).join('\n'));
        if (this.handoff) {
          const ht = this.handoffText(text);
          if (ht) notes.push(ht);
        }
        const hn = this.helperNote();
        if (hn) notes.push(hn);
        const rn = this.rulesNote();
        if (rn) notes.push(rn);
        const bn = this.backgroundNote();
        if (bn) notes.push(bn);
        const xn = this.mentionsNote(text);
        if (xn) notes.push(xn);
        const mn = this.memoryNote(text, matchedMemories);
        if (mn) notes.push(mn);
        if (indexContext && indexContext.note) notes.push(indexContext.note);
        const credentials = this.credentialPolicyNote();
        const modelLimits = this.modelPolicyNote();
        if (modelLimits) notes.push(modelLimits);
        if (credentials) notes.push(credentials);
        if (notes.length) blocks.unshift({ type: 'text', text: notes.join('\n\n') });
        if (engine.kind === 'gemini' || engine.kind === 'gpt' || engine.kind === 'unified') {
          blocks.forEach((b) => {
            if (b.type === 'resource' && !/^[a-z]+:/i.test(b.resource.uri)) b.resource.uri = vscode.Uri.file(path.join(workspaceCwd(), b.resource.uri)).toString();
          });
        }
        turnBlocks = blocks;
        if (this.subagentQuotaInterrupt) break;
        this.turnText = '';
        try {
          const stickTo = engine.kind !== 'unified' ? null : opts && opts.agentFollowUp ? engine.lastEngine : this.gateEngine;
          this.gateEngine = null;
          res = await this.watchAgentOperation(engine, () => engine.prompt(blocks, stickTo ? { stickTo } : undefined));
          this.handoff = null;
          this.resumedFrom = null;
          this.steerNote = null;
          break;
        } catch (e) {
          if (this.subagentQuotaInterrupt) break;
          if (this.cancelPending) {
            res = { stopReason: 'cancelled' };
            break;
          }
          if (this.unconfirmedAgents) {
            res = { stopReason: 'error' };
            break;
          }
          if (engine.kind === 'unified') throw e;
          if (!resumedOnce && this.resumedFrom && /(conversation|session).*(not found|no longer|invalid|exist)|no conversation found|encerrou \((?!fechado)/i.test(e.message)) {
            resumedOnce = true;
            await resumeGone();
            continue;
          }
          if (!auto || failovers >= 2 || !isLimitError(e.message)) throw e;
          const key = quotaOf(this.orchestrator);
          const resets = windowsFor(key, this.subUsage, this.liveLimits)
            .map((w) => w.resetsAt)
            .filter((t) => t && t > Date.now() / 1000);
          // outra conta da mesma IA na fila desta janela: segue com ela, sem trocar de IA
          if (accountRotations < 4 && this.rotateAccount(key, this.quota(key).until || (resets.length ? Math.min(...resets) : null))) {
            accountRotations++;
            this.output.appendLine(`[limite] ${e.message}`);
            const partial = this.turnText.trim();
            const touchedNow = [...this.turnFiles];
            // a sessão é da conta anterior: a nova começa do zero, com o resumo da conversa
            if (this.transcript.length) this.handoff = { intro: `você está continuando esta conversa em outra conta de ${QUOTA_NAME[key]}, porque a anterior atingiu o limite de uso` };
            if (partial || touchedNow.length)
              this.steerNote =
                `A conta anterior parou por limite no meio deste mesmo pedido. ` +
                (touchedNow.length ? `Arquivos que já foram alterados: ${touchedNow.slice(0, 20).join(', ')}. Confira o estado atual antes de editar, sem refazer. ` : '') +
                (partial ? `O que já tinha sido dito: ${partial.length > 1500 ? partial.slice(0, 1500) + '…' : partial}` : '');
            await this.swapEngine(() => this.start(null, true));
            continue;
          }
          triedQuotas.add(key);
          this.forceExhausted(key, 'deu erro de limite', this.quota(key).until || (resets.length ? Math.min(...resets) : null));
          this.output.appendLine(`[limite] ${e.message}`);
          failovers++;
          const partialText = this.turnText.trim();
          const touched = [...this.turnFiles];
          const stoppedName = this.orchestratorName();
          let switched = false;
          try {
            switched = await this.failover('deu erro de limite', triedQuotas);
          } catch (fbErr) {
            this.output.appendLine(`[limite] falha ao iniciar reserva: ${fbErr.message}`);
            if (failovers < 2) switched = await this.failover('deu erro de limite', triedQuotas).catch(() => false);
          }
          if (!switched) throw e;
          // o pedido é reenviado do zero: conta à IA nova o que a anterior já fez antes de parar
          if (partialText || touched.length) {
            const clip = partialText.length > 1500 ? partialText.slice(0, 1500) + '…' : partialText;
            this.steerNote =
              `${stoppedName} parou por limite no meio deste mesmo pedido. ` +
              (touched.length ? `Arquivos que ele já alterou: ${touched.slice(0, 20).join(', ')}. Confira o estado atual antes de editar, sem refazer. ` : '') +
              (clip ? `O que ele já tinha dito: ${clip}` : '');
          }
        }
      }
      res = await this.finishTurnAfterSubagentQuota(turnRunner || this.engine, res, turnBlocks, promptText);
      wasCancelled = !!(res && res.stopReason === 'cancelled');
      hadError = res?.stopReason === 'error';
      this.lastTurnStop = (res && res.stopReason) || null;
      // cancelado antes de a IA responder qualquer coisa: o pedido não entrou na conversa dela
      const detachedTurn = this.detachedTurn;
      if (detachedTurn && (!wasCancelled || this.turnText.trim())) {
        // a conversa de origem guarda o pedido e a resposta parcial; a aberta fica intacta
        const tr = [...(detachedTurn.transcript || []), { role: 'user', text }, { role: 'assistant', text: this.turnText.trim() }];
        detachedTurn.transcript = tr.length > 60 ? tr.slice(-60) : tr;
        detachedTurn.session.transcript = detachedTurn.transcript;
      } else if (!wasCancelled || this.turnText.trim()) {
        this.transcript.push({ role: 'user', text }, { role: 'assistant', text: this.turnText.trim() });
        if (this.transcript.length > 60) this.transcript = this.transcript.slice(-60);
        if (!wasCancelled) this.turnsSinceCompact++;
        this.recordLedger(text, this.turnText.trim(), res && res.engine);
        this.noteRotationResult();
      }
      if (fromOrchestrator && this._activeRequester === this) this._selfTurnRecorded = true;
      let fin = null;
      let checkpoint = null;
      if (cpId) {
        try {
          this.activeCheckpoint = null;
          fin = await this.checkpoints.finalize(cpId, cwd);
          cpId = null;
          checkpoint = turnCheckpoint(fin);
        } catch (e) {
          this.output.appendLine(`[checkpoint] falha ao finalizar: ${e.message}`);
        }
      }
      // o que os agentes das pontes (ask_*) gastaram neste turno entra junto no turno e na conversa
      const agents = this.takeBridgeUsage();
      const turnEnd = {
        type: 'turnEnd',
        stopReason: res && res.stopReason,
        agentsSettled: true,
        usage: res && res.usage,
        model: this.orchestratorName(),
        engine: (res && res.engine) || (this.engine && this.engine.kind),
        ...(agents ? { agents } : {}),
        ...(checkpoint ? { checkpoint } : {}),
        ...(this.turnAudit ? { audit: auditSummary(this.turnAudit) } : {}),
      };
      if (this.cancelPending) wasCancelled = true;
      const automation = this.automationConfig();
      if (
        !wasCancelled && !hadError &&
        this.autonomy !== 'planejar' &&
        vscode.workspace.isTrusted !== false &&
        hasProjectWorkspace() &&
        fin &&
        fin.ok &&
        fin.changedCount > 0 &&
        automation.verifyEnabled
      ) {
        const vRes = await this.runDeterministicVerify(cwd, fin.changes, text);
        if (vRes.ran) {
          if (vRes.cancelled) {
            wasCancelled = true;
          } else if (vRes.ok) {
            this.verifyCycle = 0;
          } else if (vRes.retryable !== false) {
            this.amendLastRoute('a verificação falhou depois do turno');
            const failure = [vRes.failedCmd, String(vRes.output || '').replace(/\b\d+(?:[.,]\d+)?\s*(?:ms|s)\b/g, '[tempo]').slice(-2400)].join('\n');
            this.verifyFailures ||= new Set();
            const repeated = this.verifyFailures.has(failure);
            this.verifyFailures.add(failure);
            if (repeated) {
              this.post({ type: 'note', text: 'A verificação repetiu a mesma falha. O comando e a saída estão nos detalhes do turno.' });
            } else if (this.verifyCycle < automation.verifyMaxCycles) {
              this.verifyCycle++;
              const errSnippet =
                vRes.output.length > 3000
                  ? `${vRes.output.slice(0, 1200)}\n...\n${vRes.output.slice(-1700)}`
                  : vRes.output;
              this.pendingVerifyFix = {
                text:
                  `A verificação automática após suas edições falhou (ciclo ${this.verifyCycle}/${automation.verifyMaxCycles}, comando: ${vRes.failedCmd}). ` +
                  `Corrija os erros abaixo e garanta que passe:\n\n${errSnippet}`,
                cycle: this.verifyCycle,
                maxCycles: automation.verifyMaxCycles,
              };
            }
          }
        }
      }
      if (wasCancelled) turnEnd.stopReason = 'cancelled';
      this.post(turnEnd);
      if (!wasCancelled && !isVerifyFix) {
        const cand = this.detectLearningCandidate(text);
        if (cand) this.post({ type: 'learnSuggestion', text: cand.text, kind: cand.kind, tags: cand.tags });
      }
      this.postContextStats();
      this.postWorktrees().catch(() => {});
      this.postToolsmith();
      this.notifyPendingToolsmith();
      (this._activeRequester || this).bump('O Apotheosys respondeu');
      this.refreshUsage(true);
    } catch (e) {
      hadError = true;
      this.closePendingAgentCalls();
      if (this.agentsRunning()) this.stopAfterDelegation();
      let errCheckpoint = null;
      if (cpId) {
        try {
          this.activeCheckpoint = null;
          const finErr = await this.checkpoints.finalize(cpId, cwd);
          cpId = null;
          errCheckpoint = turnCheckpoint(finErr);
        } catch (ce) {
          this.output.appendLine(`[checkpoint] falha ao finalizar após erro: ${ce.message}`);
        }
      }
      const errAgents = this.takeBridgeUsage();
      this.post({
        type: 'turnEnd',
        stopReason: 'error',
        agentsSettled: true,
        errorMessage: redactAll(e?.message || String(e)).slice(0, 500),
        ...(errAgents ? { agents: errAgents } : {}),
        ...(errCheckpoint ? { checkpoint: errCheckpoint } : {}),
      });
      this.postToolsmith();
      this.notifyPendingToolsmith();
      throw e;
    } finally {
      clearInterval(agentWatch);
      this.turnRunning = false;
      this.activeRequest = null;
      this.subagentQuotaInterrupt = null;
      this.cancelPending = false;
      const detachedEnd = this.detachedTurn;
      if (detachedEnd) {
        this.detachedTurn = null;
        if (this.inflight) this.inflight.clear(detachedEnd.session.id);
        try {
          this.store.save(detachedEnd.session);
        } catch (e) {
          this.output.appendLine(`[sessões] não consegui salvar a conversa anterior: ${e.message}`);
        }
      } else if (this.session && this.session.paused && this.engine) {
        // After the interrupted turn has settled, stop its MCP/process tree too.
        // A paused chat must not leave paid background agents running invisibly.
        this.saveSession();
        this.stop();
        this.pendingResume = { engines: { ...(this.session.engines || {}) } };
      }
      if (!detachedEnd && this.session && this.inflight) this.inflight.clear(this.session.id);
      if (!fromOrchestrator) {
        this.saveSession();
        this.busy = false;
        this.post({ type: 'busy', busy: false });
        this.flushDeferredAuto();
        this.drainNext({ wasCancelled, hadError });
      }
      this.turnAgentIds = null;
      if (!hadError && !wasCancelled) this.schedulePostTurnCompact();
    }
  }

  // Modelos que a porta de entrada pode usar. O Haiku é o recomendado e aparece sempre.
  gateOptions() {
    const list = [];
    const add = (id) => (this.connected(id) ? this.allowedModels(id) : []).forEach((c) => {
      const base = c.value.slice(id.length + 1);
      if (id === 'gemini' && !/^gemini/i.test(base)) return;
      const { benchmark } = withModelBenchmark(c);
      list.push({ value: id === 'claude' ? base : c.value, name: c.name, provider: id, efforts: c.efforts || [], ids: c.ids, benchmark, available: true });
    });
    ['claude', 'gemini', 'gpt'].forEach(add);
    let haiku = list.findIndex((o) => o.value === 'haiku');
    const rec = haiku >= 0 ? list.splice(haiku, 1)[0] : { value: 'haiku', name: 'Haiku', provider: 'claude', efforts: [], available: false };
    return [{ ...rec, recommended: true }, ...list];
  }

  gateConfig() {
    const value = String(config().get('gate.model', '') || '').trim();
    const parsed = gate.parseModel(value);
    const model = parsed?.provider === 'claude' ? parsed.model : parsed ? value : '';
    const opt = parsed ? this.gateOptions().find((o) => o.value === model) : null;
    const effort = String(config().get('gate.effort', 'auto') || 'auto');
    return { enabled: !!parsed, provider: parsed?.provider, model, name: opt?.name || parsed?.model || '', option: opt, effort };
  }

  // Porta de entrada (ver gate.js). Devolve true quando ela mesma respondeu o pedido.
  finishQuickAnswer(text, answer, model, engine, provider, { clarification = false } = {}) {
    this.turnText = answer;
    this.lastTurnStop = 'end_turn';
    this.post({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } });
    this.transcript.push({ role: 'user', text }, { role: 'assistant', text: answer, ...(clarification ? { gateClarification: true } : engine === 'gate' ? { gateAnswer: true } : {}) });
    if (this._activeRequester === this) this._selfTurnRecorded = true;
    if (this.transcript.length > 60) this.transcript = this.transcript.slice(-60);
    this.recordLedger(text, answer, provider || engine, { skipSummary: true });
    if (!clarification) this.gatePending = [...(this.gatePending || []), { user: text, answer }].slice(-6);
    this.post({ type: 'turnEnd', stopReason: 'end_turn', model, engine, ...(clarification ? { gateClarification: true } : {}) });
  }

  async tryLocalLookup(text) {
    const match = /^(?:(?:onde\s+(?:fica|est[aá])|localize|encontre)\s+(?:(?:a|o)\s+)?(?:(?:fun[cç][aã]o|classe|constante|s[ií]mbolo)\s+)?(\w[\w$]*)|onde\s+(\w[\w$]*)\s+[ée]\s+(?:usad[ao]|chamad[ao]))[?.!]?$/i.exec(text);
    const file = /^(?:onde\s+(?:fica|est[aá])|localize|encontre)\s+(?:o\s+arquivo\s+)?(?:`)?((?:[\w.-]+\/)*[\w-][\w.-]*\.[\w-]+)(?:`)?[?.!]?$/i.exec(text);
    if (!(match || file) || !hasProjectWorkspace()) return false;
    const controller = new AbortController();
    this.gateAbort = controller;
    const token = new vscode.CancellationTokenSource();
    controller.signal.addEventListener('abort', () => token.cancel(), { once: true });
    try {
      const lookup = async () => {
        if (file) {
          const segments = file[1].split('/');
          if (segments.some((part) => part === '.' || part === '..')) return [];
          const exact = await Promise.all((vscode.workspace.workspaceFolders || []).map(async ({ uri }) => {
            const candidate = vscode.Uri.joinPath(uri, ...segments);
            if (candidate.scheme !== 'file') return null;
            const stat = await fs.promises.stat(candidate.fsPath).catch(() => null);
            return stat?.isFile() ? candidate : null;
          }));
          if (exact.some(Boolean)) return exact.filter(Boolean).map((uri) => ({ uri, range: { start: { line: 0 } } }));
          const found = await vscode.workspace.findFiles('**/' + file[1], '**/{node_modules,.git}/**', 25, token.token);
          return found.map((uri) => ({ uri, range: { start: { line: 0 } } }));
        }
        const name = match[1] || match[2];
        const symbols = await vscode.commands.executeCommand('vscode.executeWorkspaceSymbolProvider', name);
        const locations = (Array.isArray(symbols) ? symbols : [])
          .filter((symbol) => symbol.name === name)
          .map((symbol) => symbol.location)
          .filter((location) => location?.range && vscode.workspace.getWorkspaceFolder(location.uri));
        if (!match[2] || locations.length !== 1) return match[2] ? [] : locations;
        const { uri, range } = locations[0];
        return (await vscode.commands.executeCommand('vscode.executeReferenceProvider', uri, range.start)) || [];
      };
      const locations = await gate.withTimeout(lookup(), 850, controller);
      const lines = [...new Set(locations
        .filter((location) => location?.range && vscode.workspace.getWorkspaceFolder(location.uri))
        .map(({ uri, range }) => `${vscode.workspace.asRelativePath(uri)}:${range.start.line + 1}`))].slice(0, 25);
      if (!lines.length || this.cancelPending) return false;
      const answer = lines.map((line) => '- `' + line + '`').join('\n');
      this.finishQuickAnswer(text, answer, 'Busca do editor', 'local');
      return true;
    } catch {
      return false;
    } finally {
      token.dispose();
      if (this.gateAbort === controller) this.gateAbort = null;
    }
  }

  async tryGate(text, images, opts) {
    const cfg = this.gateConfig();
    const v = gate.shouldGate({ text, images: (images || []).length, opts, previousTier: this.gateTier });
    this.gateEngine = null;
    this.gateRewrite = null;
    if (v.tier) this.gateTier = v.tier;
    if (v.gate && gate.requestsDiscovery(text)) this.gateHint = gate.HINT_INVESTIGAR;
    if (!cfg.enabled) {
      if (v.directRead && !this.gateHint) this.gateHint = gate.HINT_SUBIR + ' Limite o trabalho à leitura solicitada e cite arquivo e linha nos resultados.';
      return false;
    }
    // cada passo vai para o chat (e fica na sessão): o desenho mostra por onde o pedido passou
    const started = Date.now();
    const status = (state, extra) =>
      this.post({ type: 'update', update: { sessionUpdate: 'gate_status', state, model: cfg.name, provider: cfg.provider, ms: Date.now() - started, ...(extra || {}) } });
    const reviewFailure = (error) => {
      const message = redactAll(error?.message || String(error)).replace(/\s+/g, ' ').slice(0, 400);
      this.output.appendLine(`[porta] falha em ${cfg.name}: ${message}`);
      return gate.reviewFailureReason(error);
    };
    if (!v.gate) {
      this.output.appendLine(`[porta] direto ao orquestrador: ${v.reason}`);
      return false;
    }
    status('checking');
    const controller = new AbortController();
    this.gateAbort = controller;
    let r;
    try {
      const base = await gate.withTimeout(this.quickAiExes(), gate.TIMEOUT_MS, controller);
      const choice = this.gateOptions().find((o) => o.value === cfg.model);
      const wanted = cfg.effort === 'auto' ? gate.autoEffort(text) : cfg.effort;
      const effort = modelPolicy.effortFor(choice, wanted);
      // no GPT o id do modelo pode mudar conforme o esforço
      const gptModel = cfg.provider !== 'gpt' || cfg.model === 'gpt:default' ? null : (choice && choice.ids && (choice.ids[effort] || choice.ids.default)) || cfg.model.slice(4);
      const exes = { ...base, order: [cfg.provider], preferred: { claude: cfg.model }, geminiModel: cfg.provider === 'gemini' ? cfg.model.slice(7) : undefined, gptModel, effort };
      // no modo "todas as IAs" a porta também escolhe quem conduz o pedido (entre as conectadas e com cota)
      const pickable = !forcedEngine(text) && String(this.orchestrator || '').startsWith('unified') ? this.unifiedMembers().filter((id) => !this.quota(id).exhausted) : [];
      const hasWorkspace = hasProjectWorkspace();
      r = await gate.runGate(this.gateAsk || quickAI, exes, text, this.transcript, pickable.length > 1 ? pickable : [], Math.max(1, gate.TIMEOUT_MS - (Date.now() - started)), controller,
        {
          hasAttachments: v.hasAttachments,
          hasWorkspace,
          workspaceName: hasWorkspace ? path.basename(workspaceCwd()) : '',
          turnDiagnostics: opts?.turnDiagnostics,
          lookupProjects: (query, signal) => {
            const access = this.effectiveBridgeAccess();
            return gateProjectContext(query, {
              workspace: hasWorkspace ? workspaceCwd() : '',
              projects: (this.store?.list() || []).slice(0, 40).map(session => session.cwd),
              directories: access.dirs,
              fullAccess: access.level === 'full',
              signal,
            });
          },
          onContext: (lookups) => status('checking', { lookups }),
        });
      if (r.route === 'melhorar' && (r.prompt === text || r.prompt.startsWith('/') || forcedEngine(r.prompt) !== forcedEngine(text))) {
        r = { route: 'orquestrar', engine: r.engine };
      }
    } catch (e) {
      if (this.cancelPending) {
        this.lastTurnStop = 'cancelled';
        this.post({ type: 'turnEnd', stopReason: 'cancelled' });
        return true;
      }
      status('failed', { reason: reviewFailure(e) });
      return false;
    } finally {
      if (this.gateAbort === controller) this.gateAbort = null;
    }
    if (this.cancelPending) {
      this.lastTurnStop = 'cancelled';
      this.post({ type: 'turnEnd', stopReason: 'cancelled' });
      return true;
    }
    this.output.appendLine(`[porta] ${cfg.name}: ${r.route}`);
    if (r.engine) {
      this.gateEngine = { claude: 'claude', gpt: 'codex', gemini: 'agy' }[r.engine] || null;
      if (this.gateEngine) this.output.appendLine(`[porta] orquestrador escolhido: ${r.engine}`);
    }
    if (r.route === 'responder') {
      // resposta direta: encerra o caminho aqui, registrada como resposta da porta, sem chamar o orquestrador
      status('answered', { answer: r.answer });
      this.finishQuickAnswer(text, r.answer, `Porta de entrada · ${cfg.name}`, 'gate', cfg.provider);
      return true;
    }
    if (r.reason) this.gateHint = gate.HINT_INVESTIGAR;
    else if (r.route === 'subir' && !this.gateHint) this.gateHint = gate.HINT_SUBIR;
    if (r.route === 'perguntar') {
      const answer = v.hasAttachments ? `${r.answer}\n\nSe o anexo ainda fizer parte do pedido, envie-o com a resposta.` : r.answer;
      status(r.route, { answer });
      this.finishQuickAnswer(text, answer, `Porta de entrada · ${cfg.name}`, 'gate', cfg.provider, { clarification: true });
      return true;
    }
    if (r.route === 'melhorar') this.gateRewrite = r.prompt;
    const details = {
      ...(this.gateRewrite ? { rewrittenPrompt: this.gateRewrite } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.lookups ? { lookups: r.lookups } : {}),
      ...(r.reviewFailure ? { reviewFailure: reviewFailure(r.reviewFailure) } : {}),
    };
    status(r.route, details);
    return false;
  }

  askPermission(engine, toolCall, options) {
    if (engine !== this.engine) return Promise.resolve(null);
    // o pedido de permissão chega antes da edição: garante o "antes" do checkpoint sem git
    this.noteCheckpointFiles(toolCall);
    if (this.access().level === 'full' && this.autonomy !== 'planejar' && vscode.workspace.isTrusted !== false) {
      const allow = (options || []).find((o) => o.kind === 'allow_once') || (options || []).find((o) => /^allow/.test(o.kind));
      if (allow) {
        this.output.appendLine(`[acesso total] aprovado: ${toolCall && (toolCall.title || toolCall.name)}`);
        return Promise.resolve(allow.optionId);
      }
    }
    return new Promise((resolve) => {
      const reqId = ++this.permSeq;
      this.permissions.set(reqId, resolve);
      const payload = { type: 'permission', reqId, toolCall, options };
      const owner = this._activeRequester || this;
      if (owner !== this) {
        owner.remotePermPayloads.set(reqId, payload);
        this.permOwners.set(reqId, owner);
        owner.updateBadge();
      } else {
        this.permPayloads.set(reqId, payload);
        this.updateBadge();
      }
      this.post(payload);
      if (owner.bgHidden) this.dockHost().backgroundNeedsYou(owner);
      this.postTabs();
    });
  }

  answerLocalPermission(reqId, optionId) {
    const resolve = this.permissions.get(reqId);
    if (!resolve) return false;
    this.permissions.delete(reqId);
    this.permPayloads.delete(reqId);
    const owner = this.permOwners.get(reqId);
    if (owner) {
      this.permOwners.delete(reqId);
      owner.remotePermPayloads.delete(reqId);
      owner.updateBadge();
    }
    resolve(optionId || null);
    this.updateBadge();
    this.postTabs();
    return true;
  }

  answerPermission(reqId, optionId) {
    if (this.answerLocalPermission(reqId, optionId)) return;
    if (this.singlePerProjectEnabled()) {
      this.projectOrchestrator.answerRemotePermission(reqId, optionId).catch(() => {});
    }
  }

  failPermissions() {
    if (!this.permissions.size) return;
    this.permissions.forEach((resolve) => resolve(null));
    this.permissions.clear();
    this.permPayloads.clear();
    for (const owner of this.permOwners.values()) {
      owner.remotePermPayloads.clear();
      owner.updateBadge();
    }
    this.permOwners.clear();
    this.post({ type: 'permissionsCancelled' });
    this.updateBadge();
    this.postTabs();
  }

  syncChildSessions() {
    if (this.parent) return;
    this.tabs.forEach((t) => {
      t.orchestrator = this.orchestrator;
      t.preferred = this.preferred;
      t.fallback = this.fallback;
      t.postSession();
    });
  }

  async setConfig(configId, value) {
    if (configId === 'gate') {
      const v = this.gateOptions().some((o) => o.available && o.value === value) ? value : '';
      await config().update('gate.model', v, vscode.ConfigurationTarget.Global);
      this.postSession();
      return;
    }
    if (configId === 'gateEffort') {
      const v = modelPolicy.LEVELS.includes(value) ? value : 'auto';
      await config().update('gate.effort', v, vscode.ConfigurationTarget.Global);
      this.postSession();
      return;
    }
    if (this.parent && this.singlePerProjectEnabled()) {
      await this.parent.setConfig(configId, value);
      this.orchestrator = this.parent.orchestrator;
      this.preferred = this.parent.preferred;
      this.fallback = this.parent.fallback;
      this.postSession();
      return;
    }
    if (configId === 'orchestrator' || configId === 'effort') {
      if (configId === 'orchestrator' && !this.orchestratorChoices().some(c => c.value === value)) throw new Error('Modelo bloqueado ou fora do catálogo atual.');
      if (this.busy || this.turnRunning) {
        this.pendingModelConfig ||= new Map();
        if (configId === 'orchestrator' && this.pendingModelConfig.get(configId) !== value) this.pendingModelConfig.delete('effort');
        this.pendingModelConfig.set(configId, value);
        this.post({ type: 'note', text: 'A mudança de modelo ou esforço será aplicada após o turno atual.' });
        return;
      }
      if (configId === 'effort' && value !== 'auto' && !((this.currentChoice() && this.currentChoice().efforts) || []).includes(value)) throw new Error('Esforço bloqueado ou fora do catálogo atual.');
      const prevKind = this.orchestrator.split(':')[0];
      const prevName = this.orchestratorName();
      if (configId === 'orchestrator') {
        if (value === this.orchestrator) return;
        this.orchestrator = value;
        this.preferred = value;
        this.fallback = null;
        await this.context.globalState.update('orchestrator', value);
      } else {
        this.efforts = { ...this.efforts, [this.orchestrator]: value };
        await this.context.globalState.update('efforts', this.efforts);
      }
      const kind = this.orchestrator.split(':')[0];
      const label = configId === 'effort' ? `Esforço agora é ${value === 'auto' ? 'automático' : value}.` : `Orquestrador agora é ${this.orchestratorName()}.`;
      if (this.engine && kind === prevKind && this.engine.kind === kind) {
        if (kind === 'gemini') {
          try {
            await this.engine.setModel(this.engineModelId());
          } catch (e) {
            this.output.appendLine(`[orquestrador] troca a quente falhou, reabrindo a conversa: ${e.message}`);
            await this.restartKeepingChat();
          }
        } else if (configId === 'orchestrator') {
          try {
            await this.engine.setModel(this.engineModelId());
            if (kind === 'gpt') await this.engine.setConfig('effort', this.currentEffort());
          } catch (e) {
            this.output.appendLine(`[orquestrador] troca a quente falhou, reabrindo a conversa: ${e.message}`);
            await this.restartKeepingChat();
          }
        } else {
          await this.restartKeepingChat();
        }
        this.post({ type: 'note', text: label });
        this.postSession();
        this.syncChildSessions();
        return;
      }
      if (configId === 'orchestrator' && kind !== prevKind && this.transcript.length) {
        this.handoff = { intro: `você está assumindo esta conversa porque o usuário trocou o orquestrador de ${prevName} para ${this.orchestratorName()}` };
        const sid = this.session && this.session.engines && this.session.engines[kind];
        let resumed = false;
        if (sid) {
          this.silentDepth++;
          try {
            await this.start({ sessionId: sid, resumed: true }, true);
            this.resumedFrom = sid;
            resumed = true;
          } catch (e) {
            this.output.appendLine(`[orquestrador] não deu para retomar a sessão anterior de ${this.orchestratorName()} (${e.message}); abrindo do zero com o resumo`);
            this.handoff = { intro: `você está assumindo esta conversa porque o usuário trocou o orquestrador de ${prevName} para ${this.orchestratorName()}` };
          } finally {
            this.silentDepth = Math.max(0, this.silentDepth - 1);
          }
        }
        if (!resumed) await this.start(null, true);
        this.post({ type: 'note', text: `Orquestrador agora é ${this.orchestratorName()}, seguindo com o resumo da conversa.` });
        this.postSession();
        this.syncChildSessions();
        return;
      }
      await this.restart();
      this.syncChildSessions();
      return;
    }
    if (configId === 'autonomy') {
      const prevAutonomy = this.autonomy;
      this.autonomy = value;
      await this.context.globalState.update('autonomy', value);
      const crossedPlan = (prevAutonomy === 'planejar') !== (value === 'planejar');
      if (this.engine) {
        if (crossedPlan && !this.engineBusy()) {
          await this.restartKeepingChat();
        } else {
          try {
            await this.engine.setAutonomy(value, this.permissionModeFor(this.engine.kind));
          } catch (e) {
            // não deixa a UI mostrar um modo que a engine não aplicou
            this.autonomy = prevAutonomy;
            await this.context.globalState.update('autonomy', prevAutonomy);
            this.postSession();
            vscode.window.showErrorMessage(`Apotheosys: ${e.message}`, 'Gerar diagnóstico').then((pick) => pick && vscode.commands.executeCommand('apotheosys.diagnostics'));
            return;
          }
          if (crossedPlan) this.pendingAccessRestart = true;
        }
      }
      this.postSession();
      this.syncChildSessions();
      return;
    }
    if (this.engine) await this.engine.setConfig(configId, value);
    this.postSession();
    this.syncChildSessions();
  }

  // zera o contexto nesta mesma aba: a conversa atual fica em Conversas salvas e a IA começa limpa
  async clearChat() {
    await this.focusChatSurface();
    if (!this.transcript.length && !this.busy) {
      vscode.window.showInformationMessage('Esta conversa já está vazia.');
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      'Começar do zero nesta aba?',
      { modal: true, detail: `A conversa atual fica em Conversas salvas (dá para reabrir depois) e a IA começa sem o contexto dela.${this.busy ? ' O que está rodando agora será parado.' : ''}` },
      'Começar do zero'
    );
    if (ok !== 'Começar do zero') return;
    this.saveSession();
    await this.newChat();
    this.postRecent();
  }

  async pickHistory() {
    await this.focusChatSurface();
    this.saveSession();
    const cwd = normPath(workspaceCwd());
    const trash = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Apagar esta conversa' };
    const current = this.session && this.transcript.length ? this.store.list().find((x) => x.id === this.session.id) : null;
    const build = () => {
      const all = this.store.list().filter((x) => !this.session || x.id !== this.session.id);
      const here = all.filter((x) => normPath(x.cwd) === cwd);
      const other = all.filter((x) => normPath(x.cwd) !== cwd);
      const item = (x) => ({
        label: x.title,
        description: `${timeAgo(x.updated)} · ${x.turns} ${x.turns === 1 ? 'mensagem' : 'mensagens'}${x.orchestratorName ? ' · ' + x.orchestratorName : ''}`,
        detail: normPath(x.cwd) === cwd ? undefined : x.cwd,
        id: x.id,
        buttons: [trash],
      });
      // a conversa aberta nesta aba aparece no topo, com a opção de começar do zero
      const top = [];
      if (current) {
        top.push(
          { label: 'Nesta aba', kind: vscode.QuickPickItemKind.Separator },
          {
            label: `$(comment-discussion) ${current.title}`,
            description: `atual · ${current.turns} ${current.turns === 1 ? 'mensagem' : 'mensagens'}${current.orchestratorName ? ' · ' + current.orchestratorName : ''}`,
            current: true,
          },
          { label: '$(clear-all) Começar do zero nesta aba', description: 'guarda esta conversa e zera o contexto', action: 'clear' }
        );
      }
      const items = here.map(item);
      if (other.length) items.push({ label: 'Outras pastas', kind: vscode.QuickPickItemKind.Separator }, ...other.map(item));
      if (top.length && items.length) top.push({ label: 'Salvas', kind: vscode.QuickPickItemKind.Separator });
      return [...top, ...items];
    };
    const qp = vscode.window.createQuickPick();
    qp.placeholder = 'Abrir uma conversa salva (digite para buscar)';
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.items = build();
    if (!qp.items.some((x) => x.id || x.current)) {
      qp.dispose();
      vscode.window.showInformationMessage('Ainda não tem conversa salva. Elas são salvas sozinhas depois de cada resposta.');
      return;
    }
    qp.onDidTriggerItemButton(async (e) => {
      const ok = await vscode.window.showWarningMessage(`Apagar a conversa "${e.item.label}"?`, { modal: true }, 'Apagar');
      if (ok === 'Apagar') {
        this.store.remove(e.item.id);
        this.removeLedgerOf(e.item.id);
        qp.items = build();
        this.postRecent();
      }
      qp.show();
    });
    qp.onDidAccept(() => {
      const pick = qp.selectedItems[0];
      qp.hide();
      if (pick && pick.action === 'clear') {
        this.clearChat().catch((err) => this.postError(err));
        return;
      }
      if (pick && pick.id && this.restoreSession(pick.id) && !(this.parent && this.singlePerProjectEnabled())) this.ensureStarted().catch((err) => this.postError(err));
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  async openLink(href, line) {
    href = String(href || '');
    if (/^(https?|mailto):/i.test(href)) return vscode.env.openExternal(vscode.Uri.parse(href));
    let uri;
    if (/^file:/i.test(href)) uri = vscode.Uri.parse(href);
    else if (path.isAbsolute(href) || /^\/[a-zA-Z]:/.test(href)) uri = vscode.Uri.file(href.replace(/^\/(?=[a-zA-Z]:)/, '').replace(/#.*$/, ''));
    else uri = vscode.Uri.file(path.join(workspaceCwd(), href.replace(/#.*$/, '')));
    const frag = /L(\d+)/.exec(uri.fragment || href.split('#')[1] || '');
    if (!line && frag) line = Number(frag[1]);
    uri = uri.with({ fragment: '' });
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const opts = { preview: true, viewColumn: this.editorPanel && this.editorPanel.active ? vscode.ViewColumn.Beside : vscode.ViewColumn.One };
      if (line) {
        const pos = new vscode.Position(Math.max(0, line - 1), 0);
        opts.selection = new vscode.Range(pos, pos);
      }
      await vscode.window.showTextDocument(doc, opts);
    } catch {
      await vscode.commands.executeCommand('revealInExplorer', uri);
    }
  }

  html(webview, media, opts) {
    const nonce = crypto.randomBytes(16).toString('base64');
    const isEditor = !!(opts && opts.isEditor);
    const tokensCss = webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', 'tokens.css'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.css'));
    const utilsJs = webview.asWebviewUri(vscode.Uri.joinPath(media, 'shared', 'utils.js'));
    const mdJs = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat', 'markdown.js'));
    const flowJs = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat', 'flow-graph.js'));
    const modelPickerJs = webview.asWebviewUri(vscode.Uri.joinPath(media, 'chat', 'model-picker.js'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
    const logo = webview.asWebviewUri(vscode.Uri.joinPath(media, 'logo.svg'));
    return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} https: data:; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${tokensCss}" rel="stylesheet">
<link href="${css}" rel="stylesheet">
<title>Apotheosys</title>
</head>
<body${isEditor ? ' class="editor-tab"' : ''}>
${isEditor ? '' : '<div id="tabstrip" class="tabstrip" role="tablist" aria-label="Conversas abertas" hidden></div>'}
<div id="messages" aria-live="polite">
  <div id="empty">
    <img class="logo" src="${logo}" alt="">
    <div class="empty-title">Apotheosys</div>
    <div class="empty-sub" id="subtitle"></div>
    <div id="emptyAccounts" class="accounts" hidden></div>
    <div id="recent" class="recent" hidden></div>
    <div class="empty-hint">Enter envia, Shift+Enter quebra linha, Esc interrompe.</div>
  </div>
</div>
<div id="settings" hidden></div>
<div id="composer">
  <div id="banner" role="status" hidden></div>
  <div id="working" aria-live="polite" hidden><span class="spin"></span><span class="w-label">Trabalhando</span><span class="dots"></span><button id="stopLink" type="button" class="linkbtn">parar (Esc)</button></div>
  <button id="pauseExecution" type="button" class="linkbtn" hidden title="Interromper e salvar o progresso para retomar depois">Pausar execução</button>
  <div id="slash" hidden></div>
  <div id="accountsPop" class="accounts pop" hidden></div>
  <div id="picker" class="pop" role="region" aria-label="Seletor de modelos" hidden></div>
  <div id="usagePop" class="pop" hidden></div>
  <div class="box">
    <div id="atts" class="atts" hidden></div>
    <textarea id="input" rows="1" placeholder="O que vamos fazer?  @ chama agente · / comandos · Ctrl+V cola imagem"></textarea>
    <div class="bar">
      <div class="bar-controls">
      <button id="modelBtn" type="button" class="modelbtn" hidden title="Escolher o orquestrador"></button>
      <button id="modelLockBtn" type="button" class="chip model-lock" aria-controls="settings" aria-haspopup="dialog" title="Configurar modelos e esforços permitidos">Trava de IAs</button>
      <button id="fbChip" type="button" class="chip warn" hidden></button>
      <div id="opts"></div>
      <button id="accessChip" type="button" class="chip danger" hidden title="Sem confirmações da IDE. As regras de acesso dos provedores continuam valendo.">Acesso total</button>
      <button id="ctx" type="button" class="chip" hidden title="Anexar o arquivo aberto (clique para ligar/desligar)"></button>
      </div>
      <div class="bar-actions">
      <button id="usage" type="button" class="usagebtn" hidden title="Uso"></button>
      <button id="send" type="button" class="send" title="Enviar (Enter)" aria-label="Enviar mensagem"></button>
      </div>
    </div>
  </div>
</div>
<script nonce="${nonce}" src="${utilsJs}"></script>
<script nonce="${nonce}" src="${mdJs}"></script>
<script nonce="${nonce}" src="${flowJs}"></script>
<script nonce="${nonce}" src="${modelPickerJs}"></script>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }

  dispose() {
    if (this.disposePromise) return this.disposePromise;
    this.removeBridgeContext();
    this.removeLedgerPointer();
    clearTimeout(this.postSessionTimer);
    this.postSessionTimer = null;
    this.clearPostTurnCompact();
    this.clearIdleCompact();
    this.clearSaveTimer();
    this.saveSession();
    if (this.parent) {
      const ep = this.editorPanel;
      this.editorPanel = null;
      this.parent.tabs.delete(this);
      const di = this.parent.dockTabs.indexOf(this);
      if (di > 0) {
        this.parent.dockTabs.splice(di, 1);
        if (this.parent.activeDock === this) {
          this.parent.selectDock(this.parent.dockTabs[Math.min(di, this.parent.dockTabs.length - 1)] || this.parent);
        } else {
          this.parent.postTabs();
        }
      }
      if (this.projectOrchestrator) this.projectOrchestrator.unregisterChannel(this.channelId);
      if (ep) {
        try {
          ep.dispose();
        } catch {}
      }
      this.stop();
      this.disposables.forEach((d) => d.dispose());
      this.disposePromise = Promise.resolve();
      return this.disposePromise;
    }
    if (this.dockTimer) clearTimeout(this.dockTimer);
    this.dockTimer = null;
    if (this.guardTimer) clearTimeout(this.guardTimer);
    this.guardTimer = null;
    if (this.bgStatus) this.bgStatus.dispose();
    this.bgStatus = null;
    this.saveDockState();
    this.dockRestored = false;
    for (const t of [...this.tabs]) t.dispose();
    this.tabs.clear();
    if (this.sideViews) this.sideViews.dispose();
    if (this.uiRegistry) this.uiRegistry.dispose();
    if (this.editorPanel) {
      const ep = this.editorPanel;
      this.editorPanel = null;
      try {
        ep.dispose();
      } catch {}
    }
    this.stop();
    this.ideBridgeInfo = null;
    this.ideBridgeReady = null;
    if (this.ideBridge && typeof this.ideBridge.dispose === 'function') this.ideBridge.dispose();
    if (this.projectOrchestrator) {
      if (this.parent) this.projectOrchestrator.unregisterChannel(this.channelId);
      else if (typeof this.projectOrchestrator.dispose === 'function') this.projectOrchestrator.dispose();
    }
    if (this.gitGraphPanel && typeof this.gitGraphPanel.dispose === 'function') this.gitGraphPanel.dispose();
    this.turnReview?.dispose();
    if (this.hub && typeof this.hub.dispose === 'function') this.hub.dispose();
    Object.values(this.loginPolls).forEach((t) => clearInterval(t));
    this.loginPolls = {};
    (this.installWatch || []).forEach((t) => clearInterval(t));
    const managers = [...this.worktreeManagers.values()];
    this.worktreeManagers.clear();
    this.disposables.forEach((d) => d.dispose());
    this.disposePromise = (async () => {
      try {
        if (this.memory && typeof this.memory.flushHits === 'function') await this.memory.flushHits();
      } catch {}
      await Promise.all(managers.map((wm) => wm.cleanupAll().catch(() => {})));
    })();
    return this.disposePromise;
  }
}

let activeProvider = null;
// índice interno do projeto: um por janela, compartilhado pelas abas de chat
let projectIndexManager = null;

let ideWindowIdPromise = null;
function ownIdeWindowId() {
  if (!isApotheosysIde()) return Promise.resolve(null);
  if (!ideWindowIdPromise)
    ideWindowIdPromise = Promise.resolve(vscode.commands.executeCommand('apotheosys.ide.windowId'))
      .then((id) => (Number.isInteger(id) && id > 0 ? String(id) : null))
      .catch(() => null)
      .then((id) => {
        // IDE antiga, sem o comando: tenta de novo na próxima vez
        if (!id) ideWindowIdPromise = null;
        return id;
      });
  return ideWindowIdPromise;
}

function isApotheosysIde() {
  return /apotheosys/i.test(String(vscode.env.appName || ''));
}

async function setCloseConfirm(context, on) {
  const cfg = vscode.workspace.getConfiguration('window');
  const saved = context.globalState.get('apoCloseConfirmSaved');
  if (on) {
    if (saved) return;
    const info = cfg.inspect('confirmBeforeClose') || {};
    await context.globalState.update('apoCloseConfirmSaved', { had: info.globalValue !== undefined, value: info.globalValue });
    await cfg.update('confirmBeforeClose', 'always', vscode.ConfigurationTarget.Global);
    return;
  }
  if (!saved) return;
  await cfg.update('confirmBeforeClose', saved.had ? saved.value : undefined, vscode.ConfigurationTarget.Global);
  await context.globalState.update('apoCloseConfirmSaved', undefined);
}

function activate(context) {
  const provider = new ApotheosysProvider(context);
  activeProvider = provider;
  const guard = installErrorGuard({
    extensionPath: context.extensionPath,
    log: (line) => provider.output.appendLine(line),
    notify: (message) =>
      provider.post({ type: 'note', text: `Algo falhou por dentro da Apotheosys (${String(message).slice(0, 160)}). Detalhe em Saída → Apotheosys. Se o chat ficar parado, use "parar".` }),
  });
  context.subscriptions.push(guard);
  vscode.commands.executeCommand('setContext', 'apotheosys.working', 0).then(undefined, () => {});
  if (!isApotheosysIde()) setCloseConfirm(context, false).catch(() => {});
  provider.ensureIdeBridge().catch((e) => {
    provider.output.appendLine(`[ide] falha ao iniciar ponte da IDE: ${e.message}`);
  });
  registerInlineEdit(context, provider);
  provider.scheduleWorktreeSweep();
  provider.scheduleAgyProbe();
  provider.scheduleInflightCheck();
  provider.pruneLedgerPointers();
  provider.noteVersionOnActivate();
  provider.scheduleUpdateCheck();
  // cada perfil da IDE tem worker e bancos próprios: a pasta de dados (user-data-dir) mais um id
  // guardado no estado do perfil, que muda de um perfil para outro
  let indexProfileId = context.globalState.get('apotheosys.index.profileId');
  if (typeof indexProfileId !== 'string' || !indexProfileId) {
    indexProfileId = require('crypto').randomUUID();
    context.globalState.update('apotheosys.index.profileId', indexProfileId);
  }
  projectIndexManager = new ProjectIndexManager({
    vscode,
    extensionPath: context.extensionPath,
    version: context.extension.packageJSON.version,
    profile: { storage: context.globalStorageUri.fsPath, id: indexProfileId },
    log: (line) => provider.output.appendLine(line),
  });
  projectIndexManager.start(context);
  provider
    .refreshProviders()
    .then(() => {
      provider.updateBadge();
    })
    .catch(() => {});
  const safe = (fn) => () => fn().catch((e) => provider.postError(e));
  const onActive = (fn) => () => {
    const target = provider.activeChat();
    return fn(target).catch((e) => target.postError(e));
  };
  provider.sideViews = registerSideViews(provider, context);
  registerBrowserView(context);
  registerTerminalView(context);
  const gitContent = new GitContentProvider();
  const gitStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
  gitStatusBar.text = '$(git-merge) Git Graph';
  gitStatusBar.tooltip = 'Abrir Git Graph nativo do Apotheosys';
  gitStatusBar.command = 'apotheosys.gitGraph';
  gitStatusBar.show();
  const versionStatusBar = vscode.window.createStatusBarItem('apotheosys.installedVersion', vscode.StatusBarAlignment.Right, 100);
  versionStatusBar.name = 'Versão do Apotheosys';
  versionStatusBar.text = `Apotheosys v${context.extension.packageJSON.version}`;
  versionStatusBar.tooltip = 'Procurar versão nova do Apotheosys';
  versionStatusBar.command = 'apotheosys.checkForUpdate';
  const reviewContent = (side) => ({
    provideTextDocumentContent(uri) {
      const q = new URLSearchParams(uri.query);
      if (q.get('vazio')) return '';
      const revision = provider.checkpoints.review(q.get('id') || '', workspaceCwd(), q.get('rel') || '');
      if (!revision.ok) return `(${revision.error})`;
      const version = revision[side];
      if (version.state === 'absent') return '';
      return version.buf?.toString('utf8') ?? '(Conteúdo indisponível para esta etapa.)';
    },
  });
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(VIEW_ID, provider, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('apotheosys.hub', provider.hub),
    vscode.workspace.registerTextDocumentContentProvider(GIT_CONTENT_SCHEME, gitContent),
    vscode.workspace.registerTextDocumentContentProvider(BEFORE_SCHEME, reviewContent('before')),
    vscode.workspace.registerTextDocumentContentProvider(AFTER_SCHEME, reviewContent('after')),
    gitContent,
    gitStatusBar,
    versionStatusBar,
    vscode.commands.registerCommand('apotheosys.focus', () => vscode.commands.executeCommand(VIEW_ID + '.focus')),
    vscode.commands.registerCommand('apotheosys.indexStatus', async () => {
      const summary = projectIndexManager && projectIndexManager.enabled() ? projectIndexManager.summary() : null;
      const text = summary ? `Índice interno do projeto: ${summary.text}. ${summary.detail}` : 'O índice interno está desligado ou o projeto aberto não é um repositório Git.';
      const action = await vscode.window.showInformationMessage(text, ...(summary ? ['Reconstruir índice'] : []));
      if (action === 'Reconstruir índice') await projectIndexManager.rebuild();
    }),
    vscode.commands.registerCommand('apotheosys.indexRebuild', () => (projectIndexManager ? projectIndexManager.rebuild() : undefined)),
    vscode.commands.registerCommand('apotheosys.gitGraph', () => provider.gitGraphPanel.show()),
    vscode.commands.registerCommand('apotheosys.reviewChanges', onActive(async (p) => p.openTurnReview())),
    vscode.commands.registerCommand('apotheosys.diagnostics', () =>
      provider.generateDiagnostics().catch((e) => vscode.window.showErrorMessage(`Não consegui gerar o diagnóstico: ${e.message}`))
    ),
    vscode.commands.registerCommand('apotheosys.spendReport', () =>
      provider.spendReport().catch((e) => vscode.window.showErrorMessage(`Não consegui gerar o relatório de gasto: ${e.message}`))
    ),
    vscode.commands.registerCommand('apotheosys.whatsNew', () => provider.whatsNew().catch((e) => vscode.window.showErrorMessage(`Não consegui abrir as novidades: ${e.message}`))),
    vscode.commands.registerCommand('apotheosys.checkForUpdate', () =>
      provider.checkForUpdate(true).catch((e) => vscode.window.showErrorMessage(`Não consegui conferir a versão: ${e.message}`))
    ),
    vscode.commands.registerCommand('apotheosys.openInEditor', (args) => {
      const chId = args && typeof args === 'object' ? String(args.channelId || '') : '';
      if (chId.startsWith('session:')) {
        provider.openChatTab({ conversationId: chId.slice(8) });
        return;
      }
      const target = (chId && provider.dockTabs.find((x) => x.channelId === chId)) || provider.activeDock || provider;
      if (target.docked || target === provider) provider.undockToEditor(target);
      else target.openInEditor(vscode.ViewColumn.Active);
    }),
    vscode.commands.registerCommand('apotheosys.openChatTab', (args) => {
      provider.openChatTab(args);
    }),
    vscode.commands.registerCommand('apotheosys.backgroundChats', () => provider.pickBackground().catch((e) => provider.postError(e))),
    vscode.commands.registerCommand('apotheosys.popOutChat', (args) => provider.popOutChat(args).catch((e) => provider.postError(e))),
    vscode.commands.registerCommand('apotheosys.openPanelTab', (id) => {
      openPanelTab(context, provider.uiRegistry, String(id || ''));
    }),
    vscode.commands.registerCommand('apotheosys.openSideViewTab', (kind, popOut) => {
      if (provider.sideViews) return provider.sideViews.openTab(String(kind || 'agents'), !!popOut);
    }),
    vscode.commands.registerCommand('apotheosys.newChat', () => {
      const target = provider.activeChat();
      if (target.editorPanel && target.editorPanel.active) {
        provider.openChatTab();
        return;
      }
      provider.newDockTab();
    }),
    vscode.commands.registerCommand('apotheosys.history', onActive((p) => p.pickHistory())),
    vscode.commands.registerCommand('apotheosys.clearChat', onActive((p) => p.clearChat())),
    vscode.commands.registerCommand('apotheosys.restart', onActive((p) => p.restart())),
    vscode.commands.registerCommand('apotheosys.settings', onActive((p) => p.openOverlay('settings'))),
    vscode.commands.registerCommand('apotheosys.models', onActive((p) => p.openOverlay('settings', 'modelos'))),
    vscode.commands.registerCommand('apotheosys.rules', () => provider.openRules()),
    vscode.commands.registerCommand('apotheosys.export', onActive((p) => p.exportSession())),
    vscode.commands.registerCommand('apotheosys.compact', onActive((p) => p.compactConversation())),
    vscode.commands.registerCommand('apotheosys.accounts', onActive((p) => p.openOverlay('accounts'))),
    vscode.commands.registerCommand('apotheosys.accountQueue', onActive((p) => p.manageAccounts())),
    vscode.commands.registerCommand('apotheosys.usage', onActive((p) => p.openOverlay('usage'))),
    provider
  );
  versionStatusBar.show();
  // para o teste de interface: quantos chats rodaram o script até mandar "ready"
  const api = { webviewsReady: () => provider.readyWebviews.size };
  // só no teste de interface (run.js define APO_UI_RESULT): acesso ao provider para mandar um prompt
  if (process.env.APO_UI_RESULT) api._provider = provider;
  return api;
}

function deactivate() {
  projectIndexManager?.dispose();
  projectIndexManager = null;
  const p = activeProvider;
  activeProvider = null;
  if (p && typeof p.dispose === 'function') return p.dispose();
  return undefined;
}

// _test: só para os testes de fluxo (test/core-geral.test.js); o VS Code usa activate/deactivate
module.exports = { activate, deactivate, _test: { ApotheosysProvider, detectReposCached, compactLimits, clampSetting, NUM_SETTINGS, BOOL_SETTINGS, compactPrompt } };
