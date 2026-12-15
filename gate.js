'use strict';
const { classify, forcedEngine, PROJECT_LOOKUP } = require('./engines/unified');
const { initialHistory, expandHistory, historyText } = require('./lib/gate-context');
const { isLimitError } = require('./limits');

const ROUTES = ['responder', 'subir', 'orquestrar', 'melhorar', 'perguntar'];
const CONTEXT_ROUTE = 'buscar_contexto';
const MAX_LOOKUPS = 2;
const DISCOVERY_REQUEST = /\b(?:pesquis(?:a|e|ar)|procur(?:a|e|ar)|busc(?:a|ar)|busque|descobr(?:e|ir)|localiz(?:a|e|ar)|encontr(?:a|e|ar)|investig(?:a|ue|ar)|vai\s+atr[aá]s|d[aá]\s+uma\s+olhada|olh[ae]\s+(?:no|na)\s+(?:hist[oó]rico|conversa|workspace|projeto))\b/gi;
const DISCOVERY_NEGATION = /\b(?:n[aã]o|sem)\s+(?:(?:precisa|precise|quero|pode|deve|deveria|fa[zç]a)\s+(?:de\s+)?)?$/i;
const LOCATABLE_DETAIL = /\b(?:caminho\s+(?:do|da|de)\s+(?:projeto|pasta|arquivo|reposit[oó]rio|emulador|script)|(?:em\s+)?qual\s+(?:arquivo|pasta|diret[oó]rio|reposit[oó]rio)|comando\s+(?:para|de)\s+(?:rodar|executar|iniciar|abrir)|onde\s+(?:(?:ele|ela)\s+)?(?:est[aá]|fica))\b/i;

// "do nosso projeto", "no código", "esse arquivo": a resposta depende de evidência local
const PROJECT_EVIDENCE = new RegExp([
  String.raw`\b(?:(?:d|n)[oa]s?|deste|desta|desse|dessa|neste|nesta|nesse|nessa|aqui\s+n[oa]s?)\s+(?:(?:nosso|nossa|meu|minha)\s+)?(?:projeto|reposit[oó]rio|repo|c[oó]digo|sistema|app|aplicativo|banco(?:\s+de\s+dados)?|workspace|branch|arquivo|pasta|m[oó]dulo|tela|servidor|api|backend|frontend|schema|tabela|migra[cç][aã]o)\b`,
  String.raw`\b(?:nosso|nossa|meu|minha|esse|essa|este|esta)\s+(?:projeto|reposit[oó]rio|repo|c[oó]digo|sistema|app|aplicativo|banco|workspace|branch|arquivo|pasta|m[oó]dulo|fun[cç][aã]o|classe|componente|tela|servidor|api|tabela|schema)\b`,
  String.raw`\b(?:aqui|nele|nela)\b[^.?!]{0,40}\b(?:projeto|c[oó]digo|arquivo|reposit[oó]rio)\b`,
  String.raw`(?:^|\s)@[\w.-]+\/|[\w-]+\/[\w.-]+\.[a-z0-9]{1,6}\b`,
].join('|'), 'i');

function dependsOnProject(text) {
  return PROJECT_EVIDENCE.test(String(text || ''));
}

function requestsDiscovery(text) {
  const source = String(text || '');
  for (const match of source.matchAll(DISCOVERY_REQUEST)) {
    if (!DISCOVERY_NEGATION.test(source.slice(Math.max(0, match.index - 32), match.index))) return true;
  }
  return false;
}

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
  let i = (recent || []).length - 1;
  for (; i > 0; i -= 2) {
    const question = recent[i];
    const user = recent[i - 1];
    if (question.role !== 'assistant' || !question.gateClarification || user.role !== 'user') break;
    exchanges.unshift({ user, question });
  }
  if (!exchanges.length) return '';
  const prior = recent.slice(Math.max(0, i - 1), i + 1).map(m =>
    `${m.role === 'user' ? 'Usuário' : 'Resposta anterior'}: ${clip(m.text, m.role === 'user' ? 700 : 1100)}`
  ).join('\n');
  return [
    prior && `Última troca antes dos esclarecimentos:\n${prior}`,
    ...exchanges.map(({ user, question }) => `Usuário: ${user.text}\nPergunta da porta: ${clip(question.text, 300)}`),
  ].filter(Boolean).join('\n\n');
}

