'use strict';
const path = require('path');
const proc = require('./lib/proc');
const modelPolicy = require('./lib/model-policy');
const { findClaude } = require('./engines/claude');
const { findAgy } = require('./engines/gemini');
const { findOnPath, onPath } = require('./engines/locate');

// env: a conta da vez (CLAUDE_CONFIG_DIR / CODEX_HOME de uma conta extra)
function run(exe, args, timeoutMs, input, env, options) {
  return proc.run(exe, args, { ...options, timeoutMs, input, env });
}

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE_MODELS = [
  { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Para trabalho complexo e o dia a dia' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Mais eficiente para tarefas simples' },
  { value: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'Para os desafios mais difíceis' },
  { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'O mais rápido, para respostas rápidas' },
];

const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max|ultra)$/;
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

function groupClaudeModels(rows) {
  const models = new Map();
  for (const row of rows) {
    if (!row || typeof row.value !== 'string' || !/^[\w.-]+$/.test(row.value)) continue;
    const id = row.value === 'fable' && row.resolvedModel === 'claude-fable-5-2' ? row.resolvedModel : row.value;
    const known = CLAUDE_MODELS.find(model => model.value === id && model.resolvedModel === row.resolvedModel);
    const efforts = EFFORT_ORDER.filter(level => Array.isArray(row.supportedEffortLevels) && row.supportedEffortLevels.includes(level));
    models.set(id, {
      value: 'claude:' + id,
      name: id === 'default' ? 'Claude (padrão do CLI)' : row.displayName || id,
      description: known?.description || (id === 'default' ? 'Modelo padrão da conta Claude' : 'via Claude Code'),
      resolvedModel: row.resolvedModel,
      group: 'Claude',
      efforts,
      defaultEffort: efforts.includes('medium') ? 'medium' : efforts[0] || null,
    });
  }
  const defaultModel = models.get('default');
  models.delete('default');
  return defaultModel ? [...models.values(), defaultModel] : [...models.values()];
}

async function fetchClaudeModels(exe, env) {
  const request = JSON.stringify({ type: 'control_request', request_id: 'model-catalog', request: { subtype: 'initialize' } }) + '\n';
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}',
  ];
  const r = await run(exe, args, 8000, request, env);
  for (const line of r.out.split(/\r?\n/)) {
    try {
      const row = JSON.parse(line);
      if (row.type !== 'control_response' || row.response?.request_id !== 'model-catalog') continue;
      const models = row.response.response?.models;
      if (Array.isArray(models)) return groupClaudeModels(models);
    } catch {}
  }
  return [];
}

function groupAgyModels(rows) {
  const fams = new Map();
  rows.forEach(({ id, name }) => {
    const m = id.match(EFFORT_SUFFIX);
    const fam = m ? id.slice(0, -m[0].length) : id;
    const famName = name.replace(/\s*\((Minimal|Low|Medium|High|XHigh|Max|Ultra)\)\s*$/i, '').trim();
    if (!fams.has(fam)) fams.set(fam, { fam, name: famName, efforts: [] });
    if (m && !fams.get(fam).efforts.includes(m[1])) fams.get(fam).efforts.push(m[1]);
  });
  return [...fams.values()].map((f) => {
    const own = /^gemini/i.test(f.fam);
    const efforts = f.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    let description = own ? 'Gemini via Antigravity' : 'via Antigravity';
    if (/flash/i.test(f.fam)) description = 'Rápido e leve';
    else if (/orchestrator/i.test(f.fam)) description = 'Orquestrador do Antigravity';
    return {
      value: 'gemini:' + f.fam,
      name: f.name,
      description,
      group: own ? 'Gemini' : 'Outros via Antigravity',
      efforts,
      defaultEffort: efforts.includes('high') ? 'high' : efforts[efforts.length - 1] || null,
    };
  });
}

