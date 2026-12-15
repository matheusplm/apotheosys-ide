'use strict';
const fs = require('fs');
const path = require('path');
const proc = require('./lib/proc');
const { findClaude, findAgy, findOnPath, onPath } = require('./engines/locate');
const { readJson, writeJson } = require('./knowledge');

const SECRET_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SETTING_KEYS = ['baseUrl', 'model', 'models', 'notes', 'enabled'];

const CATALOG = [
  {
    id: 'claude',
    name: 'Claude',
    auth: 'cli',
    summary: 'Claude Code com a conta Claude (assinatura) ou API da Anthropic.',
    install: ['Instale o Claude Code: https://claude.com/claude-code', 'Abra um terminal e rode: claude auth login', 'Conclua o login no navegador.'],
    verify: { exe: 'claude', args: ['auth', 'status'], okPattern: '"loggedIn"\\s*:\\s*true' },
    secretName: null,
    engine: 'O engine Claude usa o login do Claude Code; nenhuma chave é guardada pelo Apotheosys.',
    settings: { claudePath: 'caminho do executável, só se não estiver no PATH' },
  },
  {
    id: 'gemini',
    name: 'Gemini',
    auth: 'cli',
    summary: 'Gemini pelo Antigravity CLI (agy) com a conta Google.',
    install: ['Instale o Antigravity: https://antigravity.google', 'Abra o agy uma vez e entre com a conta Google.', 'Confira com: agy models'],
    verify: { exe: 'agy', args: ['models'], okPattern: '\\S+\\t.+' },
    secretName: null,
    engine: 'O engine Gemini chama o agy com a sessão da conta Google; sem chave guardada.',
    settings: { path: 'caminho do agy, só se não estiver no PATH' },
  },
  {
    id: 'gpt',
    name: 'Codex / OpenAI (conta ChatGPT)',
    auth: 'cli',
    summary: 'GPT pelo Codex CLI com a conta do ChatGPT.',
    install: [process.platform === 'win32' ? 'Instale: npm install -g @openai/codex' : 'Instale: curl -fsSL https://chatgpt.com/codex/install.sh | sh', 'Entre com: codex login', 'Confira com: codex login status'],
    verify: { exe: 'codex', args: ['login', 'status'], okPattern: 'logged in', badPattern: 'not logged in' },
    secretName: null,
    engine: 'O engine GPT usa o Codex CLI nativo com a conta do ChatGPT.',
    settings: { codexPath: 'caminho do codex', codexAcpPath: 'caminho do codex-acp' },
  },
  {
    id: 'openai',
    name: 'OpenAI (API key)',
    auth: 'api-key',
    summary: 'API da OpenAI com chave própria, cobrança por uso.',
    install: ['Crie uma chave em https://platform.openai.com/api-keys', 'Guarde no cofre com vault_request usando o nome OPENAI_API_KEY.'],
    secretName: 'OPENAI_API_KEY',
    defaults: { baseUrl: 'https://api.openai.com/v1' },
    engine: 'Endpoint compatível com OpenAI. A chave é injetada por nome (secure_exec com env {OPENAI_API_KEY:"secret:OPENAI_API_KEY"}), nunca no texto.',
    settings: { baseUrl: 'URL base da API', model: 'modelo padrão' },
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    auth: 'api-key',
    summary: 'Um só acesso a centenas de modelos de vários fornecedores.',
    install: ['Crie uma chave em https://openrouter.ai/keys', 'Guarde no cofre com vault_request usando o nome OPENROUTER_API_KEY.'],
    secretName: 'OPENROUTER_API_KEY',
    defaults: { baseUrl: 'https://openrouter.ai/api/v1' },
    engine: 'Endpoint compatível com OpenAI em openrouter.ai. A chave é injetada por nome pelo cofre.',
    settings: { baseUrl: 'URL base da API', model: 'id do modelo, ex.: provedor/modelo' },
  },
  {
    id: 'openai-compatible',
    name: 'Compatível com OpenAI (genérico)',
    auth: 'api-key',
    summary: 'Qualquer serviço com API no formato OpenAI (Groq, Together, DeepSeek, vLLM, LM Studio e outros).',
    install: ['Descubra a URL base da API e o nome do modelo na documentação do serviço.', 'Guarde a chave no cofre com vault_request usando um nome como MEU_SERVICO_API_KEY.'],
    secretName: 'CUSTOM_API_KEY',
    requiresBaseUrl: true,
    engine: 'Usa a URL base e o modelo informados; a chave é injetada por nome pelo cofre.',
    settings: { baseUrl: 'URL base obrigatória', model: 'modelo padrão' },
  },
  {
    id: 'ollama',
    name: 'Ollama (local)',
    auth: 'local',
    summary: 'Modelos rodando na sua máquina, sem chave e sem custo por uso.',
    install: ['Instale o Ollama: https://ollama.com/download', 'Baixe um modelo, ex.: ollama pull llama3.2', 'O serviço responde em http://localhost:11434.'],
    verify: { exe: 'ollama', args: ['--version'], okPattern: 'ollama' },
    secretName: null,
    defaults: { baseUrl: 'http://localhost:11434' },
    engine: 'Fala com o endpoint local do Ollama; não usa chave.',
    settings: { baseUrl: 'URL do servidor Ollama', model: 'modelo baixado, ex.: llama3.2' },
  },
];

const AUTH_LABEL = { cli: 'login no CLI', 'api-key': 'chave de API', oauth: 'OAuth', local: 'local sem chave' };

