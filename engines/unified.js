'use strict';
const modelPolicy = require('../lib/model-policy');
const { MEMBER_IDS, QUOTA_OF, PROVIDER_OF, ENGINE_NAME, engineIdOf, createEngine } = require('./index');

const PERMISSION_DENIAL = /Permission to use [^\r\n]+ has been denied|denied by your permission settings|(?:^|[:\n]\s*)(?:permission denied|access denied)\b|\b(?:EACCES|EPERM)\b/i;
const DOTENV_PATH = /(?:^|[\s/\\"'])\.env[.\w-]*(?=$|[\s;"'])/i;

const TIERS = ['rapido', 'construcao', 'critico'];
const TIER_NAME = { rapido: 'rápida', construcao: 'construção', critico: 'crítica' };
const PREFERENCE = {
  // Claude via Antigravity: logo depois do Claude da assinatura no que pede qualidade; por último na
  // tier rápida, que não precisa de Claude
  rapido: ['agy', 'claude', 'codex', 'agyc'],
  construcao: ['claude', 'agyc', 'codex', 'agy'],
  critico: ['claude', 'agyc', 'codex', 'agy'],
};
const DEFAULT_MODELS = {
  claude: { rapido: { model: 'haiku' }, construcao: { model: 'sonnet' }, critico: { model: 'opus', effort: 'high' } },
  codex: { rapido: { effort: 'low' }, construcao: { effort: 'medium' }, critico: { effort: 'high' } },
  agy: { rapido: {}, construcao: {}, critico: {} },
  agyc: { rapido: { model: 'claude-sonnet-5-5', effort: 'low' }, construcao: { model: 'claude-sonnet-5-5', effort: 'medium' }, critico: { model: 'claude-opus-5-5', effort: 'high' } },
};
// Intenção primeiro, palavra-chave depois: "explique a arquitetura" é leitura (não decisão crítica)
// e "o teste falhou?" é pergunta (não construção). Só verbo de ação manda para construção.
// revisar, auditar ou decidir: sempre crítica
const REVIEW =
  /(revis[aã]o final|\brevis(e|ar|ão|ao)\b|code review|\breview\b|\baudit|trade.?off|impasse|\bdecid(a|ir)\b|escolh(a|er) entre|qual (é )?(a |o )?melhor (caminho|abordagem|op[cç][aã]o|estrat[eé]gia)|n[aã]o consigo resolver|travad|ningu[eé]m (resolveu|conseguiu))/i;
// tema pesado: crítica quando é para FAZER ou decidir; quando é só para explicar, é leitura
const CRIT_TOPIC = /(arquitetur|vulnerab|seguran[cç]a|estrat[eé]gi|design de sistema|escalabilidad|concorr[eê]ncia|race condition|deadlock|vazamento de mem)/i;
// verbo de ação: o usuário quer que algo mude
const ACTION =
  /(implement|\bcri(e|ar|a)\b|adicion|corrij|corrig|consert|refator|\bmud(e|ar|a)\b|\balter(e|ar|a)\b|escrev|\bfa[zç](a|er)?\b|\bfix|migr(e|ar|a)\b|integr(e|ar|a)\b|instal|configur|remov|apag(ue|ar|a)\b|atualiz|\bsub(a|ir)\b|publi(que|car)|gere\b|gerar|\brod(e|ar|a)\b|\bexecut|deploy|automatiz|otimiz|melhor(e|ar|a)\b|redesenh|reestiliz|\bestiliz|repagin)/i;
// assunto de código sem verbo explícito ("os testes do módulo X", "bug no login")
const BUILD = /(\bbug|\bdebug|depur|\bedit|\btestes?\b|feature|\bfix)/i;
const QUESTION_START =
  /^\s*(como|o que|qual|quais|onde|por ?qu[eê]|quando|quem|quanto|ser[aá] que|existe|tem como|d[aá] (pra|para)|me (explica|explique|mostra|diz|fala|conta)|explica|explique|entend)/i;
const EXPLAIN = /(expli[cq]|entend|o que (é|e|faz|significa)|como (funciona|é|e|t[aá]|est[aá])|por ?qu[eê]|resum|\bme (mostra|diz|fala|conta)\b)/i;
const FAST = /(\bbusc|procur|\bach(e|ar)\b|\bonde\b|\blist|resum|expli[cq]|o que (é|e|faz)|\bleia\b|\bler\b|\bmape|\bmostr|\bqual\b|\bquais\b|quantos|tradu)/i;
const READ_ONLY = /\b(?:(?:s[oó]|apenas|somente)\s+leitura|(?:n[aã]o|sem)\s+(?:alter\w*|edit\w*|modific\w*|mud\w*|grav\w*|escrev\w*|execut\w*|rod\w*))/gi;
const PROJECT_LOOKUP = /\b(?:arquivo|pasta|s[ií]mbolo|constante|projeto|reposit[oó]rio|localize|encontre|leia|abra|onde\s+(?:fica|est[aá])\s+(?:a|o)\s+(?:fun[cç][aã]o|login|componente)|onde\s+\w+\s+[ée]\s+(?:usad[oa]|chamad[oa]))\b|[a-z0-9_-]\.(?:[cm]?[jt]sx?|py|rs|go|json|md)\b/i;
const FORCE = /(?:^|\s)@(claude|codex|gpt|gemini|agyc|agy|antigravity)\b/i;
const MAX_CONTEXT = 12000;
const MAX_ENTRY = 3000;
const LIMIT_COOLDOWN_MS = 30 * 60 * 1000;
const FAIL_COOLDOWN_MS = 2 * 60 * 1000;

const SHORT_FOLLOWUP = 60;
const PREF_BONUS = [0.4, 0.2, 0.05];
const STAY_BONUS = 0.3;
const UNKNOWN_HEADROOM = 0.6;

// previous: tier do turno anterior. Respostas curtas ("sim", "pode fazer", "continua")
// não carregam sinal próprio e herdam a tier, para não trocar de IA no meio do trabalho.
// "sim", "pode fazer", "continua", "faz tudo": a frase inteira é confirmação, sem pedido novo
const AFFIRM_WORDS = new Set(
  'sim s ok okay pode beleza blz bora manda ver vai continua continue segue siga isso perfeito show fechado certo faz faça faca fazer por favor pfv pf então entao ai aí agora tudo de boa pode-fazer'.split(' ')
);
function isAffirmation(t) {
  const words = t.toLowerCase().split(/[^a-zà-ú0-9-]+/i).filter(Boolean);
  return words.length > 0 && words.length <= 6 && words.every((w) => AFFIRM_WORDS.has(w));
}

function classify(text, previous) {
  const t = String(text || '');
  if (t.trim().length <= SHORT_FOLLOWUP && isAffirmation(t)) {
    return previous && previous !== 'rapido' ? { tier: previous, reason: 'continuação do pedido anterior' } : { tier: 'rapido', reason: 'conversa curta' };
  }
  // "e o CORS?" no meio de uma construção é continuação; só o "?" no fim não basta para virar leitura
  const shortFollow = !!previous && previous !== 'rapido' && t.trim().length <= SHORT_FOLLOWUP;
  const question = QUESTION_START.test(t) || (/\?\s*$/.test(t.trim()) && !shortFollow);
  const explain = EXPLAIN.test(t);
  const readIntent = t.replace(READ_ONLY, ' ');
  const action = ACTION.test(readIntent);
  if (REVIEW.test(t)) return { tier: 'critico', reason: 'revisão ou decisão difícil' };
  if (CRIT_TOPIC.test(t)) {
    if (action) return { tier: 'critico', reason: 'mudança em arquitetura ou segurança' };
    if (explain) return { tier: 'rapido', reason: 'explicação (leitura, sem mudança)' };
    if (question) return { tier: 'critico', reason: 'pergunta de arquitetura ou segurança' };
    return { tier: 'critico', reason: 'tema de arquitetura ou segurança' };
  }
  if (action) return { tier: 'construcao', reason: 'implementação ou mudança no código' };
  if (question || explain || (readIntent !== t && PROJECT_LOOKUP.test(t))) return { tier: 'rapido', reason: 'pergunta, leitura ou explicação' };
  if (BUILD.test(readIntent)) return { tier: 'construcao', reason: 'trabalho no código' };
  if (FAST.test(t)) return { tier: 'rapido', reason: 'busca, leitura ou resumo' };
  if (previous && previous !== 'rapido' && t.trim().length <= SHORT_FOLLOWUP) return { tier: previous, reason: 'continuação do pedido anterior' };
  if (t.length > 600) return { tier: 'construcao', reason: 'pedido longo' };
  return { tier: 'rapido', reason: 'conversa curta' };
}

function headroom(status) {
  const w = status && typeof status.worst === 'number' ? status.worst : 0;
  return Math.max(0, 1 - w);
}

function forcedEngine(text) {
  const m = String(text || '').match(FORCE);
  return m ? engineIdOf(m[1]) : null;
}

function pick(list, re) {
  return list.find((c) => re.test(c.value)) || null;
}

function effortFrom(choice, want) {
  return modelPolicy.effortFor(choice, want);
}

function modelsFromChoices(choices) {
  const list = choices || [];
  const out = { claude: {}, codex: {}, agy: {}, agyc: {} };
  // só os modelos Gemini do agy; os Claude de lá são do membro agyc
  const gem = list.filter((c) => /^gemini:gemini/i.test(c.value));
  const viaAgy = list.filter((c) => /^gemini:claude/i.test(c.value));
  if (viaAgy.length) {
    const sonnet = pick(viaAgy, /sonnet/i) || viaAgy[0];
    const opus = pick(viaAgy, /opus/i) || sonnet;
    out.agyc = {
      rapido: { model: sonnet.value.slice(7), effort: effortFrom(sonnet, 'low') },
      construcao: { model: sonnet.value.slice(7), effort: effortFrom(sonnet, 'medium') || 'medium' },
      critico: { model: opus.value.slice(7), effort: effortFrom(opus, 'high') },
    };
  }
  if (gem.length) {
    const fast = pick(gem, /flash|lite/i) || gem[0];
    const build = pick(gem, /pro|neon|hydrogen|orchestrator/i) || gem.find((c) => !/flash|lite/i.test(c.value)) || gem[0];
    const crit = pick(gem, /ultra|neon|hydrogen|pro|orchestrator/i) || build;
    out.agy = {
      rapido: { model: fast.value.slice(7), effort: effortFrom(fast, 'low') },
      construcao: { model: build.value.slice(7), effort: effortFrom(build) },
      critico: { model: crit.value.slice(7), effort: effortFrom(crit, 'high') },
    };
  }
  const gpt = list.filter((c) => /^gpt:/.test(c.value) && c.value !== 'gpt:default');
  if (gpt.length) {
    const fast = pick(gpt, /luna|mini|nano/i) || pick(gpt, /sol/i) || gpt[0];
    const build = pick(gpt, /sol/i) || pick(gpt, /codex/i) || gpt.find((c) => !/luna|mini|nano|astra/i.test(c.value)) || fast;
    const crit = pick(gpt, /astra/i) || gpt.find((c) => !/luna|mini|nano|codex/i.test(c.value)) || build;
    out.codex = {
      rapido: { model: fast.value.slice(4), effort: effortFrom(fast, 'low') || 'low' },
      construcao: { model: build.value.slice(4), effort: effortFrom(build, 'medium') || 'medium' },
      critico: { model: crit.value.slice(4), effort: effortFrom(crit, 'high') || 'high' },
    };
  }
  return out;
}

function routingText(blocks) {
  const texts = (blocks || []).filter((b) => b && b.type === 'text').map((b) => b.text || '');
  const own = texts.filter((t) => !/^\s*\[/.test(t));
  return (own.length ? own : texts).join('\n');
}

function encodeResume(map) {
  const clean = {};
  Object.entries(map || {}).forEach(([k, v]) => {
    if (v && MEMBER_IDS.includes(k)) clean[k] = String(v);
  });
  return Object.keys(clean).length ? `unified:${Buffer.from(JSON.stringify(clean), 'utf8').toString('base64url')}` : null;
}

function decodeResume(value) {
  const s = String(value || '');
  if (!s.startsWith('unified:')) return {};
  try {
    const obj = JSON.parse(Buffer.from(s.slice(8), 'base64url').toString('utf8'));
    const out = {};
    MEMBER_IDS.forEach((k) => {
      if (obj && typeof obj[k] === 'string' && obj[k]) out[k] = obj[k];
    });
    return out;
  } catch {
    return {};
  }
}

function clip(text, max) {
  const t = String(text || '').trim();
  return t.length > max ? t.slice(0, max) + '…' : t;
}

class UnifiedEngine {
  constructor(opts) {
    this.opts = opts || {};
    this.kind = 'unified';
    this.members = {};
    this.resumeMap = decodeResume(this.opts.resume);
    // opts.history: a conversa salva (ao reabrir). Sem ela, uma IA cuja sessão sumiu (resumeFailed)
    // recomeçaria sem nada do que foi dito. As IAs que retomam a própria sessão já conhecem esse
    // trecho, então contam como em dia; as que nunca participaram recebem tudo no primeiro turno.
    this.transcript = (Array.isArray(this.opts.history) ? this.opts.history : [])
      .filter((e) => e && typeof e.text === 'string' && e.text.trim())
      .slice(-60)
      .map((e) => ({ role: e.role === 'user' ? 'user' : 'assistant', text: e.text, engine: e.engine && MEMBER_IDS.includes(e.engine) ? e.engine : undefined }));
    this.seen = {};
    Object.keys(this.resumeMap).forEach((id) => (this.seen[id] = this.transcript.length));
    this.cooldown = {};
    this.turn = null;
    this.exited = false;
    this.pinned = engineIdOf(this.opts.model);
    this.lastEngine = null;
    this.lastPlan = null;
    this.lastTier = null;
    this.totals = null;
  }

  get configOptions() {
    return [];
  }

  get sessionId() {
    const map = { ...this.resumeMap };
    Object.entries(this.members).forEach(([id, m]) => {
      if (m && m.sessionId) map[id] = m.sessionId;
    });
    return encodeResume(map);
  }

  log(s) {
    if (this.opts.log) this.opts.log(s);
  }

  available() {
    const raw = typeof this.opts.available === 'function' ? this.opts.available() : this.opts.available || MEMBER_IDS;
    const out = [];
    (raw || []).forEach((x) => {
      const id = engineIdOf(x);
      const provider = modelPolicy.providerOf(id);
      if (modelPolicy.restricted(this.opts.modelPolicy, id)) {
        let choices = (this.opts.modelCatalog || []).filter(c => c.value.startsWith(provider + ':'));
        if (id === 'agyc') choices = choices.filter(c => /^gemini:claude/i.test(c.value));
        else if (id === 'agy') choices = choices.filter(c => /^gemini:gemini/i.test(c.value));
        if (!modelPolicy.filterChoices(choices, this.opts.modelPolicy, id).length) return;
      }
      if (id && !out.includes(id)) out.push(id);
    });
    return out;
  }

  // a leitura real de uso mostrou cota sobrando (ou o usuário renovou a cota): a pausa de limite cai
  clearCooldown(id) {
    if (this.cooldown[id]?.reason === 'limite de uso') delete this.cooldown[id];
  }

  unavailableReason(id, now = Date.now()) {
    const st = this.opts.statusOf ? this.opts.statusOf(id) : null;
    if (st?.exhausted) return 'limite de uso';
    const cooldown = this.cooldown[id];
    return cooldown?.until > now ? cooldown.reason : null;
  }

  member(id) {
    if (this.members[id]) return this.members[id];
    const o = this.opts;
    let m = o.members && o.members[id];
    if (!m && o.createMember) m = o.createMember(id, { resume: this.resumeMap[id] || null });
    if (!m) m = createEngine(id, { exe: o.exe && o.exe[id], env: o.env && o.env[id], guardSettings: id === 'claude' ? o.guardSettings : null, restrictCli: !!o.restrictCli, log: o.log, resume: this.resumeMap[id] || null, onModels: o.onModels && ((list) => o.onModels(id, list)) });
    m.onIdle = (u) => this.onIdleUpdate(id, u);
    this.members[id] = m;
    return m;
  }

  // Resposta que uma IA começa sozinha, fora de um pedido (o Claude continua o trabalho quando um
  // agente em segundo plano termina): vai para o chat e entra no histórico comum do time, para a
  // próxima IA saber o que foi feito.
  onIdleUpdate(id, u) {
    if (!u) return;
    if (!this.autoText) this.autoText = {};
    if (u.sessionUpdate === 'autonomous_turn' && u.phase === 'start') this.autoText[id] = '';
    if (u.sessionUpdate === 'agent_message_chunk' && u.content && u.content.type === 'text' && this.autoText[id] != null) this.autoText[id] += u.content.text;
    if (u.sessionUpdate === 'autonomous_turn' && u.phase === 'end') {
      const text = String(this.autoText[id] || '').trim();
      delete this.autoText[id];
      if (text) {
        this.record('[Apotheosys: os agentes em segundo plano terminaram e a IA seguiu sozinha]', id, text);
        this.lastEngine = id;
      }
      this.emitUpdate({ ...u, engine: id, idle: true });
      return;
    }
    this.emitUpdate(u.idle ? u : { ...u, idle: true });
  }

  modelFor(id, tier) {
    const fromChoices = this.opts.choices ? modelsFromChoices(typeof this.opts.choices === 'function' ? this.opts.choices() : this.opts.choices)[id] : null;
    const custom = this.opts.models && this.opts.models[id] && this.opts.models[id][tier];
    const base = (DEFAULT_MODELS[id] && DEFAULT_MODELS[id][tier]) || {};
    const chosen = { ...base, ...((fromChoices && fromChoices[tier]) || {}), ...(custom || {}) };
    const family = id === 'agyc' ? /^gemini:claude/i : id === 'agy' ? /^gemini:gemini/i : null;
    return modelPolicy.resolve(id, chosen.model, chosen.effort, this.opts.modelCatalog, this.opts.modelPolicy, { family });
  }

  plan(text, stickTo) {
    const avail = this.available();
    const now = Date.now();
    const forced = forcedEngine(text);
    const { tier, reason } = classify(text, this.lastTier);
    const order = [];
    const push = (id, why) => {
      if (!avail.includes(id) || order.some((x) => x.engine === id) || this.unavailableReason(id, now)) return;
      order.push({ engine: id, tier, why, ...this.modelFor(id, tier) });
    };
    if (forced) push(forced, 'pedido do usuário');
    if (this.pinned) push(this.pinned, 'fixado pelo usuário');
    const ranked = this.balanced(tier, avail);
    const gap = this.lastTier ? Math.abs(TIERS.indexOf(tier) - TIERS.indexOf(this.lastTier)) : 0;
    const prev = stickTo || this.lastEngine;
    const continuing = reason === 'continuação do pedido anterior';
    const sticky = prev && avail.includes(prev) && !this.unavailableReason(prev, now) && (stickTo || continuing || (gap < 2 && this.hasHeadroom(prev)));
    if (sticky && !forced && !this.pinned) push(prev, 'segue com a mesma IA da conversa');
    ranked.forEach((id) => push(id, reason));
    avail.forEach((id) => push(id, 'reserva'));
    // explica quando a IA preferida da tier ficou para trás (sem cota ou com menos folga)
    const first = order[0];
    if (first && !forced && !this.pinned) {
      const preferred = PREFERENCE[tier].find((id) => avail.includes(id));
      if (preferred && preferred !== first.engine) {
        const st = this.opts.statusOf ? this.opts.statusOf(preferred) : null;
        const pct = st && typeof st.worst === 'number' ? Math.round(st.worst * 100) : null;
        const unavailable = this.unavailableReason(preferred, now);
        const why = unavailable === 'falha' ? `${ENGINE_NAME[preferred]} indisponível após uma falha` :
          unavailable ? `${ENGINE_NAME[preferred]} sem cota` : pct != null ? `${ENGINE_NAME[preferred]} com ${pct}% da cota usada` : '';
        if (why) first.why = `${first.why}; ${why}`;
      }
    }
    const plan = { tier, reason, forced, order, available: avail };
    this.lastPlan = plan;
    return plan;
  }

  hasHeadroom(id) {
    const st = this.opts.statusOf ? this.opts.statusOf(id) : null;
    return !st || typeof st.worst !== 'number' || headroom(st) >= 0.15;
  }

  // Tiers rápida e de construção dividem o gasto entre as IAs pelo saldo de cota e pelo peso
  // configurado (opts.weights, ex.: { agy: 1.5 } para gastar mais Gemini). A crítica segue a preferência fixa.
  balanced(tier, avail) {
    const pref = PREFERENCE[tier];
    const statusOf = (id) => (this.opts.statusOf ? this.opts.statusOf(id) : null);
    if (tier === 'critico') {
      // qualidade primeiro, mas a IA quase sem cota (85%+ usada) vai para o fim: ela pararia no meio
      const low = (id) => headroom(statusOf(id)) < 0.15;
      return [...pref.filter((id) => !low(id)), ...pref.filter(low)];
    }
    if (this.opts.balance === false) return pref;
    const weights = this.opts.weights || {};
    const score = (id) => {
      const w = Number(weights[id]);
      // fator aprendido: IA que vem resolvendo esta tier sem erro nem desfazer pesa mais
      const learned = this.opts.learnedFactor ? Number(this.opts.learnedFactor(tier, id)) || 1 : 1;
      const st = statusOf(id);
      const room = st && typeof st.worst === 'number' ? headroom(st) : UNKNOWN_HEADROOM;
      const stay = id === this.lastEngine ? STAY_BONUS : 0;
      return (w > 0 ? w : 1) * learned * room + (PREF_BONUS[pref.indexOf(id)] || 0) + stay;
    };
    return pref.filter((id) => avail.includes(id)).sort((a, b) => score(b) - score(a) || pref.indexOf(a) - pref.indexOf(b));
  }

  // forceFresh: a engine perdeu a sessão (o session/load falhou e ela abriu outra), então
  // recebe a conversa inteira como se fosse a primeira vez, não só o que mudou.
  contextFor(id, partial, forceFresh) {
    const m = this.members[id];
    const fresh = !!forceFresh || !!(m && m.resumeFailed) || (!(m && m.sessionId) && !this.resumeMap[id]);
    const from = fresh ? 0 : this.seen[id] || 0;
    const entries = this.transcript.slice(from).filter((e) => fresh || e.engine !== id);
    const lines = [];
    let size = 0;
    for (let i = entries.length - 1; i >= 0 && size < MAX_CONTEXT; i--) {
      const e = entries[i];
      const who = e.role === 'user' ? 'Usuário' : ENGINE_NAME[e.engine] || 'IA';
      const files = e.files && e.files.length ? `\n(arquivos alterados: ${e.files.slice(0, 15).join(', ')}${e.files.length > 15 ? ` e mais ${e.files.length - 15}` : ''})` : '';
      const line = `${who}: ${clip(e.text, MAX_ENTRY)}${files}`;
      size += line.length;
      lines.unshift(line);
    }
    const parts = [];
    if (lines.length)
      parts.push(
        `[Apotheosys: você faz parte de um time de IAs que atende o usuário como uma só. Contexto compartilhado do que aconteceu ${fresh ? 'nesta conversa' : 'desde a sua última participação'}, sem repetir para o usuário:]\n${lines.join('\n')}`
      );
    if (partial && (partial.text || partial.files?.length || partial.commands?.length)) {
      const done = partial.files && partial.files.length ? `\nArquivos que ela já alterou: ${partial.files.join(', ')}` : '';
      const commands = partial.commands?.length ? `\nComandos com conclusão confirmada: ${partial.commands.join('; ')}` : '';
      parts.push(`[Apotheosys: ${ENGINE_NAME[partial.engine] || 'a IA anterior'} parou no meio deste pedido (${partial.reason}). Continue de onde parou sem repetir o que já foi dito. Confira o estado atual dos arquivos e evite repetir operações já concluídas:]\n${clip(partial.text, MAX_ENTRY)}${done}${commands}`);
    }
    return parts.length ? parts.join('\n\n') : null;
  }

  emitUpdate(u) {
    if (this.opts.onUpdate) this.opts.onUpdate(u);
  }

  forward(ev, req) {
    const u = ev.update;
    const error = ev.type === 'tool' && u?.status === 'failed' ? u.rawOutput?.output : null;
    if (this.turn && typeof error === 'string' && PERMISSION_DENIAL.test(error)) {
      this.turn.permissionDenied = true;
      if (DOTENV_PATH.test(error)) this.turn.deniedDotenv = true;
    }
    if (u && u.kind === 'edit' && Array.isArray(u.locations) && this.turn && this.turn.files) {
      u.locations.forEach((l) => l && l.path && this.turn.files.add(String(l.path)));
    }
    if (u?.kind === 'execute' && u.rawOutput?.exitCode === 0 && typeof u.rawInput?.command === 'string' && this.turn?.commands?.size < 12) {
      this.turn.commands.add(clip(u.rawInput.command, 180));
    }
    if (ev.update) this.emitUpdate(ev.update);
    if (req && req.onEvent) req.onEvent(ev);
  }

  systemPromptFor(id) {
    const sp = this.opts.systemPrompt;
    return typeof sp === 'function' ? sp(id) : sp || '';
  }

  record(userText, id, text, files) {
    this.transcript.push({ role: 'user', text: userText }, { role: 'assistant', engine: id, text, files: files && files.length ? files : undefined });
    if (this.transcript.length > 60) {
      const cut = this.transcript.length - 60;
      this.transcript = this.transcript.slice(cut);
      Object.keys(this.seen).forEach((k) => (this.seen[k] = Math.max(0, this.seen[k] - cut)));
    }
    this.seen[id] = this.transcript.length;
  }

  async start() {
    if (!this.available().length) throw new Error('Nenhuma IA conectada para o modo unificado.');
  }

  async prompt(blocks, opts) {
    const r = await this.run({ prompt: blocks, stickTo: opts?.stickTo, onlyEngine: opts?.onlyEngine });
    return { stopReason: r.stopReason, usage: r.usage, engine: r.engine };
  }

  async run(req) {
    const r = req || {};
    if (this.exited) throw new Error('O Apotheosys unificado foi encerrado');
    if (this.turn) throw new Error('Já tem uma resposta em andamento');
    const blocks = Array.isArray(r.prompt) ? r.prompt : [{ type: 'text', text: String(r.prompt == null ? '' : r.prompt) }];
    const userText = routingText(blocks);
    const plan = this.plan(userText, r.stickTo || null);
    const order = r.onlyEngine ? plan.order.filter(step => step.engine === r.onlyEngine) : plan.order;
    if (r.onlyEngine && !order.length) throw new Error('A IA escolhida para retomar ficou indisponível.');
    if (!order.length) {
      const allLimit = plan.available.length > 0 && plan.available.every(id => this.unavailableReason(id) === 'limite de uso');
      const err = new Error(allLimit ? 'Todas as IAs conectadas atingiram o limite de uso agora.' :
        plan.available.length ? 'As IAs conectadas estão temporariamente indisponíveis. Tente novamente em instantes.' : 'Nenhuma IA conectada para o modo unificado.');
      err.allExhausted = allLimit;
      throw err;
    }
    const ctrl = new AbortController();
    const turn = { ctrl, tried: [], files: new Set(), commands: new Set() };
    this.turn = turn;
    const onOuterAbort = () => ctrl.abort();
    if (r.signal) {
      if (r.signal.aborted) ctrl.abort();
      else r.signal.addEventListener('abort', onOuterAbort, { once: true });
    }
    let partial = null;
    let lastErr = null;
    this.lastTier = plan.tier;
    try {
      for (const step of order) {
        if (ctrl.signal.aborted || turn.tried.length >= 2) break;
        const id = step.engine;
        const prev = turn.tried[turn.tried.length - 1];
        if (prev && this.unavailableReason(id)) continue;
        if (prev?.reason === 'falha' && PROVIDER_OF[prev.engine] === PROVIDER_OF[id]) continue;
        this.emitUpdate({
          sessionUpdate: 'engine_selected',
          engine: id,
          name: ENGINE_NAME[id],
          tier: plan.tier,
          tierName: TIER_NAME[plan.tier],
          model: step.model,
          effort: step.effort,
          reason: step.why,
          failoverFrom: prev ? prev.engine : null,
          failoverReason: prev ? prev.reason : null,
        });
        const mode = this.opts.modeFor ? this.opts.modeFor(id) : null;
        try {
          const res = await this.member(id).run({
            prompt: blocks,
            context: this.contextFor(id, partial),
            freshContext: () => this.contextFor(id, partial, true),
            cwd: this.opts.cwd,
            pathMappings: this.opts.pathMappings,
            model: step.model,
            effort: step.effort,
            modelPolicy: this.opts.modelPolicy,
            modelCatalog: this.opts.modelCatalog,
            systemPrompt: this.systemPromptFor(id),
            mcpServers: typeof this.opts.mcpServers === 'function' ? this.opts.mcpServers(id) : this.opts.mcpServers,
            allowedTools: this.opts.allowedTools ? this.opts.allowedTools(id) : undefined,
            addDirs: this.opts.addDirs,
            autonomy: this.opts.autonomy,
            permissionMode: mode || undefined,
            web: this.opts.web,
            onPermission: this.opts.onPermission,
            onEvent: (ev) => this.forward(ev, r),
            signal: ctrl.signal,
          });
          if (res.stopReason !== 'cancelled') {
            this.record(userText, id, [partial && partial.text, res.text].filter(Boolean).join('\n'), [...turn.files]);
            this.lastEngine = id;
          }
          const usage = res.usage ? { ...res.usage, engine: id } : null;
          return { engine: id, tier: plan.tier, text: res.text, stopReason: res.stopReason, usage, sessionId: this.sessionId, tried: turn.tried };
        } catch (e) {
          if (ctrl.signal.aborted) break;
          lastErr = e;
          const denied = turn.permissionDenied || PERMISSION_DENIAL.test(e.message || '');
          const limit = !denied && !!e.limit;
          const reason = limit ? 'limite de uso' : denied ? 'permissão negada' : 'falha';
          const message = denied ? 'o provedor bloqueou uma operação por permissão' : e.message;
          turn.tried.push({ engine: id, reason, message });
          this.log(`[unificado] ${ENGINE_NAME[id]} ${reason}: ${message}\n`);
          if (denied) {
            const dotenv = turn.deniedDotenv || DOTENV_PATH.test(e.message || '');
            const err = new Error(`${ENGINE_NAME[id]} parou após uma operação ser bloqueada por permissão.${dotenv ? ' A chamada incluía a leitura de um .env.' : ''} O turno foi interrompido.`, { cause: e });
            err.tried = turn.tried;
            throw err;
          }
          // "já está respondendo" é concorrência nossa, não defeito da IA: não tira ela do jogo
          if (limit || !/já está respondendo/.test(e.message || '')) {
            const delay = limit ? this.opts.limitCooldownMs || LIMIT_COOLDOWN_MS : this.opts.failCooldownMs || FAIL_COOLDOWN_MS;
            this.cooldown[id] = { until: Date.now() + delay, reason };
          }
          if (limit && this.opts.onLimit) this.opts.onLimit(id, QUOTA_OF[id], e.message);
          const touched = [...turn.files];
          // troca automática desligada (limits.autoSwitch): o limite termina o turno, sem passar
          // o pedido para outra IA; o que já foi feito nos arquivos fica como está
          if (limit && !this.autoSwitchEnabled()) {
            const err = new Error(
              `${ENGINE_NAME[id]} atingiu o limite de uso. A troca automática está desativada, então o pedido não foi passado para outra IA.` +
                (touched.length ? ` O progresso nos arquivos foi preservado (${touched.length} alterado${touched.length > 1 ? 's' : ''}).` : '')
            );
            err.limit = true;
            err.autoSwitchOff = true;
            err.cause = e;
            err.tried = turn.tried;
            err.partial = [partial && partial.text, e.partial].filter(Boolean).join('\n') || undefined;
            err.files = touched;
            throw err;
          }
          if (e.partial || touched.length || turn.commands.size) partial = { engine: id, text: [partial && partial.text, e.partial].filter(Boolean).join('\n'), reason, files: touched, commands: [...turn.commands] };
          else if (partial) partial = { ...partial, reason };
        }
      }
      if (ctrl.signal.aborted) return { engine: this.lastEngine, tier: plan.tier, text: '', stopReason: 'cancelled', usage: null, sessionId: this.sessionId, tried: turn.tried };
      const allLimit = plan.available.every(id => this.unavailableReason(id) === 'limite de uso');
      const err = new Error(
        allLimit
          ? 'Todas as IAs conectadas atingiram o limite de uso agora.'
          : `O turno foi interrompido. ${turn.tried.map(t => `${ENGINE_NAME[t.engine]}: ${t.message}`).join(' | ')}`
      );
      err.allExhausted = !!allLimit;
      err.cause = lastErr;
      err.tried = turn.tried;
      throw err;
    } finally {
      if (r.signal) r.signal.removeEventListener('abort', onOuterAbort);
      if (this.turn === turn) this.turn = null;
    }
  }

  autoSwitchEnabled() {
    const v = this.opts.autoSwitch;
    if (typeof v === 'function') return v() !== false;
    return v !== false;
  }

  cancel() {
    if (this.turn) return this.turn.ctrl.abort();
    // fora de um pedido: Parar vale para a resposta que uma IA começou sozinha
    Object.values(this.members).forEach((m) => m && typeof m.cancelIdle === 'function' && m.cancelIdle());
  }

  async setAutonomy(autonomy) {
    this.opts.autonomy = autonomy;
  }

  async setModel(model) {
    this.pinned = engineIdOf(model);
  }

  async setConfig() {
  }

  // a IA trocou de conta (a anterior bateu o limite): a sessão era da outra conta, então o membro
  // recomeça do zero na próxima vez, recebendo a conversa inteira
  resetMember(id) {
    const m = this.members[id];
    delete this.members[id];
    delete this.resumeMap[id];
    this.seen[id] = 0;
    if (m && m.dispose) {
      try {
        m.dispose();
      } catch {}
    }
  }

  dispose() {
    if (this.exited) return;
    this.cancel();
    this.exited = true;
    Object.values(this.members).forEach((m) => {
      try {
        if (m && m.dispose) m.dispose();
      } catch {}
    });
    if (this.opts.onExit) this.opts.onExit('fechado');
  }
}

module.exports = { UnifiedEngine, TIERS, TIER_NAME, PREFERENCE, DEFAULT_MODELS, classify, forcedEngine, modelsFromChoices, routingText, encodeResume, decodeResume, PROJECT_LOOKUP };