function investigationReason(text, recent, answer, { hasWorkspace } = {}) {
  if (requestsDiscovery(text)) return 'O pedido pede pesquisa. O orquestrador vai consultar as fontes disponíveis.';
  if (recent?.at(-1)?.gateClarification) return 'A porta já pediu esclarecimento. O orquestrador vai continuar com as informações disponíveis.';
  if (hasWorkspace && LOCATABLE_DETAIL.test(answer)) return 'O orquestrador vai procurar no projeto antes de pedir o caminho ou o comando.';
  return '';
}

function needsResolution(text, recent) {
  const request = String(text || '').trim().replace(/^@\S+\s+/, '');
  if (!recent?.length) return false;
  if (/^(?:continua|continue|segue|pode ir|faz tudo|faça tudo|faz isso|faça isso|manda ver)[\s.!?]*$/i.test(request)) return true;
  if (requestsDiscovery(request) && (request.length <= 24 || /\b(?:isso|esse|essa|aquele|aquela|ele|ela|anterior)\b/i.test(request))) return true;
  return !!recent.at(-1)?.gateClarification && request.length <= 160 &&
    !/^(?:o que|como|qual|quais|quando|por que|explic[ae]|revis[ae]|implement[ae]|corrig[ae]|atualiz[ae]|ger[ae])\b/i.test(request);
}

function canStartNewQuestion(text) {
  const request = String(text || '').trim();
  return /\?$|^(?:agora\s+)?(?:me\s+)?explic[ae]\b/i.test(request) &&
    !/(?<!\p{L})(?:isso|isto|aquilo|esse|essa|este|esta|aquele|aquela|ele|ela|dele|dela|nele|nela|anterior|acima|aqui|aí)(?!\p{L})/iu.test(request);
}

