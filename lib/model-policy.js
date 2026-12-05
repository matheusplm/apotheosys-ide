'use strict';

const PROVIDERS = ['claude', 'gpt', 'gemini'];
const LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const providerOf = id => ({ codex: 'gpt', agy: 'gemini', agyc: 'gemini' }[id] || id);
const restricted = (policy, id) => !!(policy && policy[providerOf(id)] && policy[providerOf(id)].enabled === true);

function filterChoices(list, policy, id) {
  const provider = providerOf(id);
  if (!restricted(policy, provider)) return (list || []).slice();
  const rules = policy[provider].models || {};
  return (list || []).flatMap(choice => {
    const rule = Object.prototype.hasOwnProperty.call(rules, choice.value) && rules[choice.value];
    if (!rule || rule.enabled !== true || choice.value.endsWith(':default')) return [];
    const levels = choice.efforts || [];
    const efforts = levels.filter(e => Array.isArray(rule.efforts) && rule.efforts.includes(e));
    if (levels.length && !efforts.length) return [];
    return [{ ...choice, efforts, defaultEffort: efforts.includes(choice.defaultEffort) ? choice.defaultEffort : efforts[0] || null }];
  });
}

function effortFor(choice, wanted) {
  const levels = (choice && choice.efforts) || [];
  if (!levels.length) return null;
  if (levels.includes(wanted)) return wanted;
  const below = levels.filter(e => LEVELS.indexOf(e) <= LEVELS.indexOf(wanted));
  return below[below.length - 1] || choice.defaultEffort || levels[0];
}

function resolve(id, model, effort, catalog, policy, { explicitModel = false, explicitEffort = false, family = null } = {}) {
  const provider = providerOf(id);
  if (!restricted(policy, provider)) return { model: model || null, effort: effort || null };
  const raw = (catalog || []).filter(c => c.value.startsWith(provider + ':') && (!family || family.test(c.value)));
  const allowed = filterChoices(raw, policy, provider);
  if (!allowed.length) throw new Error(`Nenhum modelo/esforço permitido para ${id}. Confira Configurações → Modelos.`);
  const suffix = /[-/](minimal|low|medium|high|xhigh|max|ultra)$/;
  let requestedEffort = effort;
  const matches = c => {
    const base = c.value.slice(provider.length + 1);
    if (model === c.value || model === base) return true;
    if (c.ids && Object.values(c.ids).includes(model)) return true;
    return provider === 'gemini' && String(model || '').replace(suffix, '') === base;
  };
  const original = raw.find(matches);
  let choice = allowed.find(matches);
  if (explicitModel && !choice) throw new Error(`Modelo bloqueado ou fora do catálogo: ${model}. Confira Configurações → Modelos.`);
  choice = choice || allowed[0];
  if (original && original.ids) {
    const pair = Object.entries(original.ids).find(([e, value]) => value === model && e !== 'default');
    if (pair) {
      if (effort && effort !== pair[0]) throw new Error('Modelo com esforço embutido não corresponde ao esforço solicitado.');
      requestedEffort = pair[0]; explicitEffort = explicitModel || explicitEffort;
    }
  }
  if (provider === 'gemini' && original && suffix.test(model || '')) {
    const embedded = model.match(suffix)[1];
    if (effort && effort !== embedded) throw new Error('Modelo com esforço embutido não corresponde ao esforço solicitado.');
    requestedEffort = embedded; explicitEffort = explicitModel || explicitEffort;
  }
  if (explicitEffort && requestedEffort && !(choice.efforts || []).includes(requestedEffort)) throw new Error(`Esforço bloqueado ou indisponível para ${choice.name}: ${requestedEffort}.`);
  const chosenEffort = effortFor(choice, requestedEffort);
  const base = choice.value.slice(provider.length + 1);
  const actual = provider === 'gpt' ? (choice.ids && (choice.ids[chosenEffort] || choice.ids.default)) || base : base;
  return { model: actual, effort: chosenEffort };
}

function patch(current, catalog, action) {
  const policy = JSON.parse(JSON.stringify(current || {}));
  const { provider, model, effort } = action || {};
  if (!PROVIDERS.includes(provider)) throw new Error('Provedor inválido.');
  if (typeof action.enabled === 'boolean' && !model) {
    const saved = policy[provider];
    policy[provider] = { enabled: action.enabled, models: saved && saved.models || Object.fromEntries((catalog || []).filter(c => c.value.startsWith(provider + ':') && !c.value.endsWith(':default')).map(c => [c.value, { enabled: true, efforts: c.efforts || [] }])) };
    return policy;
  }
  const choice = (catalog || []).find(c => c.value === model && c.value.startsWith(provider + ':') && !c.value.endsWith(':default'));
  if (!choice || !restricted(policy, provider)) throw new Error('Habilite os limites e escolha um modelo do catálogo atual.');
  const rules = policy[provider].models;
  const rule = rules[model] || { enabled: false, efforts: choice.efforts || [] };
  if (effort) {
    if (!(choice.efforts || []).includes(effort)) throw new Error('Esforço fora do catálogo atual.');
    const selected = new Set(rule.efforts || []);
    if (action.allowed === true) selected.add(effort); else selected.delete(effort);
    rule.efforts = (choice.efforts || []).filter(e => selected.has(e));
  } else if (typeof action.allowed === 'boolean') rule.enabled = action.allowed;
  else throw new Error('Alteração inválida.');
  rules[model] = rule;
  return policy;
}

function fromEnv(env = process.env) {
  let policy = {}, catalog = [];
  try { policy = JSON.parse(env.APO_MODEL_POLICY || '{}'); } catch { throw new Error('Política de modelos inválida.'); }
  try { catalog = JSON.parse(env.APO_MODEL_CATALOG || '[]'); } catch { throw new Error('Catálogo de modelos inválido.'); }
  return { policy, catalog };
}

function guidance(policy, catalog) {
  const groups = PROVIDERS.filter(id => restricted(policy, id));
  if (!groups.length) return '';
  return '\n[Limites de modelos definidos pelo usuário]\n' + groups.map(id => `${id}: ${filterChoices((catalog || []).filter(c => c.value.startsWith(id + ':')), policy, id).map(c => c.value + ((c.efforts || []).length ? ' (' + c.efforts.join(', ') + ')' : '')).join('; ') || 'nenhum permitido'}`).join('\n') +
    '\nUse apenas essas combinações, inclusive para agentes, fallback e escalonamento. Para delegar ao provedor com limites, use ask_gpt/ask_claude/ask_gemini do Apotheosys: as pontes validam o modelo e o esforço antes de iniciar. Não use subagentes nativos, comandos CLI ou ferramentas externas para contornar os limites.\n';
}

function geminiSettings(policy, source) {
  if (!restricted(policy, 'gemini')) return null;
  const fs = require('fs'), os = require('os'), path = require('path');
  let base = {};
  try { base = JSON.parse(fs.readFileSync(source || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json'), 'utf8')); } catch {}
  const permissions = base.permissions || {};
  const deny = [...new Set([...(permissions.deny || []), 'invoke_subagent(*)'])];
  const file = path.join(os.tmpdir(), 'apotheosys-models-' + require('crypto').randomUUID() + '.json');
  fs.writeFileSync(file, JSON.stringify({ ...base, permissions: { ...permissions, deny } }), { mode: 0o600 });
  return file;
}

module.exports = { PROVIDERS, LEVELS, providerOf, restricted, filterChoices, effortFor, resolve, patch, fromEnv, guidance, geminiSettings };
