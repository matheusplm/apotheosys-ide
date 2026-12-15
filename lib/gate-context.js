'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const HISTORY_WINDOW = 32;
const INITIAL_MESSAGES = 4;
const EXTRA_MESSAGES = 3;
const SNIPPET_LENGTH = 620;
const STOP = new Set(['que', 'com', 'para', 'mais', 'onde', 'como', 'esse', 'esta', 'isso', 'foi', 'uma', 'pelo', 'pela', 'usuario', 'projeto', 'pedido', 'procure', 'pesquise']);

const normalize = text => String(text || '').toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
const terms = text => [...new Set((normalize(text).match(/[a-z0-9]{3,}/g) || []).filter(word => !STOP.has(word)))].slice(0, 12);

function initialHistory(recent, count = INITIAL_MESSAGES) {
  const records = (recent || []).slice(-HISTORY_WINDOW).filter(m =>
    (m?.role === 'assistant' || m?.role === 'user') && typeof m.text === 'string' && m.text.trim());
  const last = records.at(-1);
  const useful = records.filter(message => !message.gateClarification || message === last);
  return { records: useful, selected: (count > 0 ? useful.slice(-count) : []).map(message => ({ message, query: [] })) };
}

function expandHistory(history, query) {
  const words = terms(query);
  const seen = new Set(history.selected.map(entry => entry.message));
  const next = history.records.flatMap((message, index) => {
    if (seen.has(message)) return [];
    const text = normalize(message.text);
    const score = words.filter(word => text.includes(word)).length;
    return [{ message, index, score }];
  }).sort((a, b) => b.score - a.score || b.index - a.index).slice(0, EXTRA_MESSAGES);
  history.selected.push(...next.map(({ message }) => ({ message, query: words })));
  return next.length;
}

function historyText(history, usersOnly = false) {
  const selected = new Map(history.selected.map(entry => [entry.message, entry.query]));
  return history.records.filter(m => selected.has(m) && (!usersOnly || m.role === 'user')).map(m => {
    const source = m.text.trim();
    const normalized = normalize(source);
    const hit = selected.get(m).map(word => normalized.indexOf(word)).filter(at => at >= 0).sort((a, b) => a - b)[0];
    const start = hit > 180 && source.length > SNIPPET_LENGTH ? Math.max(0, hit - 135) : 0;
    const end = start + SNIPPET_LENGTH;
    const role = m.role === 'user' ? 'Usuário' : m.gateClarification ? 'Pergunta anterior da porta (hipótese)' : 'Resposta anterior';
    return `${role}: ${start ? '…' : ''}${source.slice(start, end)}${end < source.length ? '…' : ''}`;
  }).join('\n\n');
}

const IGNORED = /^(node_modules|dist|build|out|coverage|vendor|venv)$/i;

async function canonical(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
  try { return await fs.realpath(dir); } catch { return null; }
}

function inside(root, target) {
  const rel = path.relative(root, target);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

async function directories(root) {
  try {
    return (await fs.readdir(root, { withFileTypes: true })).filter(entry =>
      entry.isDirectory() && !entry.name.startsWith('.') && !IGNORED.test(entry.name)
    ).map(entry => entry.name);
  } catch { return []; }
}

async function matchingFolders(root, query, signal) {
  const words = terms(query);
  const emulator = /emul|simulad|preview|previa|react native/.test(normalize(query));
  if (emulator) words.push('emulat', 'simulat', 'preview');
  const top = await directories(root);
  const candidates = [...top];
  for (const dir of top.slice(0, 12)) {
    if (signal?.aborted) break;
    const names = await directories(path.join(root, dir));
    candidates.push(...names.filter(name => words.some(word => normalize(name).includes(word))).slice(0, 12)
      .map(name => path.join(dir, name)));
  }
  return candidates.map(name => {
    const label = normalize(path.basename(name));
    const score = words.filter(word => label.includes(word)).length + (emulator && /emulat|simulat|preview/.test(label) ? 4 : 0);
    return { name, score };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score)
    .slice(0, 4).map(item => path.join(root, item.name));
}

async function projectContext(query, { workspace, projects = [], directories: allowed = [], fullAccess = false, signal } = {}) {
  const wanted = normalize(query);
  if (!terms(wanted).length) return [];
  const roots = (await Promise.all([workspace, ...allowed].map(canonical))).filter(Boolean);
  const named = [...new Set(projects)].filter(dir => {
    const name = typeof dir === 'string' ? normalize(path.basename(dir)).replace(/[-_]+/g, ' ') : '';
    return name.length >= 4 && wanted.replace(/[-_]+/g, ' ').includes(name);
  }).slice(0, 4);
  const hints = [];
  const visited = new Set();
  for (const candidate of named.length ? named : [workspace]) {
    if (signal?.aborted || hints.length >= 2) break;
    const root = await canonical(candidate);
    if (!root || visited.has(root) || (!fullAccess && !roots.some(allowedRoot => inside(allowedRoot, root)))) continue;
    visited.add(root);
    const folders = await matchingFolders(root, query, signal);
    if (named.length || folders.length) hints.push([`Projeto localizado no histórico: ${root}`,
      folders.length ? `Pastas encontradas para conferir: ${folders.join(', ')}` : ''].filter(Boolean).join('. '));
  }
  return hints;
}

module.exports = { initialHistory, expandHistory, historyText, projectContext };