const PROVIDERS = {
  claude: {
    id: 'claude',
    name: 'Claude',
    via: 'Claude Code',
    installUrl: 'https://claude.com/claude-code',
    exe: (cfg) => findClaude(cfg.get('claudePath')),
    loginArgs: ['auth', 'login'],
    logoutArgs: ['auth', 'logout'],
    async detect(exe, ctx) {
      const r = await run(exe, ['auth', 'status'], 20000, undefined, ctx && ctx.env);
      if (r.missing) return { status: 'missing', detail: 'Falta instalar o Claude Code (programa de terminal do Claude)' };
      let info = null;
      try {
        info = JSON.parse(r.out.slice(r.out.indexOf('{')));
      } catch {
      }
      if (!info || !info.loggedIn) return { status: 'disconnected', detail: 'Não conectado' };
      const plan = info.subscriptionType || info.planTier || info.authMethod || '';
      const live = await fetchClaudeModels(exe, ctx && ctx.env);
      return {
        status: 'connected',
        detail: [plan && plan.charAt(0).toUpperCase() + plan.slice(1), info.email].filter(Boolean).join(' · '),
        plan,
        email: info.email || '',
        models: live.length ? live : groupClaudeModels(CLAUDE_MODELS.map(model => ({ ...model, supportedEffortLevels: CLAUDE_EFFORTS }))),
      };
    },
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini',
    via: 'Antigravity',
    installUrl: 'https://antigravity.google',
    exe: (cfg) => findAgy(cfg.get('path')),
    loginArgs: [],
    logoutArgs: null,
    async detect(exe, ctx) {
      const env = ctx && ctx.env;
      let r = await run(exe, ['models'], 45000, undefined, env);
      if (!r.missing && !/\t/.test(r.out)) r = await run(exe, ['models'], 45000, undefined, env);
      if (r.missing) return { status: 'missing', detail: 'Falta instalar o Antigravity CLI (agy, programa de terminal do Gemini)' };
      const rows = [];
      r.out.split(/\r?\n/).forEach((line) => {
        const m = line.match(/^(\S+)\t(.+)$/);
        if (m) rows.push({ id: m[1], name: m[2] });
      });
      const models = groupAgyModels(rows);
      if (!models.length) {
        const why = (r.err || r.out || '').trim().split(/\r?\n/).pop();
        return { status: 'disconnected', detail: why && /auth|login|sign/i.test(why) ? 'Não conectado' : why || 'Não conectado' };
      }
      return { status: 'connected', detail: 'Google · Antigravity', models };
    },
  },
  gpt: {
    id: 'gpt',
    name: 'GPT',
    via: 'Codex (conta do ChatGPT)',
    installUrl: 'https://developers.openai.com/codex/cli',
    installCommand: 'npm install -g @openai/codex',
    exe: (cfg) => findOnPath('codex', cfg.get('codexPath')),
    acpExe: (cfg) => findOnPath('codex-acp', cfg.get('codexAcpPath')),
    loginArgs: ['login'],
    logoutArgs: ['logout'],
    async detect(exe, ctx) {
      const r = await run(exe, ['login', 'status'], 20000, undefined, ctx && ctx.env);
      if (r.missing) return { status: 'missing', detail: 'Falta instalar o Codex CLI (programa de terminal da OpenAI)' };
      const text = `${r.out}\n${r.err}`;
      if (/not logged in/i.test(text)) return { status: 'disconnected', detail: 'Não conectado' };
      if (r.timedOut) return { status: 'disconnected', detail: 'O Codex demorou para verificar o login. Use Procurar de novo.' };
      if (r.code !== 0 || !/logged in/i.test(text)) return { status: 'missing', detail: 'O Codex CLI não iniciou corretamente. Reinstale ou confira o caminho configurado.' };
      const how = (text.match(/logged in (?:using|with) ([^\r\n]+)/i) || [])[1] || 'ChatGPT';
      const cached = ctx && ctx.cachedModels && ctx.cachedModels.length ? ctx.cachedModels : null;
      const live = await fetchGptModels(exe, ctx && ctx.env);
      const models = live.length ? live : cached || [{ value: 'gpt:default', name: 'GPT (padrão do Codex)', description: 'O modelo configurado no seu Codex', group: 'GPT' }];
      if (!ctx || ctx.native !== false) return { status: 'connected', detail: `${how.trim()} · Codex CLI`, loggedIn: true, native: true, models };
      const acpExe = ctx && ctx.acpExe;
      const acpOk = !!acpExe && (path.isAbsolute(acpExe) ? proc.isFile(acpExe) : !!onPath(acpExe));
      if (!acpOk) return { status: 'missing', detail: 'Logado, mas falta o adaptador codex-acp', loggedIn: true };
      return { status: 'connected', detail: how.trim(), loggedIn: true, models };
    },
  },
};

const MODEL_EFFORT = /[-/](minimal|low|medium|high|xhigh|max|ultra)$/i;

