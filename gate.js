'use strict';
// Porta de entrada: um modelo barato lê o pedido ANTES do orquestrador e escolhe o caminho.
//   responder  -> a própria porta responde (conversa e perguntas que não dependem do projeto)
//   subir      -> o orquestrador faz direto, sem montar plano nem agentes
//   orquestrar -> fluxo normal (o orquestrador decide se cria agentes)
// Casos óbvios nem chegam à porta: a classificação por regras (grátis) manda construção, arquitetura,
// revisão e continuação de tarefa direto ao orquestrador.
const { classify, forcedEngine, PROJECT_LOOKUP } = require('./engines/unified');

const ROUTES = ['responder', 'subir', 'orquestrar'];
const MAX_CHARS = 400;

// A triagem remota fica para pedidos em que pode evitar trabalho ou decidir uma rota ambígua.
function shouldGate({ text, images, opts, previousTier } = {}) {
  const t = String(text || '').trim();
  const o = opts || {};
  if (!t) return { gate: false, reason: 'vazio' };
  if (o.agentFollowUp || o.isVerifyFix || o._fromOrchestrator) return { gate: false, reason: 'pedido interno' };
  if (t.startsWith('/')) return { gate: false, reason: 'comando' };
  const c = classify(t, previousTier);
  if (forcedEngine(t)) return { gate: false, ...c, reason: 'IA escolhida no pedido' };
  if (images || o.attach || c.reason === 'continuação do pedido anterior') {
    return { gate: false, ...c, reason: images || o.attach ? 'pedido com contexto do editor' : c.reason };
  }
  const projectRead = c.tier === 'rapido' && PROJECT_LOOKUP.test(t);
  if (projectRead || (c.tier !== 'rapido' && c.reason !== 'pedido longo')) {
    return { gate: false, ...c, direct: projectRead };
  }
  const canAnswer = t.length <= MAX_CHARS && c.tier === 'rapido';
  return { gate: true, tier: c.tier, reason: c.reason, canAnswer };
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

// Esforço "auto" da porta: só passam por ela pedidos curtos e simples, então varia entre baixo e médio.
const THINK = /(por ?qu|expli[cq]|como funciona|diferen[cç]a|compar|vantagen)/i;
function autoEffort(text) {
  const t = String(text || '').trim();
  return t.length > 150 || THINK.test(t) ? 'medium' : 'low';
}

// Valor salvo -> IA e modelo. "haiku" e "sonnet" (sem prefixo) são do Claude.
function parseModel(value) {
  const v = String(value || '').trim();
  if (!v || v === 'off') return null;
  const m = v.match(/^(claude|gemini|gpt):(.+)$/);
  return m ? { provider: m[1], model: m[2] } : { provider: 'claude', model: v };
}

const ENGINE_HINT = {
  claude: 'melhor em raciocínio difícil, arquitetura, revisão, depuração e mudanças que tocam vários arquivos',
  gpt: 'bom em escrever e alterar código com agilidade, implementação direta e testes',
  gemini: 'rápido e barato para ler, buscar, resumir e explicar; bom com muito contexto',
};

// engines: IAs conectadas e com cota (ids "claude" | "gpt" | "gemini"). Só no modo "todas as IAs".
function gatePrompt(text, recent, engines) {
  const eng = (engines || []).filter((e) => ENGINE_HINT[e]);
  const last = (recent || [])
    .slice(-2)
    .map((m) => `${m.role === 'user' ? 'Usuário' : 'IA'}: ${clip(m.text, 300)}`)
    .join('\n');
  return (
    'Você é a porta de entrada de uma IDE com IA. Leia o pedido do usuário e escolha UM caminho:\n' +
    '- "responder": conversa ou pergunta de conhecimento geral que você responde agora, só com o que está escrito aqui, sem olhar o projeto. Escreva a resposta em "resposta", curta, em português.\n' +
    '- "subir": pedido pequeno e claro sobre o projeto (ler ou achar algo, explicar um arquivo, uma edição pequena e óbvia). Um modelo mais forte faz direto, sem montar equipe.\n' +
    '- "orquestrar": qualquer coisa maior ou incerta: mudar vários pontos do código, criar funcionalidade, depurar, revisar, planejar, comparar opções, escolher tecnologia ou arquitetura, decidir o que fazer.\n' +
    'Exemplos: "oi" -> responder. "o que é um closure?" -> responder. "onde fica a função de login?" -> subir. "troca a cor do botão para vermelho" -> subir. ' +
    '"vale a pena trocar o banco de dados?" -> orquestrar. "adiciona login com google" -> orquestrar. "por que esse teste falha?" -> orquestrar.\n' +
    'Na dúvida, escolha "orquestrar". Nunca invente fatos sobre o projeto: se a resposta depende do código, não escolha "responder".\n' +
    (eng.length
      ? 'Você também escolhe QUAL IA vai conduzir o pedido (campo "orquestrador"), entre: ' + eng.map((e) => `"${e}" (${ENGINE_HINT[e]})`).join('; ') + '. Fica na IA que já vinha conduzindo a conversa, a menos que o pedido peça claramente outra.\n' +
        'Responda só com JSON: {"rota":"responder|subir|orquestrar","orquestrador":"' + eng.join('|') + '","resposta":""}\n\n'
      : 'Responda só com JSON: {"rota":"responder|subir|orquestrar","resposta":""}\n\n') +
    (last ? `Última troca da conversa (para entender continuações):\n${last}\n\n` : '') +
    `Pedido do usuário:\n${String(text || '').trim()}`
  );
}

// Resposta do modelo -> caminho seguro. Qualquer coisa estranha vira "orquestrar".
function parseGate(j, engines) {
  const rota = j && typeof j === 'object' ? String(j.rota || j.route || '').toLowerCase().trim() : '';
  if (!ROUTES.includes(rota)) return { route: 'orquestrar', answer: '', engine: null };
  const want = String(j.orquestrador || j.orchestrator || '').toLowerCase().trim();
  const engine = (engines || []).includes(want) ? want : null;
  const answer = typeof j.resposta === 'string' ? j.resposta.trim() : '';
  if (rota === 'responder') return answer ? { route: 'responder', answer, engine: null } : { route: 'subir', answer: '', engine };
  return { route: rota, answer: '', engine };
}

const TIMEOUT_MS = 20000;

function withTimeout(promise, ms, controller) {
  let timer;
  let onAbort;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`a porta demorou mais de ${Math.round(ms / 1000)}s`));
      controller?.abort();
    }, ms);
    if (controller) {
      onAbort = () => reject(new Error('triagem cancelada'));
      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  return Promise.race([promise, limit]).finally(() => {
    clearTimeout(timer);
    if (onAbort) controller.signal.removeEventListener('abort', onAbort);
  });
}