function gatePrompt(text, recent, engines, options = {}) {
  const eng = (engines || []).filter((e) => ENGINE_HINT[e]);
  const last = options.context ?? historyText(initialHistory(recent, 2));
  const routes = [...ROUTES, ...(options.canLookUp ? [CONTEXT_ROUTE] : [])];
  return (
    'Você é a porta de entrada da IDE: responde dúvidas gerais e prepara os pedidos sobre o projeto para o orquestrador. Identifique o objetivo, o alvo, as restrições e o resultado esperado. Use os trechos disponíveis para esclarecer referências. Deixe a execução e a escolha de skills com o orquestrador. Escolha uma rota:\n' +
    '- "responder": dúvida geral e autossuficiente, que não depende do projeto, de arquivos, de anexos nem de mensagens anteriores. Exemplos: "quanto é 1+1?", "agora me explica como funciona um índice no PostgreSQL?". Escreva em "resposta" a resposta completa, direta e no idioma do usuário. Se a resposta depende do projeto (por exemplo "do nosso projeto", uma tabela, um arquivo ou uma tela do sistema), não use esta rota.\n' +
    '- "perguntar": somente para um pedido avulso e incompleto, sem relação identificável com a conversa nem com o projeto. Faça uma pergunta curta no campo "resposta". Não pergunte o que pode ser descoberto lendo o projeto. Se existe um objetivo sobre o projeto que dá para investigar, use "melhorar" com a melhor interpretação e liste as dúvidas como itens a verificar.\n' +
    '- "melhorar": revisão breve de um pedido sobre o projeto. Em "prompt", devolva somente o pedido final, conciso, no idioma do usuário. Preserve todos os requisitos, a intenção, o escopo, limites, nomes, referências, trechos literais e menções. Acrescente as verificações pertinentes e as incertezas como itens a verificar, sem inventar detalhes nem ampliar o escopo. "Do nosso projeto" pede evidência local: peça para conferir a definição e o uso real no código antes de concluir, sem incluir mudanças que o usuário não pediu.\n' +
    '- "subir": pedido já claro e pequeno, que o orquestrador pode executar diretamente.\n' +
    '- "orquestrar": pedido já claro e completo para o fluxo normal, inclusive tarefas grandes; a revisão não tem o que acrescentar e o texto segue intacto. Tamanho, falta de nomes de arquivos e detalhes descobríveis no projeto não são motivo para perguntar ou reescrever.\n' +
    'Um pedido completo pode mudar de assunto: não force a ligação com a conversa anterior.\n' +
    'Quando o usuário pede “pesquisa aí”, “continua” ou faz uma referência curta, descubra pelo contexto a que projeto, trabalho ou artefato ele se refere. Use "melhorar" para transformar isso em um pedido autônomo. Se a conversa mencionar um simulador feito para testar um aplicativo, nomeie o aplicativo mencionado e peça ao orquestrador para localizar o simulador e verificar como executá-lo. Inclua o caminho ou o nome exato somente se houver evidência nos trechos. Encaminhe detalhes que ainda precisam ser verificados como itens de pesquisa.\n' +
    'Quando o contexto identifica o projeto pelo nome, priorize localizá-lo dentro das pastas permitidas. Só trate o projeto aberto como alvo se houver evidência de que ele corresponde ao projeto mencionado.\n' +
    (options.canLookUp ? '- "buscar_contexto": use apenas se os trechos disponíveis não resolverem uma referência importante. Em "consulta", informe palavras-chave específicas ou deixe vazio para receber algumas mensagens anteriores. A IDE fará uma busca limitada e pedirá nova decisão com os trechos encontrados.\n' : '') +
    (options.mustResolve ? 'Este pedido depende das mensagens anteriores. Escreva uma solicitação concreta e autocontida em "melhorar" quando o objetivo puder ser reconstruído. Se uma referência ainda for incerta, descreva as pistas confirmadas e o que o orquestrador precisa encontrar.\n' : '') +
    (options.lookupNote ? `${options.lookupNote}\n` : '') +
    (options.hasAttachments ? 'O orquestrador receberá os anexos, que você não está vendo. Encaminhe quando a informação possa estar neles.\n' : '') +
    (recent?.at(-1)?.gateClarification ? 'A porta já pediu esclarecimento. Se a mensagem responde à pergunta anterior, incorpore a resposta sem repetir a pergunta e trate as hipóteses anteriores como hipóteses. Uma nova dúvida autossuficiente pode ser respondida diretamente.\n' : '') +
    (eng.length
      ? 'Escolha o campo "orquestrador" entre ' + eng.map((e) => `"${e}" (${ENGINE_HINT[e]})`).join(', ') + ' se houver motivo para escolher.\n' : '') +
    `Responda só com JSON: {"rota":"${routes.join('|')}","resposta":"","prompt":""${options.canLookUp ? ',"consulta":""' : ''}${eng.length ? ',"orquestrador":"' + eng.join('|') + '"' : ''}}\n\n` +
    (options.workspaceName ? `Projeto aberto: ${options.workspaceName}\n\n` : '') +
    (last ? `Trechos da conversa:\n${last}\n\n` : '') +
    (options.projectHints?.length ? `Referências do índice local de projetos:\n${options.projectHints.join('\n')}\n\n` : '') +
    (options.turnDiagnostics ? `Registro operacional da conversa para localizar a falha mencionada:\n${options.turnDiagnostics}\n\n` : '') +
    `Pedido do usuário:\n${String(text || '').trim()}`
  );
}

// Resposta do modelo -> caminho seguro. Qualquer coisa estranha vira "orquestrar".
function parseGate(j, engines) {
  const rota = j && typeof j === 'object' ? String(j.rota || j.route || '').toLowerCase().trim() : '';
  if (rota === CONTEXT_ROUTE) return { route: CONTEXT_ROUTE, query: clip(typeof j.consulta === 'string' ? j.consulta : '', 120) };
  if (!ROUTES.includes(rota)) return { route: 'orquestrar', answer: '', engine: null };
  const want = String(j.orquestrador || j.orchestrator || '').toLowerCase().trim();
  const engine = (engines || []).includes(want) ? want : null;
  const answer = typeof j.resposta === 'string' ? j.resposta.trim() : '';
  if (rota === 'perguntar' || rota === 'responder') return answer ? { route: rota, answer, engine: null } : { route: 'orquestrar', answer: '', engine: null };
  if (rota === 'melhorar') {
    const prompt = typeof j.prompt === 'string' ? j.prompt.trim() : '';
    return prompt ? { route: rota, prompt, answer: '', engine } : { route: 'orquestrar', answer: '', engine };
  }
  return { route: rota, answer: '', engine };
}