function groupGptModels(list) {
  const fams = new Map();
  (list || []).forEach((m) => {
    const id = m.modelId || m.id || m.value;
    if (!id) return;
    const e = id.match(MODEL_EFFORT);
    const fam = e ? id.slice(0, -e[0].length) : id;
    const name = String(m.displayName || m.name || id).replace(/\s*[(/]\s*(minimal|low|medium|high|xhigh|max|ultra)\s*\)?\s*$/i, '').trim();
    if (!fams.has(fam)) fams.set(fam, { fam, name, efforts: [], ids: {} });
    const f = fams.get(fam);
    const lv = e ? e[1].toLowerCase() : 'default';
    if (e && !f.efforts.includes(lv)) f.efforts.push(lv);
    for (const effort of m.supportedReasoningEfforts || []) {
      const level = effort.reasoningEffort;
      if (level && !f.efforts.includes(level)) f.efforts.push(level);
    }
    if (m.defaultReasoningEffort) f.defaultEffort = m.defaultReasoningEffort;
    if (m.description) f.description = m.description;
    f.ids[lv] = id;
  });
  const ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  return [...fams.values()].map((f) => {
    const efforts = f.efforts.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
    return {
      value: 'gpt:' + f.fam,
      name: f.name,
      description: f.description || 'via Codex',
      group: 'GPT',
      efforts,
      defaultEffort: f.defaultEffort || (efforts.includes('medium') ? 'medium' : efforts[0] || null),
      ids: f.ids,
    };
  });
}

const UNIFIED_CHOICE = {
  value: 'unified:auto',
  name: 'Apotheosys (todas as IAs)',
  description: 'Escolhe a melhor IA conectada para cada parte e troca sozinho quando uma bate o limite',
  group: 'Apotheosys',
  efforts: [],
  defaultEffort: null,
};

function unifiedChoice(connectedIds) {
  const ids = (connectedIds || []).filter(Boolean);
  return ids.length ? { ...UNIFIED_CHOICE, members: ids } : null;
}

