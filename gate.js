'use strict';
const { classify, forcedEngine, PROJECT_LOOKUP } = require('./engines/unified');

const ROUTES = ['subir', 'orquestrar', 'melhorar', 'perguntar'];

function shouldGate({ text, images, opts, previousTier } = {}) {
  const t = String(text || '').trim();
  const o = opts || {};
  if (!t) return { gate: false, reason: 'vazio' };
  if (o.agentFollowUp || o.isVerifyFix || o._fromOrchestrator) return { gate: false, reason: 'pedido interno' };
  if (t.startsWith('/')) return { gate: false, reason: 'comando' };
  const c = classify(t, previousTier);
  const hasAttachments = !!(images || o.attach || o.editorBlocks?.length);
  const directRead = c.tier === 'rapido' && PROJECT_LOOKUP.test(t) && !hasAttachments && !forcedEngine(t);
  return { gate: true, tier: c.tier, reason: c.reason, hasAttachments, directRead };
}

function clip(s, n) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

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

function clarificationContext(recent) {
  const exchanges = [];
  for (let i = (recent || []).length - 1; i > 0; i -= 2) {
    const question = recent[i];
    const user = recent[i - 1];
    if (question.role !== 'assistant' || !question.gateClarification || user.role !== 'user') break;
    exchanges.unshift(`Usuário: ${user.text}\nPergunta da porta: ${question.text}`);
  }
  return exchanges.join('\n\n');
}

function gatePrompt(text, recent, engines, options = {}) {
  const eng = (engines || []).filter((e) => ENGINE_HINT[e]);
  const clarification = clarificationContext(recent);
  const last = (recent || [])
    .slice(-2)
    .map((m) => `${m.role === 'user' ? 'Usuário' : 'IA'}: ${clip(m.text, 300)}`)
    .join('\n');
  return (
    'Você revisa o pedido antes que chegue ao orquestrador de uma IDE. Sua tarefa é preparar o pedido para ele. Avalie clareza e completude, inclusive em implementação, revisão e continuação. Escolha uma rota:\n' +
    '- "perguntar": falta uma decisão ou informação do usuário que muda a entrega. Faça uma pergunta objetiva no campo "resposta". Não pergunte o que pode ser descoberto lendo o projeto.\n' +
    '- "melhorar": reorganize requisitos dispersos ou torne mais explícito o que já se deduz do texto. Em "prompt", devolva somente o pedido final, conciso, no idioma do usuário. Preserve todos os requisitos, limites, referências, trechos literais e menções. Não invente detalhes nem amplie o escopo. Se já estiver claro, encaminhe o original.\n' +
    '- "subir": pedido já claro e pequeno, que o orquestrador pode executar diretamente.\n' +
    '- "orquestrar": pedido já claro para o fluxo normal, inclusive tarefas grandes. Tamanho, falta de nomes de arquivos e detalhes descobríveis no projeto não são motivo para perguntar ou reescrever.\n' +
    (options.hasAttachments ? 'O orquestrador receberá os anexos, que você não está vendo. Encaminhe quando a informação possa estar neles.\n' : '') +
    (clarification ? 'Se o novo texto responde a uma pergunta da porta, use "melhorar" para incorporar a resposta ao pedido original, ou "perguntar" se ainda faltar algo essencial. Se for um pedido novo, avalie-o por conta própria.\n' : '') +
    (eng.length
      ? 'Escolha o campo "orquestrador" entre ' + eng.map((e) => `"${e}" (${ENGINE_HINT[e]})`).join(', ') + ' se houver motivo para escolher.\n' : '') +
    `Responda só com JSON: {"rota":"${ROUTES.join('|')}","resposta":"","prompt":""${eng.length ? ',"orquestrador":"' + eng.join('|') + '"' : ''}}\n\n` +
    (clarification ? `Pedido aguardando esclarecimento:\n${clarification}\n\n` : last ? `Última troca da conversa:\n${last}\n\n` : '') +
    (options.turnDiagnostics ? `Registro operacional da conversa para localizar a falha mencionada:\n${options.turnDiagnostics}\n\n` : '') +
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
  if (rota === 'perguntar') return answer ? { route: rota, answer, engine: null } : { route: 'orquestrar', answer: '', engine: null };
  if (rota === 'melhorar') {
    const prompt = typeof j.prompt === 'string' ? j.prompt.trim() : '';
    return prompt ? { route: rota, prompt, answer: '', engine } : { route: 'orquestrar', answer: '', engine };
  }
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

async function runGate(ask, exes, text, recent, engines, timeoutMs, controller = new AbortController(), options) {
  const request = Promise.resolve().then(() => {
    if (controller.signal.aborted) throw new Error('triagem cancelada');
    return ask(gatePrompt(text, recent, engines, options), { ...exes, signal: controller.signal });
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

module.exports = { TIMEOUT_MS, withTimeout, autoEffort, parseModel, shouldGate, gatePrompt, parseGate, runGate, pendingNote, clarificationContext, HINT_SUBIR, ROUTES };
