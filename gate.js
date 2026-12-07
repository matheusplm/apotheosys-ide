'use strict';
// Porta de entrada: um modelo barato lê o pedido ANTES do orquestrador e escolhe o caminho.
//   responder  -> a própria porta responde (conversa e perguntas que não dependem do projeto)
//   subir      -> o orquestrador faz direto, sem montar plano nem agentes
//   orquestrar -> fluxo normal (o orquestrador decide se cria agentes)
// Casos óbvios nem chegam à porta: a classificação por regras (grátis) manda construção, arquitetura,
// revisão e continuação de tarefa direto ao orquestrador.
const { classify } = require('./engines/unified');

const ROUTES = ['responder', 'subir', 'orquestrar'];
const MAX_CHARS = 400;

function shouldGate({ text, images, opts, previousTier, hasNote } = {}) {
  const t = String(text || '').trim();
  const o = opts || {};
  if (!t) return { gate: false, reason: 'vazio' };
  if (images) return { gate: false, reason: 'com imagem' };
  if (o.agentFollowUp || o.isVerifyFix || o._fromOrchestrator) return { gate: false, reason: 'pedido interno' };
  if (hasNote) return { gate: false, reason: 'há aviso pendente para o orquestrador' };
  if (t.startsWith('/')) return { gate: false, reason: 'comando' };
  const c = classify(t, previousTier);
  if (t.length > MAX_CHARS) return { gate: false, tier: c.tier, reason: 'pedido longo' };
  if (c.tier !== 'rapido') return { gate: false, tier: c.tier, reason: c.reason };
  return { gate: true, tier: c.tier, reason: c.reason };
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

function gatePrompt(text, recent) {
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
    'Responda só com JSON: {"rota":"responder|subir|orquestrar","resposta":""}\n\n' +
    (last ? `Última troca da conversa (para entender continuações):\n${last}\n\n` : '') +
    `Pedido do usuário:\n${String(text || '').trim()}`
  );
}

// Resposta do modelo -> caminho seguro. Qualquer coisa estranha vira "orquestrar".
function parseGate(j) {
  const rota = j && typeof j === 'object' ? String(j.rota || j.route || '').toLowerCase().trim() : '';
  if (!ROUTES.includes(rota)) return { route: 'orquestrar', answer: '' };
  const answer = typeof j.resposta === 'string' ? j.resposta.trim() : '';
  if (rota === 'responder') return answer ? { route: 'responder', answer } : { route: 'subir', answer: '' };
  return { route: rota, answer: '' };
}

async function runGate(ask, exes, text, recent) {
  const j = await ask(gatePrompt(text, recent), exes);
  return parseGate(j);
}

// O que o orquestrador precisa saber da troca que a porta respondeu sem ele.
function pendingNote(list) {
  if (!list || !list.length) return '';
  const lines = list.map((x) => `Usuário: ${clip(x.user, 400)}\nResposta da porta de entrada: ${clip(x.answer, 800)}`).join('\n');
  return `[Apotheosys: a porta de entrada (um modelo mais barato) respondeu estas trocas por você, e elas fazem parte da conversa:\n${lines}]`;
}

const HINT_SUBIR = '[Apotheosys: a porta de entrada achou este pedido pequeno e claro. Faça direto, sem plano e sem criar agentes. Se na verdade for maior do que parece, trate como de costume.]';

module.exports = { autoEffort, parseModel, shouldGate, gatePrompt, parseGate, runGate, pendingNote, HINT_SUBIR, ROUTES, MAX_CHARS };