async function runGate(ask, exes, text, recent, engines, timeoutMs, controller = new AbortController()) {
  const request = Promise.resolve().then(() => {
    if (controller.signal.aborted) throw new Error('triagem cancelada');
    return ask(gatePrompt(text, recent, engines), { ...exes, signal: controller.signal });
  });
  const j = await withTimeout(request, timeoutMs || TIMEOUT_MS, controller);
  return parseGate(j, engines);
}

// O que o orquestrador precisa saber da troca que a porta respondeu sem ele.
function pendingNote(list) {
  if (!list || !list.length) return '';
  const lines = list.map((x) => `Usuário: ${clip(x.user, 400)}\nResposta da porta de entrada: ${clip(x.answer, 800)}`).join('\n');
  return `[Apotheosys: a porta de entrada (um modelo mais barato) respondeu estas trocas por você, e elas fazem parte da conversa:\n${lines}]`;
}

const HINT_SUBIR = '[Apotheosys: a porta de entrada achou este pedido pequeno e claro. Faça direto, sem plano e sem criar agentes. Se na verdade for maior do que parece, trate como de costume.]';

module.exports = { TIMEOUT_MS, withTimeout, autoEffort, parseModel, shouldGate, gatePrompt, parseGate, runGate, pendingNote, HINT_SUBIR, ROUTES, MAX_CHARS };