const TIMEOUT_MS = 20000;

function reviewFailureReason(error) {
  const message = String(error?.message || '');
  if (error?.code === 'QUICK_AI_QUOTA' || isLimitError(message)) return 'O provedor da porta atingiu o limite de cota.';
  if (/^a porta demorou|timed? ?out|timeout/i.test(message)) return 'A revisão excedeu o tempo de espera.';
  if (/sem JSON|invalid JSON/i.test(message)) return 'O modelo respondeu fora do formato da revisão.';
  if (/não conectado|nenhuma IA disponível|nenhuma IA conectada|\bENOENT\b/i.test(message)) return 'O provedor selecionado está indisponível para a revisão.';
  if (/unauthori[sz]ed|authentication|not logged in|login required/i.test(message)) return 'O provedor pediu autenticação.';
  if (/model[^\n]{0,100}(?:not found|not available|not supported|not recognized|unsupported|unknown)|(?:unknown|unsupported|invalid) model/i.test(message)) return 'O provedor recusou o modelo selecionado para a revisão.';
  if (/unknown (?:flag|option)|unrecognized arguments|flag provided but not defined/i.test(message)) return 'O CLI instalado recusou um parâmetro da revisão.';
  if (/invalid.*settings|settings.*(?:invalid|parse error|validation failed)/i.test(message)) return 'O CLI recusou as configurações usadas na revisão.';
  return 'O provedor falhou durante a revisão. O erro técnico está no canal de saída Apotheosys.';
}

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

