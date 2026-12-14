'use strict';
const { redactSecrets } = require('./usage-insights');

const MAX_LOG_LINES = 300;
const MAX_ERROR_LINES = 40;
const MAX_SESSIONS = 10;
const DEFAULT_CLIS = ['claude', 'agy', 'codex'];
const ERROR_LINE_RE = /falha|erro|error|failed|exception|limite|limit|\b429\b|sem\s+cota/i;

function isSecretName(name) {
  const words = String(name || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return words.some((w) => /^(?:key|apikey|token|secret|password|passwd|pwd|senha)\d*$/.test(w));
}

function isSafeValue(val) {
  if (/^["']?\[segredo\]["']?$/i.test(val)) return true;
  if (/^(?:true|false|null|undefined|\(vazio\))$/i.test(val)) return true;
  return false;
}

function maskValue(val) {
  if (val.startsWith('"') && val.endsWith('"')) return '"[segredo]"';
  if (val.startsWith("'") && val.endsWith("'")) return "'[segredo]'";
  return '[segredo]';
}

function redactAll(text) {
  let out = redactSecrets(String(text == null ? '' : text));

  // Complemento para tokens e chaves de autenticação (incluindo formatos curtos ou com padding base64)
  out = out
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[segredo]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[segredo]')
    .replace(/\bxox[a-z]-[0-9A-Za-z-]{8,}\b/g, '[segredo]')
    .replace(/\bAIza[0-9A-Za-z_-]{8,}\b/g, '[segredo]')
    .replace(/\b(Bearer\s+)(?!\[segredo\])[^\s,;'"`}\]]{4,}/gi, '$1[segredo]');

  // Valores de variáveis/campos com nome KEY/TOKEN/SECRET/PASSWORD ("nome": "valor" ou `nome`: valor)
  out = out.replace(
    /((["'`])([A-Za-z][A-Za-z0-9_.-]*)\2\s*[:=]\s*)("[^"\r\n]+"|'[^'\r\n]+'|[^\s,;'"`}\]&]+)/g,
    (m, prefix, _q, name, val) => {
      if (!isSecretName(name) || isSafeValue(val)) return m;
      return `${prefix}${maskValue(val)}`;
    }
  );

  // Valores em formato NOME=valor ou nome: valor
  out = out.replace(
    /(^|[\s,{([;&?])([A-Za-z][A-Za-z0-9_.-]*)(\s*[:=]\s*)("[^"\r\n]+"|'[^'\r\n]+'|[^\s,;'"`}\]&]+)/gm,
    (m, lead, name, sep, val) => {
      if (!isSecretName(name) || isSafeValue(val)) return m;
      return `${lead}${name}${sep}${maskValue(val)}`;
    }
  );

  // Caminhos da pasta do usuário (Windows, Linux e macOS)
  out = out
    .replace(/[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)[^\\/\s'"`<>|;,)\]}]+/gi, '~')
    .replace(/(^|[\s'"`(=,:;[{]|file:\/\/)(?:\/home\/|\/Users\/)[^\\/\s'"`<>|;,)\]}]+/g, '$1~');

  // E-mails
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<email>');

  return out;
}

function firstLine(text) {
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[0] || '';
}

function splitLines(text) {
  const s = String(text || '').replace(/\r\n?/g, '\n');
  if (!s) return [];
  const lines = s.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function formatTimestamp(ts) {
  if (ts == null || ts === '') return 'desconhecida';
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const ms = ts < 1e12 ? ts * 1000 : ts;
    return new Date(ms).toISOString();
  }
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? String(ts).trim() : d.toISOString();
}

function formatPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '?%';
  const pct = n >= 0 && n <= 1 ? Math.round(n * 100) : Math.round(n);
  return `${pct}%`;
}

function formatUntil(until) {
  if (until == null || until === '') return '';
  if (typeof until === 'number' && Number.isFinite(until)) {
    const ms = until < 1e12 ? until * 1000 : until;
    return new Date(ms).toISOString();
  }
  return String(until).trim();
}

function formatSettingValue(value) {
  if (value === undefined || value === null || value === '') return '(vazio)';
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function codeFence(content, lang) {
  const text = String(content || '');
  const matches = text.match(/`{3,}/g) || [];
  const maxLen = matches.reduce((acc, m) => Math.max(acc, m.length), 2);
  const fence = '`'.repeat(maxLen + 1);
  return `${fence}${lang || ''}\n${text}\n${fence}`;
}

function plainText(text) {
  return String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
}

function asksForTurnLog(text) {
  const value = plainText(text).replace(/[,?!\.]+$/g, '');
  const match = /^(?:(?:me\s+)?(?:da|de|mostra|mostre|manda|mande|traz|traga|quero ver|preciso ver|gera|gere|pega|pegue|passe|envie)(?:\s+(?:pra mim|para mim|me))?\s+)?(?:(?:o|um|os)\s+)?logs?(?:\s+(.*))?$/.exec(value);
  if (!match) return false;
  const subject = match[1] || '';
  if (/\.(?:log|txt)\b|\b(?:build|compilacao|terminal|emulador|servidor)\b/.test(subject)) return false;
  return !subject || /^(?:do que aconteceu|d[oa]s? (?:erros?|falhas?|turno|agente|chat)|des[st][ea] (?:erro|falha|turno|agente|chat)|da ultima (?:falha|execucao)|aqui no chat)\b/.test(subject);
}

function refersToTurnFailure(text) {
  const value = plainText(text);
  return /\b(?:erro|falh[ao]|falhou|travou|timeout|travamento|interrompido|parou|encerrou)\b/.test(value) &&
    /\b(?:o que aconteceu|por que|porque|anterior|ultimo|ultima|esse|essa|isso|aquele|aquela|aqui|agora|turno)\b/.test(value);
}

function recentTurnDiagnostics(events) {
  let end;
  let gateFailure;
  let agentError;
  let notes = [];
  let turns = 0;
  const agentFailure = /a conclusão de .+ não foi confirmada|o agente ficou .+ sem atualização|a ponte parou de enviar sinais|a espera pelos agentes atingiu|cota .+ acabou|a ia ficou .+ sem enviar sinal|o turno atingiu .+ sem uma resposta|limite de cota configurado|margem de cota .+ foi atingida/i;
  for (let i = (events || []).length - 1; i >= 0 && turns < 6; i--) {
    const event = events[i];
    if (event.type === 'turnEnd' && !end) end = event;
    const update = event.update;
    if (!gateFailure && update?.sessionUpdate === 'gate_status') {
      if (update.state === 'failed') gateFailure = update.reason || 'A revisão falhou. O histórico não registrou o motivo.';
      else if (update.reviewFailure) gateFailure = update.reviewFailure;
    }
    if (!agentError && update?.status === 'failed' && update.agentStats?.failureReason) {
      agentError = `${update.agentStats.workerStarted === false ? 'O agente falhou antes de iniciar' : 'Falha do agente'}. ${update.agentStats.failureReason}`;
    }
    if (event.type === 'note' && typeof event.text === 'string' && (agentFailure.test(event.text) || /^Atenção: o subagente/.test(event.text))) {
      if (notes.length < 4) notes.unshift(event.text);
    }
    if (event.type !== 'user') continue;
    turns++;
    if (end?.stopReason === 'error' || gateFailure || agentError || notes.some(note => agentFailure.test(note))) {
      const time = at => typeof at === 'number' && at > 0 ? new Date(at).toLocaleString('pt-BR') : '';
      const engine = { agy: 'Antigravity', agyc: 'Claude via Antigravity', claude: 'Claude', codex: 'Codex', gemini: 'Gemini' }[end?.engine];
      const details = [
        time(event.at) && `Início do pedido em ${time(event.at)}.`,
        engine && `Orquestrador ${engine}.`,
        gateFailure && `Porta de entrada. ${gateFailure}`,
        agentError,
        ...notes,
        end?.errorMessage,
        end?.stopReason === 'error' && `O turno terminou com erro${time(end.at) ? ` em ${time(end.at)}` : ''}.`,
      ].filter(Boolean).map(line => firstLine(redactAll(line)).slice(0, 500));
      return codeFence([...new Set(details)].join('\n'), 'text');
    }
    end = null;
    gateFailure = null;
    agentError = null;
    notes = [];
  }
  return '';
}

async function probeCliVersion(name, exe, run) {
  if (!exe) return `- CLI \`${name}\`: não encontrado`;
  if (typeof run !== 'function') return `- CLI \`${name}\`: não verificado (\`${exe}\`)`;
  try {
    const res = await run(exe, ['--version']);
    if (!res || typeof res !== 'object') {
      return `- CLI \`${name}\`: erro (sem resposta) (\`${exe}\`)`;
    }
    if (res.missing) {
      return `- CLI \`${name}\`: não encontrado (\`${exe}\`)`;
    }
    if (res.code === 0) {
      const ver = firstLine(res.out) || firstLine(res.err) || 'ok';
      return `- CLI \`${name}\`: ${ver} (\`${exe}\`)`;
    }
    const detail = firstLine(res.err) || firstLine(res.out);
    const reason = detail ? `código ${res.code}: ${detail}` : `código ${res.code}`;
    return `- CLI \`${name}\`: erro (${reason}) (\`${exe}\`)`;
  } catch (err) {
    const msg = firstLine(err && err.message ? err.message : String(err || 'erro desconhecido'));
    return `- CLI \`${name}\`: erro (${msg}) (\`${exe}\`)`;
  }
}

async function renderVersions(ext, exes, run) {
  const info = ext && typeof ext === 'object' ? ext : {};
  const exeMap = exes && typeof exes === 'object' ? exes : {};
  const cliNames = [...DEFAULT_CLIS];
  for (const k of Object.keys(exeMap)) {
    if (!cliNames.includes(k)) cliNames.push(k);
  }

  const system =
    info.platform && info.arch
      ? `${info.platform} (${info.arch})`
      : info.platform || info.arch || 'desconhecido';

  const cliLines = await Promise.all(cliNames.map((name) => probeCliVersion(name, exeMap[name], run)));

  return [
    '## Versões',
    '',
    `- Extensão: ${info.version || 'desconhecida'}`,
    `- VS Code: ${info.vscodeVersion || 'desconhecida'}`,
    `- Sistema: ${system}`,
    `- Node: ${info.node || 'desconhecida'}`,
    ...cliLines,
  ].join('\n');
}

function renderProviders(providers) {
  const lines = ['## IAs', ''];
  if (!Array.isArray(providers) || !providers.length) {
    lines.push('Nenhuma IA informada.');
    return lines.join('\n');
  }
  for (const p of providers) {
    if (!p || typeof p !== 'object') continue;
    const id = p.id ? String(p.id) : '';
    const name = p.name ? String(p.name) : '';
    const title =
      name && id && name.toLowerCase() !== id.toLowerCase()
        ? `**${name}** (\`${id}\`)`
        : `**${name || id || '(sem nome)'}**`;
    const state = p.enabled === false ? 'desligada' : 'ligada';
    const status = p.status ? String(p.status) : 'desconhecido';
    lines.push(`- ${title}: ${status} (${state})`);
    if (Array.isArray(p.limits) && p.limits.length) {
      for (const l of p.limits) {
        if (!l || typeof l !== 'object') continue;
        const label = l.label ? String(l.label) : 'cota';
        const pct = formatPercent(l.utilization);
        const notes = [];
        if (l.exhausted) notes.push('esgotada');
        const until = formatUntil(l.until);
        if (until) notes.push(`até ${until}`);
        lines.push(`  - ${label}: ${pct}${notes.length ? ` (${notes.join(', ')})` : ''}`);
      }
    } else {
      lines.push('  - Cotas: sem leitura');
    }
  }
  return lines.join('\n');
}

function renderSettings(settings) {
  const lines = ['## Configurações', ''];
  const entries = Object.entries(settings && typeof settings === 'object' ? settings : {})
    .filter(([k]) => k.startsWith('apotheosys.'))
    .sort((a, b) => a[0].localeCompare(b[0]));

  if (!entries.length) {
    lines.push('Nenhuma configuração apotheosys.* informada.');
    return lines.join('\n');
  }
  for (const [k, v] of entries) {
    lines.push(`- \`${k}\`: ${formatSettingValue(v)}`);
  }
  return lines.join('\n');
}

function renderAgyProbe(agyProbe) {
  const lines = ['## Conferência do agy', ''];
  if (!agyProbe || typeof agyProbe !== 'object') {
    lines.push('Nenhuma conferência registrada.');
    return lines.join('\n');
  }
  lines.push(`- Versão testada: ${agyProbe.version || 'desconhecida'}`);
  lines.push(`- Resultado: ${agyProbe.ok ? 'ok' : 'com problemas'}`);
  lines.push(`- Data: ${agyProbe.at != null ? formatTimestamp(agyProbe.at) : 'desconhecida'}`);
  const problems = Array.isArray(agyProbe.problems) ? agyProbe.problems.filter(Boolean) : [];
  if (problems.length) {
    lines.push('- Problemas:');
    for (const prob of problems) {
      lines.push(`  - ${String(prob)}`);
    }
  } else {
    lines.push('- Problemas: nenhum');
  }
  return lines.join('\n');
}

function formatByEngine(byEngine) {
  if (!byEngine || typeof byEngine !== 'object') return '';
  const parts = Object.entries(byEngine)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([eng, info]) => {
      const tok =
        typeof info === 'number'
          ? info
          : info && Number.isFinite(Number(info.tokens))
            ? Number(info.tokens)
            : 0;
      return `${eng}: ${tok} tokens`;
    });
  return parts.length ? ` [${parts.join(', ')}]` : '';
}

function renderSessions(sessions) {
  const lines = ['## Conversas recentes', ''];
  if (!Array.isArray(sessions) || !sessions.length) {
    lines.push('Nenhuma conversa registrada.');
    return lines.join('\n');
  }
  const recent = sessions
    .filter((s) => s && typeof s === 'object')
    .slice()
    .sort((a, b) => (Number(b.updated) || 0) - (Number(a.updated) || 0))
    .slice(0, MAX_SESSIONS);

  if (!recent.length) {
    lines.push('Nenhuma conversa registrada.');
    return lines.join('\n');
  }
  for (const s of recent) {
    const title = firstLine(s.title) || '(sem título)';
    const id = s.id ? String(s.id) : '(sem id)';
    const updated = s.updated != null ? formatTimestamp(s.updated) : 'sem data';
    const spend = s.spend && typeof s.spend === 'object' ? s.spend : null;
    const turns = Number.isFinite(Number(s.turns))
      ? Number(s.turns)
      : spend && Number.isFinite(Number(spend.turns))
        ? Number(spend.turns)
        : 0;
    const tokens = spend && Number.isFinite(Number(spend.tokens)) ? Number(spend.tokens) : 0;
    const byEngine = spend ? formatByEngine(spend.byEngine) : '';
    lines.push(`- **${title}** (\`${id}\`) | ${updated} | ${turns} turno(s) | ${tokens} tokens${byEngine}`);
  }
  return lines.join('\n');
}

function renderErrors(allLogLines) {
  const lines = ['## Últimos erros', ''];
  const matches = allLogLines.filter((line) => ERROR_LINE_RE.test(line));
  if (!matches.length) {
    lines.push('Nenhum erro recente encontrado no log.');
    return lines.join('\n');
  }
  const tail = matches.slice(-MAX_ERROR_LINES);
  if (matches.length > MAX_ERROR_LINES) {
    lines.push(`Exibindo os últimos ${MAX_ERROR_LINES} de ${matches.length} erros encontrados.`, '');
  }
  lines.push(codeFence(tail.join('\n'), 'text'));
  return lines.join('\n');
}

function renderLog(allLogLines) {
  const lines = ['## Log', ''];
  if (!allLogLines.length) {
    lines.push('Log vazio.');
    return lines.join('\n');
  }
  const tail = allLogLines.slice(-MAX_LOG_LINES);
  if (allLogLines.length > MAX_LOG_LINES) {
    lines.push(`Exibindo as últimas ${MAX_LOG_LINES} de ${allLogLines.length} linhas.`, '');
  }
  lines.push(codeFence(tail.join('\n'), 'text'));
  return lines.join('\n');
}

async function buildDiagnostics(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const now = d.now != null ? d.now : Date.now();
  const allLogLines = splitLines(d.log);

  const header = ['# Diagnóstico do Apotheosys', '', `Gerado em: ${formatTimestamp(now)}`].join('\n');
  const versions = await renderVersions(d.ext, d.exes, d.run);
  const providers = renderProviders(d.providers);
  const settings = renderSettings(d.settings);
  const agyProbe = renderAgyProbe(d.agyProbe);
  const sessions = renderSessions(d.sessions);
  const errors = renderErrors(allLogLines);
  const log = renderLog(allLogLines);

  const report = [header, versions, providers, settings, agyProbe, sessions, errors, log].join('\n\n') + '\n';
  return redactAll(report);
}

module.exports = { buildDiagnostics, redactAll, asksForTurnLog, refersToTurnFailure, recentTurnDiagnostics };
