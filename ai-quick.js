'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { run } = require('./providers');
const { resolveCommand } = require('./lib/proc');
const modelPolicy = require('./lib/model-policy');
const { agyModel } = require('./engines/index');
const { agyArgs } = require('./lib/agy-args');

function parseCandidate(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function balancedObjects(s) {
  const out = [];
  for (let i = s.indexOf('{'); i >= 0; i = s.indexOf('{', i + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < s.length; j++) {
      const ch = s[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        out.push(s.slice(i, j + 1));
        break;
      }
    }
    if (out.length >= 200) break;
  }
  return out;
}

function extractFromBlock(s) {
  const whole = parseCandidate(s.trim());
  if (whole && typeof whole === 'object') return whole;
  const objs = balancedObjects(s).sort((x, y) => y.length - x.length);
  for (const o of objs) {
    const j = parseCandidate(o);
    if (j && typeof j === 'object') return j;
  }
  return null;
}

function extractJson(text) {
  const s = String(text || '');
  const fences = [...s.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  for (const f of fences) {
    const j = extractFromBlock(f);
    if (j) return j;
  }
  return extractFromBlock(s);
}

async function askClaude(exe, prompt, selected = {}, options) {
  const r = await run(exe, ['-p', '--model', selected.model || 'haiku', ...(selected.effort ? ['--effort', selected.effort] : []), '--output-format', 'json', '--strict-mcp-config', '--disable-slash-commands', '--tools', '', '--no-session-persistence'], 120000, prompt, selected.restricted ? { CLAUDE_CODE_EFFORT_LEVEL: selected.effort || '' } : undefined, options);
  const outer = extractJson(r.out);
  if (!outer) throw new Error((r.err || r.out || 'sem resposta').trim().slice(-300));
  if (outer.is_error) throw new Error(String(outer.result || 'erro do Claude').slice(0, 300));
  return extractJson(outer.result);
}

// Tarefas rápidas (compactar, validar regra, etiquetar memória) vão para o flash mais barato da
// conta, descoberto por "agy models" uma vez (os nomes mudam com o tempo, não dá para fixar).
function pickFastModel(listing) {
  const ids = String(listing || '')
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/)[0])
    .filter((id) => /^[\w.-]+$/.test(id || ''));
  const flash = ids.filter((id) => /flash|lite/i.test(id));
  return flash.find((id) => /-low$/.test(id)) || flash.find((id) => /-medium$/.test(id)) || flash[0] || null;
}

const fastModels = new Map();
function geminiFastModel(exe) {
  if (!fastModels.has(exe)) {
    fastModels.set(
      exe,
      run(exe, ['models'], 30000)
        .then((r) => pickFastModel(r.out))
        .catch(() => null)
    );
  }
  return fastModels.get(exe);
}

