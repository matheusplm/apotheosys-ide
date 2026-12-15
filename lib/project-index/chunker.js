'use strict';
// Divide um arquivo em trechos de algumas dezenas de linhas, cortando de preferência em linha vazia,
// declaração ou título. Cada trecho guarda os símbolos e rotas que define, para nomes exatos
// continuarem fáceis de achar, e tem os segredos óbvios mascarados antes de ir para o banco.
const crypto = require('node:crypto');

const MIN_LINES = 12;
const MAX_LINES = 60;
const MAX_CHARS = 2400;
const MAX_LINE = 400;

const BOUNDARY = /^(?:export\s+|public\s+|private\s+|protected\s+|internal\s+|static\s+|async\s+|pub(?:\(crate\))?\s+)*(?:function|class|interface|type|enum|struct|trait|impl|fn|func|def|module|namespace|const|let|var|describe|test|it)\b|^#{1,6}\s|^(?:module\.)?exports\b|^@\w+/;

const SYMBOL_PATTERNS = [
  /\b(?:function\*?|class|interface|enum|struct|trait|type|namespace|module)\s+([A-Za-z_$][\w$]*)/g,
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/g,
  /^\s*(?:export\s+)?(?:public\s+|private\s+|protected\s+|static\s+|async\s+|override\s+|readonly\s+)*([A-Za-z_$][\w$]*)\s*\([^)\n]*\)\s*(?::\s*[^{\n]+)?\{/gm,
  /\b(?:def|fn|func)\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)/g,
  /\bimpl(?:<[^>]*>)?\s+([A-Za-z_][\w]*)/g,
  /\b(?:exports|module\.exports)\.([A-Za-z_$][\w$]*)\s*=/g,
  /^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?(?:function\b|\([^)\n]*\)\s*=>)/gm,
  /\bcreate\s+(?:unique\s+)?(?:table|index|view|function|procedure|trigger|type)\s+(?:if\s+not\s+exists\s+)?["`[]?([\w.]+)/gi,
  /\bon\s+["`[]?([A-Za-z_][\w.]*)["`\]]?\s*\(/gi,
];
const ROUTE_PATTERNS = [
  /\.(?:get|post|put|patch|delete|all|use|route)\(\s*['"`](\/[^'"`\s]*)/gi,
  /@(?:Get|Post|Put|Patch|Delete|Request)Mapping\(\s*(?:value\s*=\s*)?["'](\/?[^"']*)/g,
  /@(?:app|router|bp|blueprint)\.(?:get|post|put|patch|delete|route)\(\s*['"](\/[^'"]*)/gi,
  /\b(?:path|re_path)\(\s*r?['"]([^'"]+)/g,
];
const HEADING = /^#{1,6}\s+(.+)$/gm;
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'do', 'try', 'with', 'new', 'typeof', 'await', 'super', 'constructor']);

// segredos que escaparam para arquivos rastreados: o índice não deve guardá-los
const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["'])([^"'\s]{8,})(["'])/gi,
];

function maskSecrets(text) {
  let out = text;
  for (const re of SECRETS) {
    out = out.replace(re, (match, prefix, _value, suffix) => {
      if (typeof suffix === 'string') return `${prefix}[segredo omitido]${suffix}`;
      // mantém as quebras de linha: os intervalos de linha do trecho continuam certos
      return match.split('\n').map(() => '[segredo omitido]').join('\n');
    });
  }
  return out;
}

function splitWords(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_$.\-/]+/g, ' ').toLowerCase().split(/\s+/).filter(w => w.length > 1);
}

function symbolsOf(text) {
  const names = new Set();
  for (const re of SYMBOL_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) if (m[1] && !KEYWORDS.has(m[1]) && m[1].length > 1) names.add(m[1]);
  }
  for (const re of ROUTE_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) if (m[1]) names.add(m[1].startsWith('/') ? m[1] : '/' + m[1]);
  }
  HEADING.lastIndex = 0;
  for (const m of text.matchAll(HEADING)) names.add(m[1].trim().slice(0, 80));
  return [...names].slice(0, 40);
}

function hashText(text) {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function chunkText(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  const chunks = [];
  let start = 0;
  let chars = 0;
  const flush = (end) => {
    if (end <= start) return;
    const body = lines.slice(start, end).map(line => (line.length > MAX_LINE ? line.slice(0, MAX_LINE) + '…' : line)).join('\n');
    if (body.trim()) {
      const clean = maskSecrets(body);
      const symbols = symbolsOf(clean);
      chunks.push({ start: start + 1, end, text: clean, symbols, hash: hashText(clean) });
    }
    start = end;
    chars = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const count = i - start;
    const next = lines[i];
    if (count >= MIN_LINES && (next.trim() === '' || BOUNDARY.test(next))) flush(i);
    else if (count >= MAX_LINES || chars + next.length > MAX_CHARS) flush(i);
    chars += Math.min(next.length, MAX_LINE) + 1;
  }
  flush(lines.length);
  return chunks;
}

module.exports = { chunkText, symbolsOf, splitWords, maskSecrets, hashText };