function getProvider(id) {
  return CATALOG.find((p) => p.id === String(id || '').trim().toLowerCase()) || null;
}

function exeFor(p) {
  if (p.id === 'claude') return findClaude();
  if (p.id === 'gemini') return findAgy();
  return findOnPath(p.verify.exe);
}

function installed(p) {
  if (!p.verify) return null;
  const exe = exeFor(p);
  return path.isAbsolute(exe) ? fs.existsSync(exe) : !!onPath(exe);
}

class AiConnectStore {
  constructor(dir) {
    this.file = path.join(dir, 'ai-providers.json');
  }

  all() {
    const d = readJson(this.file, { providers: {} });
    return d && d.providers && typeof d.providers === 'object' ? d.providers : {};
  }

  get(id) {
    return this.all()[id] || null;
  }

  save(id, { secretName, settings } = {}) {
    const p = getProvider(id);
    if (!p) throw new Error(`provedor "${id}" não existe no catálogo`);
    let secret = null;
    if (p.auth === 'api-key') {
      secret = String(secretName || p.secretName || '').trim();
      if (!SECRET_RE.test(secret)) throw new Error('nome do segredo inválido: use MAIUSCULAS, números e sublinhado, ex.: OPENAI_API_KEY');
    }
    const clean = {};
    const given = settings && typeof settings === 'object' ? settings : {};
    for (const k of SETTING_KEYS) {
      if (given[k] === undefined || given[k] === null) continue;
      const v = given[k];
      clean[k] = typeof v === 'string' ? v.trim().slice(0, 300) : v;
    }
    const merged = { ...(p.defaults || {}), ...clean };
    if (p.requiresBaseUrl && !merged.baseUrl) throw new Error('este provedor precisa de settings.baseUrl');
    if (merged.baseUrl && !/^https?:\/\//i.test(merged.baseUrl)) throw new Error('baseUrl precisa começar com http:// ou https://');
    const all = this.all();
    const entry = { settings: merged, secretName: secret, updated: Date.now() };
    all[id] = entry;
    writeJson(this.file, { providers: all });
    return { id, ...entry };
  }

  remove(id) {
    const all = this.all();
    if (!all[id]) return false;
    delete all[id];
    writeJson(this.file, { providers: all });
    return true;
  }
}

function describe(p, store) {
  const cfg = store ? store.get(p.id) : null;
  const inst = installed(p);
  let status;
  if (p.auth === 'api-key') status = cfg ? 'configurado' : 'não conectado';
  else if (inst === false) status = 'não instalado';
  else status = cfg ? 'configurado' : 'instalado, login não verificado';
  return {
    id: p.id,
    name: p.name,
    auth: p.auth,
    authLabel: AUTH_LABEL[p.auth],
    status,
    connected: p.auth === 'api-key' ? !!cfg : inst === true,
    secretName: cfg ? cfg.secretName : p.secretName,
    settings: cfg ? cfg.settings : null,
  };
}

function guide(p) {
  const askUser =
    p.auth === 'api-key'
      ? [`A chave de API, pelo cofre: vault_request com o nome ${p.secretName}. Nunca peça a chave no chat.`].concat(
          p.requiresBaseUrl ? ['A URL base da API e o nome do modelo.'] : ['O modelo preferido, se quiser fixar um.']
        )
      : p.auth === 'local'
        ? ['Qual modelo baixado usar, se quiser fixar um.']
        : ['Só o login no navegador ou terminal; nenhum segredo passa pelo chat.'];
  return {
    id: p.id,
    name: p.name,
    auth: AUTH_LABEL[p.auth],
    summary: p.summary,
    steps: p.install,
    askUser,
    secretName: p.secretName,
    engine: p.engine,
    settingsAllowed: p.settings,
    next: 'Depois confira com ai_connect_check e grave com ai_connect_save.',
  };
}

async function checkProvider(p, store, opts = {}) {
  const cfg = store ? store.get(p.id) : null;
  const out = { id: p.id, name: p.name, installed: null, loggedIn: null, configured: !!cfg, ok: false, detail: '' };
  if (p.verify) {
    const exe = opts.exe || exeFor(p);
    const r = await proc.run(exe, p.verify.args, { timeoutMs: opts.timeoutMs || 45000 });
    if (r.missing) {
      out.installed = false;
      out.detail = `${p.verify.exe} não encontrado. Siga: ${p.install[0]}`;
      return out;
    }
    out.installed = true;
    const text = `${r.out}\n${r.err}`;
    const bad = p.verify.badPattern && new RegExp(p.verify.badPattern, 'i').test(text);
    const good = new RegExp(p.verify.okPattern, 'i').test(text);
    if (p.auth === 'local') {
      out.ok = good;
      out.detail = good ? 'Instalado.' : 'Não consegui confirmar a instalação.';
    } else {
      out.loggedIn = !bad && good;
      out.ok = out.loggedIn;
      out.detail = out.ok ? 'Instalado e com login ativo.' : `Instalado, mas sem login. Siga: ${p.install[1]}`;
    }
    return out;
  }
  if (!cfg) {
    out.detail = 'Ainda não configurado. Use ai_connect_guide e ai_connect_save.';
    return out;
  }
  out.ok = !!cfg.secretName;
  out.detail = `Configurado. O segredo ${cfg.secretName} precisa existir no cofre (confira com vault_list).`;
  return out;
}

module.exports = { CATALOG, AUTH_LABEL, SECRET_RE, getProvider, installed, AiConnectStore, describe, guide, checkProvider };