async function fetchClaudeUsage(exe, env) {
  const limits = modelPolicy.fromEnv(env || {});
  const selection = modelPolicy.restricted(limits.policy, 'claude') ? modelPolicy.resolve('claude', 'haiku', 'low', limits.catalog, limits.policy) : null;
  const r = await run(exe, ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', ...(selection ? ['--model', selection.model, ...(selection.effort ? ['--effort', selection.effort] : []), '--tools', ''] : [])], 40000, undefined, selection ? { ...env, CLAUDE_CODE_EFFORT_LEVEL: selection.effort || '' } : env);
  let text = '';
  const out = String(r.out || '');
  try {
    const start = out.indexOf('{');
    const data = JSON.parse(start >= 0 ? out.slice(start) : out);
    text = typeof data.result === 'string' ? data.result : out;
  } catch {
    text = out;
  }
  const windows = parseClaudeUsage(text);
  const i = text.search(/What's contributing/i);
  const insights = i >= 0 ? text.slice(i).split(/\r?\n/).slice(2).join('\n').trim() : '';
  const ok = windows.length > 0;
  let error = '';
  if (!ok) {
    if (r.timedOut) error = 'a leitura demorou demais';
    else if (r.missing) error = 'CLI do Claude não encontrado';
    else if (/log\s?in|not logged|authenticat|sign in|unauthor/i.test(`${text}\n${r.err || ''}`)) error = 'conta sem login';
    else error = String(r.err || '').trim().split(/\r?\n/)[0].slice(0, 120) || 'resposta do /usage sem as janelas de uso';
  }
  return { windows, insights, at: Date.now(), ok, error };
}

function parseClaudeUsage(text) {
  const windows = [];
  const labels = [
    [/^current session$/i, 'Sessão (janela de 5h)', 'five_hour'],
    [/^current week(?: \(all models\))?$/i, 'Semana (todos os modelos)', 'seven_day'],
    [/^current week \((opus|sonnet)(?: only)?\)$/i, 'Semana ($1)', 'model'],
    [/^current week \((.+)\)$/i, 'Semana ($1)', null],
  ];
  for (const line of String(text || '').split(/\r?\n/)) {
    const clean = line.replace(/\*\*/g, '');
    const match = clean.match(/^[\s*\-•>]*(Current [^:]+?)\s*:\s*(\d+(?:[.,]\d+)?)\s*%\s*(used|remaining)\b(.*)$/i);
    if (!match) continue;
    const percent = Number(match[2].replace(',', '.'));
    if (!Number.isFinite(percent) || percent > 100) continue;
    const reset = match[4].match(/\bresets?\s+(.+)/i);
    const choice = labels.find(([pattern]) => pattern.test(match[1]));
    const label = choice ? match[1].replace(choice[0], choice[1]) : match[1];
    const key = choice?.[2] === 'model' ? 'seven_day_' + match[1].match(choice[0])[1].toLowerCase() : choice?.[2] || null;
    const utilization = (match[3].toLowerCase() === 'remaining' ? 100 - percent : percent) / 100;
    windows.push({ key, label, utilization, resets: reset?.[1].trim() || '' });
  }
  return windows;
}

async function fetchGeminiUsage(exe, env) {
  const timeoutSec = 60;
  const r = await run(exe, ['-p', '/usage', '--output-format', 'json', '--print-timeout', `${timeoutSec}s`], (timeoutSec + 15) * 1000, undefined, env);
  let data = null;
  try {
    data = JSON.parse(r.out.slice(r.out.indexOf('{')));
  } catch {
  }
  const groups = ((data && data.command && data.command.data && data.command.data.groups) || []).map((g) => ({
    name: /^gemini/i.test(g.name) ? 'Modelos Gemini' : g.name.replace(/^Claude and GPT models$/i, 'Claude e GPT (via Antigravity)'),
    models: String(g.description || '').replace(/^Models within this group:\s*/i, ''),
    windows: (g.buckets || []).map((b) => {
      const rem = b.remaining_fraction === null || b.remaining_fraction === undefined || b.remaining_fraction === '' ? NaN : Number(b.remaining_fraction);
      const utilization = Number.isFinite(rem) ? Math.max(0, Math.min(1, 1 - rem)) : 0;
      const resetMs = b.reset_time ? Date.parse(b.reset_time) : NaN;
      return {
        key: b.window === '5h' ? 'five_hour' : b.window === 'weekly' ? 'seven_day' : b.window,
        label: b.window === '5h' ? 'Janela de 5h' : b.window === 'weekly' ? 'Semana' : b.name,
        utilization,
        resetsAt: Number.isFinite(resetMs) ? Math.floor(resetMs / 1000) : null,
      };
    }),
  }));
  return { groups, at: Date.now(), ok: groups.length > 0 };
}

// ---------- instalação pelo botão, sem precisar de administrador ----------
const NO_PERMISSION = /EACCES|EPERM|permission denied|access is denied|acesso negado|operation not permitted/i;
const GPT_PACKAGES = ['@openai/codex'];
const CODEX_INSTALL_URL = 'https://chatgpt.com/codex/install.sh';

function installSteps(id, platform, home) {
  const win = platform === 'win32';
  if (id === 'claude') {
    return win
      ? [{ cmd: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex'], manual: 'irm https://claude.ai/install.ps1 | iex   (no PowerShell)' }]
      : [{ cmd: 'bash', args: ['-c', 'curl -fsSL https://claude.ai/install.sh | bash'], manual: 'curl -fsSL https://claude.ai/install.sh | bash' }];
  }
  if (id === 'gpt') {
    if (win) return [{ cmd: 'npm', args: ['install', '-g', ...GPT_PACKAGES], manual: `npm install -g ${GPT_PACKAGES.join(' ')}` }];
    if (platform === 'linux' || platform === 'darwin') return [{
      cmd: 'sh',
      args: ['-c', 'script=$(mktemp) || exit 1; trap \'rm -f -- "$script"\' EXIT; curl -fsSL "$1" -o "$script" && sh "$script"', 'codex-install', CODEX_INSTALL_URL],
      env: { CODEX_NON_INTERACTIVE: '1', CODEX_INSTALL_DAEMON_ONLY: '0', CODEX_INSTALL_DEFER_SELECTION: '0', CODEX_INSTALL_DIR: path.join(home, '.local', 'bin') },
      manual: `curl -fsSL ${CODEX_INSTALL_URL} | sh`,
    }];
  }
  return [];
}

// Conversa curta com o `codex app-server` (JSON-RPC, uma linha por mensagem): initialize e os
// pedidos dados. Devolve { [id]: resposta } com o que chegou antes do tempo acabar.
function codexAppServer(exe, requests, env, timeoutMs) {
  return new Promise((resolve) => {
    const got = {};
    const want = new Set(requests.map((r) => r.id));
    let buf = '';
    let child;
    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      proc.killTree(child);
      resolve(got);
    };
    try {
      child = proc.guardStreams(proc.spawnSafe(exe, ['app-server'], { env, group: true }));
    } catch {
      return resolve(got);
    }
    timer = setTimeout(finish, timeoutMs || 25000);
    const send = (m) => {
      try {
        child.stdin.write(JSON.stringify(m) + '\n');
      } catch {}
    };
    child.on('error', finish);
    child.on('close', finish);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let m = null;
        try {
          m = JSON.parse(line);
        } catch {}
        if (!m || m.id == null || m.method) continue;
        if (m.id === 1) {
          send({ method: 'initialized' });
          requests.forEach(send);
        } else if (want.has(m.id)) {
          got[m.id] = m;
          want.delete(m.id);
          if (!want.size) finish();
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'apotheosys', title: 'Apotheosys', version: '1' }, capabilities: null } });
  });
}