// O --mode plan do agy não impede escrita (testado no 1.5.18): nega escrita e terminal pelas
// regras de permissão, mantendo o resto da configuração do usuário.
function readOnlySettingsFile(restrictedModels) {
  let base = {};
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) base = raw;
  } catch {}
  const perms = base.permissions && typeof base.permissions === 'object' ? { ...base.permissions } : {};
  const deny = Array.isArray(perms.deny) ? perms.deny.slice() : [];
  ['write_file(*)', 'command(*)'].forEach((r) => !deny.includes(r) && deny.push(r));
  if (restrictedModels && !deny.includes('invoke_subagent(*)')) deny.push('invoke_subagent(*)');
  const file = path.join(os.tmpdir(), `apotheosys-quick-settings-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify({ permissions: { ...perms, deny } }), { mode: 0o600 });
  return file;
}

async function askGemini(exe, prompt, model, effort, restrictedModels, options) {
  const chosen = model || process.env.APO_GEMINI_QUICK_MODEL || (await geminiFastModel(exe)) || '';
  const modelId = chosen && !String(chosen).startsWith('-') && !/[\r\n\0]/.test(String(chosen)) ? agyModel(chosen, effort) : null;
  // via cmd.exe (shim .cmd) quebra de linha corta o argumento: manda o pedido num arquivo
  let spill = null;
  let body = prompt;
  if (resolveCommand(exe).viaCmd && /[\r\n]/.test(body)) {
    spill = path.join(os.tmpdir(), `apotheosys-quick-${crypto.randomUUID()}.md`);
    fs.writeFileSync(spill, body, { mode: 0o600 });
    body = `O pedido completo esta no arquivo ${spill}. Leia o arquivo inteiro e responda o que ele pede.`;
  }
  let settings = null;
  try {
    settings = readOnlySettingsFile(restrictedModels);
    const args = agyArgs({ mode: 'plan', body, settingsFile: settings, timeout: 100, model: modelId, effort: modelId ? null : effort, sandboxCommands: false });
    const r = await run(exe, args, 130000, undefined, undefined, options);
    const envelope = extractJson(r.out);
    const framed = envelope && ('conversation_id' in envelope || ('status' in envelope && ('response' in envelope || 'error' in envelope)));
    const failed = framed && envelope.status && String(envelope.status).toUpperCase() !== 'SUCCESS';
    if (r.code !== 0 || failed) {
      const message = framed && typeof envelope.error === 'string' && envelope.error.trim() ? envelope.error : r.err || r.out || 'sem resposta';
      throw new Error(message.trim().split(/\r?\n/).slice(0, 4).join('\n').slice(0, 500));
    }
    return framed ? extractJson(envelope.response) : envelope;
  } finally {
    [spill, settings].forEach((f) => {
      if (!f) return;
      try {
        fs.unlinkSync(f);
      } catch {}
    });
  }
}

async function askGpt(exe, prompt, selected = {}, options) {
  const file = path.join(os.tmpdir(), `apotheosys-quick-${crypto.randomUUID()}.txt`);
  try {
      const r = await run(exe, ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-c', 'approval_policy="never"', '-c', `model_reasoning_effort="${selected.effort || 'low'}"`, ...(selected.model ? ['-m', selected.model] : []), ...(selected.restricted ? ['-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false'] : []), '-o', file, '-'], 150000, prompt, undefined, options);
    let last = '';
    try {
      last = fs.readFileSync(file, 'utf8');
    } catch {}
    const j = extractJson(last || r.out);
    if (!j && r.code !== 0) throw new Error((r.err || 'sem resposta').trim().slice(-300));
    return j;
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {}
  }
}

const ASKERS = {
  claude: (x, p) => askClaude(x.claudeExe, p, quickSelection(x, 'claude', (x.preferred && x.preferred.claude) || 'haiku'), { signal: x.signal, cwd: x.cwd }),
  gemini: (x, p) => { const selected = quickSelection(x, 'gemini', x.geminiModel); return askGemini(x.agyExe, p, selected.model, selected.effort, selected.restricted, { signal: x.signal, cwd: x.cwd }); },
  gpt: (x, p) => askGpt(x.gptExe, p, quickSelection(x, 'gpt', x.gptModel), { signal: x.signal, cwd: x.cwd }),
};

function quickSelection(x, id, preferred) {
  const restricted = modelPolicy.restricted(x.modelPolicy, id);
  // x.effort: quem chama escolheu modelo e esforço (porta de entrada); respeita os dois
  if (!restricted) return { model: preferred || null, ...(x.effort ? { effort: x.effort } : {}) };
  if (id === 'gemini' && x.geminiModel) {
    return { ...modelPolicy.resolve(id, preferred, x.effort, x.modelCatalog, x.modelPolicy, { explicitModel: true, explicitEffort: !!x.effort }), restricted };
  }
  if (x.effort) return { ...modelPolicy.resolve(id, preferred, x.effort, x.modelCatalog, x.modelPolicy), restricted };
  const choices = modelPolicy.filterChoices((x.modelCatalog || []).filter(c => c.value.startsWith(id + ':')), x.modelPolicy, id);
  const light = choices.find(c => /luna|mini|nano|haiku|flash|lite/i.test(c.value)) || choices[0];
  return { ...modelPolicy.resolve(id, light && light.value, 'low', x.modelCatalog, x.modelPolicy), restricted };
}
const EXE_KEY = { claude: 'claudeExe', gemini: 'agyExe', gpt: 'gptExe' };

function quotaFor(id, x) {
  return typeof x.quotaStatus === 'function' ? x.quotaStatus(id) : x.quotaStatus?.[id];
}

function isAvailable(id, x) {
  if (!x[EXE_KEY[id]]) return false;
  if (modelPolicy.restricted(x.modelPolicy, id) && !modelPolicy.filterChoices((x.modelCatalog || []).filter(c => c.value.startsWith(id + ':')), x.modelPolicy, id).length) return false;
  if (x.available !== undefined && x.available !== null) {
    if (typeof x.available === 'function' && !x.available(id)) return false;
    if (Array.isArray(x.available) && !x.available.includes(id)) return false;
    if (x.available instanceof Set && !x.available.has(id)) return false;
    if (typeof x.available === 'object' && !Array.isArray(x.available) && !(x.available instanceof Set) && !x.available[id]) return false;
  }
  return !quotaFor(id, x)?.exhausted;
}

async function quickAI(prompt, exes) {
  const x = exes || {};
  const requested = x.order?.length ? x.order : ['claude', 'gemini', 'gpt'];
  const order = requested.filter(id => ASKERS[id] && isAvailable(id, x));
  if (!order.length && requested.length === 1 && x[EXE_KEY[requested[0]]] && quotaFor(requested[0], x)?.exhausted) {
    const error = new Error('O provedor selecionado está no limite de cota.');
    error.code = 'QUICK_AI_QUOTA';
    throw error;
  }
  const errors = [];
  for (const id of order) {
    if (x.signal?.aborted) throw new Error('consulta cancelada');
    try {
      const j = await ASKERS[id](x, prompt);
      if (j) return j;
      errors.push(`${id}: resposta sem JSON`);
    } catch (e) {
      errors.push(`${id}: ${e.message}`);
    }
  }
  throw new Error(errors.join(' | ') || 'nenhuma IA disponível para validar');
}

function validateRulePrompt(text, existing) {
  const list = existing.length ? existing.map((r, i) => `${i + 1}. ${r.text}`).join('\n') : '(nenhuma)';
  return `Você valida regras que um usuário quer impor aos agentes de IA de programação que trabalham para ele.

Regra proposta: """${text}"""

Regras já ativas:
${list}

Uma regra é VÁLIDA quando é uma instrução clara, aplicável e verificável sobre como os agentes devem trabalhar, escrever, responder ou se comportar.
É INVÁLIDA quando é vaga a ponto de não dar para aplicar, é uma pergunta ou pedido de tarefa (e não uma regra), pede algo perigoso ou ilegal, ou contradiz diretamente uma regra já ativa.
Se for válida, reescreva de forma curta e clara, no imperativo, em português do Brasil, mantendo exatamente a intenção do usuário.

Escolha também a categoria que melhor descreve a regra, entre: ${RULE_CATEGORIES.join(', ')}.

Responda SOMENTE com JSON, sem texto fora dele:
{"valida": true|false, "motivo": "uma frase curta", "regra": "texto reescrito (vazio se inválida)", "categoria": "uma das categorias", "conflita_com": [números das regras em conflito]}`;
}

const RULE_CATEGORIES = ['Escrita', 'Código', 'Git', 'Testes', 'Segurança', 'Design', 'Comunicação', 'Fluxo de trabalho', 'Outros'];

function rulesReviewPrompt(rules) {
  return `Você revisa o conjunto de regras que um usuário impõe aos agentes de IA de programação que trabalham para ele.

Regras ativas (numeradas; "projeto" vale só no projeto atual e tem prioridade sobre "global"):
${rules.map((r, i) => `${i + 1}. [${r.scope === 'project' ? 'projeto' : 'global'}] ${r.text}`).join('\n')}

Aponte só problemas reais:
- "conflito": duas regras que mandam fazer coisas incompatíveis ou opostas. Aponte mesmo quando a prioridade (projeto acima de global) já decidiria quem vence: o usuário quer saber
  que elas brigam, para decidir se mantém as duas
- "redundante": regras que dizem a mesma coisa (dá para juntar)
- "vaga": regra que um agente não consegue aplicar ou verificar
Para cada problema, sugira uma correção concreta em português do Brasil, sem travessão. Se estiver tudo bem, devolva a lista vazia.

Responda SOMENTE com JSON:
{"problemas": [{"tipo": "conflito|redundante|vaga", "regras": [números], "explicacao": "frase curta", "sugestao": "texto da regra corrigida ou o que fazer"}]}`;
}

function tagMemoryPrompt(text, topics) {
  return `Você organiza a memória de longo prazo de um assistente de programação.

Memória a guardar: """${text}"""

Etiquetas que já existem (reaproveite quando fizer sentido): ${topics.slice(0, 60).join(', ') || '(nenhuma)'}

Gere de 2 a 6 etiquetas curtas (minúsculas, sem acento, palavras ligadas por hífen) que ajudem a achar essa memória depois,
e uma frase curta dizendo em que situação ela é útil.

Responda SOMENTE com JSON:
{"etiquetas": ["..."], "contexto": "..."}`;
}

function draftSkillPrompt(text) {
  return `Você escreve "skills" para agentes de IA de programação: instruções reutilizáveis que o agente carrega quando a tarefa pede.

O usuário descreveu a skill assim: """${text}"""

Escreva:
- nome: curto, minúsculo, com hífens (ex.: revisar-acessibilidade)
- descricao: uma frase dizendo O QUE a skill faz e QUANDO usar (é o que o orquestrador lê para decidir)
- instrucoes: o passo a passo em Markdown, direto, em português do Brasil, sem travessão

Responda SOMENTE com JSON:
{"nome": "...", "descricao": "...", "instrucoes": "..."}`;
}

module.exports = { quickAI, validateRulePrompt, tagMemoryPrompt, draftSkillPrompt, extractJson, rulesReviewPrompt, RULE_CATEGORIES, pickFastModel };
