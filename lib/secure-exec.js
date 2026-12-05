'use strict';
const proc = require('./proc');
const { buildRules, redactWithRules, maxVariantLength } = require('./redact');

const REF_RE = /\{\{secret:([A-Z0-9_]{1,64})\}\}/g;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const DEFAULT_TIMEOUT_MS = 60000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 600000;
const COLLECT_LIMIT = 4 * 1024 * 1024;
// saída devolvida à IA: 30 mil por fluxo, com começo e fim (o meio é cortado). Quem chamar pode
// pedir mais, até o teto de 200 mil.
const DEFAULT_MAX_CHARS = 30000;
const HARD_MAX_CHARS = 200000;
const REF_ENV_PREFIX = 'APO_SECRET_';

function refNames(text) {
  const out = [];
  String(text == null ? '' : text).replace(REF_RE, (m, n) => {
    out.push(n);
    return m;
  });
  return out;
}

function pickShell(shell) {
  if (!shell) return null;
  const win = process.platform === 'win32';
  const raw = shell === true ? 'default' : String(shell).trim().toLowerCase();
  if (!raw || raw === 'false') return null;
  const kind = raw === 'default' || raw === 'true' ? (win ? 'powershell' : 'sh') : raw;
  if (kind === 'powershell' || kind === 'pwsh') {
    return {
      kind: 'powershell',
      exe: kind === 'pwsh' ? 'pwsh' : win ? 'powershell.exe' : 'pwsh',
      args: (c) => ['-NoProfile', '-NonInteractive', '-Command', c],
      ref: (v) => `$env:${v}`,
    };
  }
  if (kind === 'cmd') return { kind: 'cmd', exe: 'cmd.exe', args: (c) => ['/d', '/s', '/c', c], ref: (v) => `%${v}%` };
  if (kind === 'bash') return { kind: 'bash', exe: 'bash', args: (c) => ['-c', c], ref: (v) => '${' + v + '}' };
  if (kind === 'sh') return { kind: 'sh', exe: 'sh', args: (c) => ['-c', c], ref: (v) => '${' + v + '}' };
  throw new Error('Shell não suportado. Use "default", "powershell", "pwsh", "cmd", "bash" ou "sh".');
}

function truncateMiddle(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  const half = Math.floor(limit / 2);
  return {
    text: `${text.slice(0, half)}\n...[saída truncada: ${text.length} caracteres no total, o meio foi cortado. Filtre a saída se precisar de outra parte]...\n${text.slice(-half)}`,
    truncated: true,
  };
}

function collector() {
  const chunks = [];
  let size = 0;
  let capped = false;
  return {
    push(d) {
      if (capped) return;
      const room = COLLECT_LIMIT - size;
      if (d.length > room) {
        chunks.push(d.slice(0, room));
        size = COLLECT_LIMIT;
        capped = true;
        return;
      }
      chunks.push(d);
      size += d.length;
    },
    value: () => chunks.join(''),
    capped: () => capped,
  };
}