async function runGate(ask, exes, text, recent, engines, timeoutMs, controller = new AbortController(), options = {}) {
  const pendingClarification = !!recent?.at(-1)?.gateClarification;
  const safeDirectAnswer = !options.hasAttachments && !dependsOnProject(text) && !requestsDiscovery(text);
  const newQuestion = pendingClarification && safeDirectAnswer && canStartNewQuestion(text);
  const mustResolve = !newQuestion && needsResolution(text, recent);
  // dúvida geral começa só com a última troca; continuação começa com as mensagens recentes
  const history = initialHistory(recent, mustResolve ? undefined : 2);
  // a porta não vê anexos nem o projeto: uma resposta direta só vale para pergunta autossuficiente
  const canAnswer = safeDirectAnswer && !mustResolve && (!pendingClarification || newQuestion);
  const projectHints = new Set();
  const searched = new Set();
  let lookups = 0;
  let lookupNote = '';
  let retried = false;

  const contextualHandoff = (reason, engine = null) => {
    const clues = historyText(history, true);
    const prompt = [
      text,
      'Retome este pedido com as pistas confirmadas abaixo. Identifique a referência e verifique os detalhes que faltam no histórico ou no projeto, dentro das permissões do chat.',
      clues,
      [...projectHints].join('\n'),
    ].filter(Boolean).join('\n\n');
    return { route: 'melhorar', prompt, engine, reason, lookups };
  };

  const review = async () => {
    for (let pass = 0; pass <= MAX_LOOKUPS; pass++) {
      if (controller.signal.aborted) throw new Error('triagem cancelada');
      const canLookUp = pass < MAX_LOOKUPS && (history.selected.length < history.records.length || !!options.lookupProjects);
      const result = parseGate(await ask(gatePrompt(text, recent, engines, {
        ...options, mustResolve, context: historyText(history), projectHints: [...projectHints],
        lookupNote, canLookUp,
      }), { ...exes, signal: controller.signal }), engines);
      const questionReason = result.route === 'perguntar' ? investigationReason(text, recent, result.answer, options) : '';
      if (controller.signal.aborted) throw new Error('triagem cancelada');
      const validRewrite = result.route === 'melhorar' && result.prompt !== String(text || '').trim() &&
        !result.prompt.startsWith('/') && forcedEngine(result.prompt) === forcedEngine(text);
      const retryRewrite = mustResolve && !retried && !validRewrite;
      if ((pass < MAX_LOOKUPS && retryRewrite) || (canLookUp && result.route === CONTEXT_ROUTE)) {
        if (retryRewrite && result.route !== CONTEXT_ROUTE) retried = true;
        const query = result.query || '';
        const added = expandHistory(history, query);
        const before = projectHints.size;
        const projectQuery = query || (retryRewrite ? historyText(history, true) : '');
        if (projectQuery && options.lookupProjects && !searched.has(projectQuery)) {
          searched.add(projectQuery);
          const hints = await options.lookupProjects(projectQuery, controller.signal) || [];
          if (controller.signal.aborted) throw new Error('triagem cancelada');
          for (const hint of hints.slice(0, 2)) {
            if (projectHints.size < 3 && typeof hint === 'string') projectHints.add(clip(hint, 360));
          }
        }
        if (added || projectHints.size > before) {
          lookups++;
          options.onContext?.(lookups);
        }
        lookupNote = added || projectHints.size > before
          ? 'Há novos trechos disponíveis. Combine as pistas confirmadas em uma solicitação pronta para o orquestrador.'
          : 'A busca limitada não encontrou novos trechos. Use as pistas já disponíveis e diga o que falta investigar.';
        continue;
      }
      if (mustResolve && !validRewrite) {
        return contextualHandoff('A porta reuniu o pedido e as referências recentes para a investigação.', result.engine);
      }
      if (questionReason) return { route: 'orquestrar', answer: '', engine: null, reason: questionReason, ...(lookups ? { lookups } : {}) };
      if (result.route === 'responder' && !canAnswer) {
        return { route: 'orquestrar', answer: '', engine: result.engine, reason: 'A pergunta depende do projeto, de um anexo ou da conversa. O orquestrador vai responder com evidências.', ...(lookups ? { lookups } : {}) };
      }
      if (result.route === CONTEXT_ROUTE) return { route: 'orquestrar', answer: '', engine: null, ...(lookups ? { lookups } : {}) };
      return lookups ? { ...result, lookups } : result;
    }
  };
  try {
    return await withTimeout(Promise.resolve().then(review), timeoutMs || TIMEOUT_MS, controller);
  } catch (error) {
    if (mustResolve && (!controller.signal.aborted || /^a porta demorou/.test(error.message))) {
      return { ...contextualHandoff('A IDE reuniu as referências recentes para o orquestrador.'), reviewFailure: error };
    }
    throw error;
  }
}

// O que o orquestrador precisa saber da troca que a porta respondeu sem ele.
function pendingNote(list) {
  if (!list || !list.length) return '';
  const lines = list.map((x) => `Usuário: ${clip(x.user, 400)}\nResposta da porta de entrada: ${clip(x.answer, 800)}`).join('\n');
  return `[Apotheosys: a porta de entrada (um modelo mais barato) respondeu estas trocas por você, e elas fazem parte da conversa:\n${lines}]`;
}

const HINT_SUBIR = '[Apotheosys: a porta de entrada achou este pedido pequeno e claro. Faça direto, sem plano e sem criar agentes. Se na verdade for maior do que parece, trate como de costume.]';
const HINT_INVESTIGAR = '[Apotheosys: comece pelas referências que a porta reuniu. Investigue primeiro com as ferramentas autorizadas. Use o histórico disponível e o projeto aberto para localizar arquivos, testes e ferramentas mencionados. Procure evidências antes de pedir caminhos, comandos ou informações que a IDE pode descobrir. Em caso de ambiguidade, faça o levantamento em leitura e pergunte somente pela decisão que ainda impedir o avanço. As perguntas anteriores da porta são hipóteses, não requisitos confirmados.]';

module.exports = { TIMEOUT_MS, withTimeout, reviewFailureReason, autoEffort, parseModel, shouldGate, gatePrompt, parseGate, runGate, pendingNote, clarificationContext, requestsDiscovery, dependsOnProject, HINT_SUBIR, HINT_INVESTIGAR, ROUTES };