function gptWindow(w, fallbackKey) {
  if (w?.usedPercent == null) return null;
  const used = Number(w.usedPercent);
  if (!Number.isFinite(used)) return null;
  const mins = Number(w.windowDurationMins) || 0;
  const key = mins === 300 ? 'five_hour' : mins === 10080 ? 'seven_day' : mins ? `${mins}m` : fallbackKey;
  let label = 'Janela';
  if (key === 'five_hour') label = 'Janela de 5h';
  else if (key === 'seven_day') label = 'Semana';
  else if (mins >= 1440) label = `Janela de ${Math.round(mins / 1440)} dias`;
  else if (mins) label = `Janela de ${Math.round(mins / 60)}h`;
  const resetsAt = Number(w.resetsAt);
  return { key, label, utilization: Math.max(0, Math.min(1, used / 100)), resetsAt: Number.isFinite(resetsAt) && resetsAt > 0 ? Math.floor(resetsAt) : null };
}

function gptSnapshotWindows(s) {
  if (!s) return [];
  return [gptWindow(s.primary, 'five_hour'), gptWindow(s.secondary, 'seven_day')].filter(Boolean);
}

// resposta de account/rateLimits/read -> leitura no formato das outras IAs
function parseGptRateLimits(res) {
  const r = res || {};
  const by = r.rateLimitsByLimitId || {};
  const main = by.codex || r.rateLimits || null;
  const windows = gptSnapshotWindows(main);
  // outros baldes (limite próprio de um modelo): só mostra, não trava o GPT inteiro
  const buckets = Object.entries(by)
    .filter(([, s]) => s && s !== main)
    .map(([id, s]) => ({ name: s.limitName || s.normalModelSlug || id, windows: gptSnapshotWindows(s) }))
    .filter((b) => b.windows.length);
  const planRaw = (main && main.planType) || '';
  const plan = planRaw ? String(planRaw).charAt(0).toUpperCase() + String(planRaw).slice(1) : '';
  return { windows, buckets, plan, blocked: r.ordinaryUsageAllowed === false, at: Date.now(), ok: windows.length > 0 };
}

async function fetchGptUsage(exe, env) {
  const got = await codexAppServer(exe, [{ id: 2, method: 'account/rateLimits/read', params: { excludeResetCreditDetails: true } }], env, 25000);
  const m = got[2];
  if (!m || !m.result) return { windows: [], at: Date.now(), ok: false, error: (m && m.error && m.error.message) || 'sem resposta do Codex' };
  return parseGptRateLimits(m.result);
}

async function fetchGptModels(exe, env) {
  const rows = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const got = await codexAppServer(exe, [{ id: 2, method: 'model/list', params: { includeHidden: false, ...(cursor ? { cursor } : {}) } }], env, 15000);
    const result = got[2] && got[2].result;
    if (!result || !Array.isArray(result.data)) break;
    rows.push(...result.data.filter((m) => !m.hidden));
    if (!result.nextCursor || result.nextCursor === cursor) break;
    cursor = result.nextCursor;
  }
  return groupGptModels(rows);
}

module.exports = { PROVIDERS, run, groupClaudeModels, groupAgyModels, groupGptModels, fetchGptModels, fetchClaudeUsage, fetchGeminiUsage, fetchGptUsage, parseClaudeUsage, parseGptRateLimits, codexAppServer, installSteps, NO_PERMISSION, UNIFIED_CHOICE, unifiedChoice };