async function runSecure(opts, vault, deps) {
  const o = opts || {};
  if (!vault || typeof vault.resolveEnv !== 'function' || typeof vault.allSecrets !== 'function') {
    throw new Error('O cofre de segredos não está disponível.');
  }
  const command = String(o.command == null ? '' : o.command).trim();
  if (!command) throw new Error('Informe "command".');
  if (/\0/.test(command)) throw new Error('Comando inválido.');
  const args = Array.isArray(o.args) ? o.args.map((a) => String(a == null ? '' : a)) : [];
  if (args.length > 500) throw new Error('Argumentos demais.');
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(Number(o.timeoutMs)) || DEFAULT_TIMEOUT_MS));
  const maxChars = Math.max(1000, Math.min(HARD_MAX_CHARS, Math.floor(Number(o.maxChars)) || DEFAULT_MAX_CHARS));
  const shell = pickShell(o.shell);

  const mapping = {};
  const literalEnv = {};
  const rawEnv = o.env && typeof o.env === 'object' && !Array.isArray(o.env) ? o.env : {};
  for (const key of Object.keys(rawEnv)) {
    if (!ENV_RE.test(key)) throw new Error(`Nome de variável de ambiente inválido: ${key}`);
    const val = rawEnv[key];
    if (typeof val === 'string' && /^secret:/.test(val)) mapping[key] = val.slice(7);
    else {
      const s = String(val == null ? '' : val);
      if (/\0/.test(s)) throw new Error(`Valor inválido para ${key}.`);
      literalEnv[key] = s;
    }
  }

  const refs = new Set([...refNames(command), ...args.flatMap(refNames), ...refNames(o.input)]);
  const refEnv = {};
  for (const name of refs) refEnv[`${REF_ENV_PREFIX}${name}`] = name;

  const injected = await vault.resolveEnv({ ...mapping, ...refEnv });
  const refValue = (name) => injected[`${REF_ENV_PREFIX}${name}`];

  let spawnExe = command;
  let finalArgs = args;
  if (shell) {
    const line = [command, ...args].join(' ').replace(REF_RE, (m, n) => shell.ref(`${REF_ENV_PREFIX}${n}`));
    spawnExe = shell.exe;
    finalArgs = shell.args(line);
  } else {
    spawnExe = command.replace(REF_RE, (m, n) => refValue(n));
    finalArgs = args.map((a) => a.replace(REF_RE, (m, n) => refValue(n)));
  }
  const input = o.input == null ? null : String(o.input).replace(REF_RE, (m, n) => refValue(n));

  const all = await vault.allSecrets();
  const known = new Map(all.map((s) => [s.name, s]));
  // Credentials supplied for this command stay ephemeral; mask echoed values
  // without requiring the user to save them in the vault.
  for (const [key, value] of Object.entries(literalEnv)) {
    const credential = /PASS(?:WORD|WD)?|SECRET|API_?KEY|CREDENTIAL/i.test(key);
    if (value && (credential || (/TOKEN/i.test(key) && value.length >= 8))) known.set(`ENV_${key}`, { name: `ENV_${key}`, value });
  }
  for (const key of Object.keys(injected)) {
    const name = refEnv[key] || mapping[key];
    if (name && !known.has(name)) known.set(name, { name, value: injected[key] });
  }
  const rules = buildRules([...known.values()]);
  const clean = (text) => redactWithRules(text, rules);

  const env = { ...literalEnv, ...injected };
  const spawnFn = (deps && deps.spawnSafe) || proc.spawnSafe;
  const killFn = (deps && deps.killTree) || proc.killTree;

  const outBuf = collector();
  const errBuf = collector();

  const result = await new Promise((resolve) => {
    let finished = false;
    let child = null;
    let timer = null;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    try {
      child = proc.guardStreams(spawnFn(spawnExe, finalArgs, { cwd: o.cwd, env, group: true }));
    } catch (e) {
      return finish({ code: -1, spawnError: String(e && e.message ? e.message : e) });
    }
    timer = setTimeout(() => {
      killFn(child);
      finish({ code: -1, timedOut: true });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => outBuf.push(d));
    child.stderr.on('data', (d) => errBuf.push(d));
    child.on('error', (e) => finish({ code: -1, spawnError: String(e && e.message ? e.message : e) }));
    child.on('close', (code, signal) => finish({ code, signal: signal || null }));
    if (input != null) child.stdin.end(input);
    else child.stdin.end();
  });

  const tailSafe = maxVariantLength(rules);
  const prepare = (buf) => {
    let text = buf.value();
    if (buf.capped() && tailSafe > 0) text = text.slice(0, Math.max(0, text.length - tailSafe));
    return clean(text);
  };
  const out = prepare(outBuf);
  const err = prepare(errBuf);
  const spawnError = result.spawnError ? clean(result.spawnError) : null;
  const so = truncateMiddle(out.text, maxChars);
  const se = truncateMiddle(err.text, maxChars);
  const redactedNames = [...new Set([...out.names, ...err.names, ...(spawnError ? spawnError.names : [])])].sort();

  return {
    exitCode: result.code === undefined ? null : result.code,
    signal: result.signal || null,
    timedOut: !!result.timedOut,
    stdout: so.text,
    stderr: se.text,
    truncated: so.truncated || se.truncated || outBuf.capped() || errBuf.capped(),
    spawnError: spawnError ? spawnError.text : null,
    redactedNames,
  };
}

module.exports = { runSecure, pickShell, refNames, REF_RE, truncateMiddle };
