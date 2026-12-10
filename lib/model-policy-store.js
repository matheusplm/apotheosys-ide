'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { PROVIDERS } = require('./model-policy');
const { isPidAlive } = require('../project-orchestrator');

const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);

function validRules(ruleSet) {
  if (!isRecord(ruleSet) || typeof ruleSet.enabled !== 'boolean') return false;
  return ruleSet.models === undefined || (isRecord(ruleSet.models) && Object.values(ruleSet.models).every(rule =>
    isRecord(rule) && typeof rule.enabled === 'boolean' && (rule.efforts === undefined || Array.isArray(rule.efforts))));
}

function legacyRules(ruleSet) {
  const models = isRecord(ruleSet.models) ? ruleSet.models : {};
  return {
    enabled: ruleSet.enabled === true,
    models: Object.fromEntries(Object.entries(models).map(([model, rule]) => [model, {
      enabled: rule?.enabled === true,
      efforts: Array.isArray(rule?.efforts) ? rule.efforts : [],
    }])),
  };
}

function importPolicy(shared, legacy) {
  const policy = { ...shared };
  for (const id of PROVIDERS) {
    if (!isRecord(legacy[id])) continue;
    const previous = legacyRules(legacy[id]);
    const current = shared[id];
    if (!current || (!current.enabled && previous.enabled)) {
      policy[id] = previous;
      continue;
    }
    if (!current.enabled || !previous.enabled) continue;
    const rules = previous.models;
    policy[id] = {
      enabled: true,
      models: Object.fromEntries(Object.entries(current.models || {}).map(([model, rule]) => [model, {
        enabled: rule.enabled === true && rules[model]?.enabled === true,
        efforts: (rule.efforts || []).filter(effort => (rules[model]?.efforts || []).includes(effort)),
      }])),
    };
  }
  return policy;
}

function recoverLock(lock) {
  const stamp = fs.readFileSync(lock, 'utf8');
  const match = /^(\d+)-([a-f0-9-]+)$/.exec(stamp);
  if (!match || isPidAlive(Number(match[1]))) return;
  const recovery = `${lock}.${match[2]}`;
  try { fs.mkdirSync(recovery); }
  catch (error) { if (error.code === 'EEXIST') return; throw error; }
  try {
    if (fs.readFileSync(lock, 'utf8') === stamp) fs.unlinkSync(lock);
  } finally {
    fs.rmdirSync(recovery);
  }
}

class ModelPolicyStore {
  constructor(home) {
    this.file = path.join(home, 'model-policy.json');
    this.lastRead = { policy: {}, imports: {} };
  }

  read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!isRecord(data?.policy) || !isRecord(data.imports) || !Object.values(data.policy).every(validRules)) {
        throw new Error('Formato inválido.');
      }
      this.lastRead = data;
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`Não consegui ler a trava de modelos em ${this.file}: ${error.message}`);
    }
    return this.lastRead;
  }

  policy(source, legacy) {
    const state = this.read();
    return state.imports[source] ? state.policy : importPolicy(state.policy, legacy);
  }

  async update(source, legacy, updatePolicy = policy => policy) {
    // Arquivo de posse completo antes do link exclusivo, para recuperar o lock se a IDE fechar no meio.
    const stamp = `${process.pid}-${randomUUID()}`;
    const owner = `${this.file}.${stamp}.tmp`;
    const lock = `${this.file}.lock`;
    const replacement = `${owner}.json`;
    let locked = false;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    try {
      fs.writeFileSync(owner, stamp, { mode: 0o600, flag: 'wx' });
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          fs.linkSync(owner, lock);
          locked = true;
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          try { recoverLock(lock); } catch (readError) {
            if (readError.code !== 'ENOENT') throw readError;
          }
          await delay(50);
        }
      }
      if (!locked) throw new Error('Outra janela está salvando os modelos. Tente salvar novamente.');
      const state = this.read();
      const imported = state.imports[source] === true;
      const policy = updatePolicy(imported ? state.policy : importPolicy(state.policy, legacy));
      if (!Object.values(policy).every(validRules)) throw new Error('A trava de modelos tem regras inválidas. Confira Configurações → Modelos.');
      if (!imported || JSON.stringify(policy) !== JSON.stringify(state.policy)) {
        const next = { policy, imports: { ...state.imports, [source]: true } };
        fs.writeFileSync(replacement, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' });
        fs.renameSync(replacement, this.file);
        this.lastRead = next;
      }
      return policy;
    } finally {
      if (locked) fs.rmSync(lock, { force: true });
      fs.rmSync(owner, { force: true });
      fs.rmSync(replacement, { force: true });
    }
  }
}

module.exports = { ModelPolicyStore, legacyRules };
