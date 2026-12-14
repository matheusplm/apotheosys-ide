const MAX_DEPTH = 3;
const MAX_BRANCHES = 3;
const MAX_NODES = 12;
const NODE_MS = 3 * 60 * 1000;
const MAX_REPORT = 6000;

export const TREE_PARAM = {
  frentes: {
    type: 'array', minItems: 2, maxItems: MAX_BRANCHES,
    description: 'Frentes independentes de leitura para a árvore. A ponte executa, divide escopos grandes e devolve um relatório consolidado. Use com mode plan.',
    items: {
      type: 'object',
      properties: {
        titulo: { type: 'string', description: 'Nome curto da frente.' },
        escopo: { type: 'string', description: 'Pasta ou arquivo relativo ao cwd. Use escopos distintos, por exemplo assets, tools e lib/l10n.' },
        objetivo: { type: 'string', description: 'Resultado a verificar e critério de pronto para esta frente.' },
      },
      required: ['titulo', 'escopo', 'objetivo'],
    },
  },
};

const within = (scope, parent) => scope === parent || scope.startsWith(parent + '/');
const clip = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';

function normalizeBranches(list, parent) {
  if (!Array.isArray(list) || list.length < 2 || list.length > MAX_BRANCHES) throw new Error('Envie 2 ou 3 frentes independentes.');
  const branches = [];
  for (const item of list) {
    const title = clip(item?.titulo, 100);
    const goal = clip(item?.objetivo, 2000);
    const scope = typeof item?.escopo === 'string' ? item.escopo.trim().replace(/\\/g, '/').replace(/\/+$/, '') : '';
    const key = scope.toLowerCase();
    if (!title || !goal || !scope || scope.length > 240 || /[:*?"<>|\x00-\x1f]/.test(scope) || scope.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Cada frente precisa de título, objetivo e um caminho relativo e concreto.');
    }
    if (parent && (key === parent.key || !within(key, parent.key))) throw new Error('A subdivisão precisa ficar em um escopo menor dentro da frente original.');
    if (branches.some(branch => within(key, branch.key) || within(branch.key, key))) throw new Error('As frentes da mesma divisão precisam ter escopos sem sobreposição.');
    branches.push({ title, goal, scope, key });
  }
  return branches;
}

function parsedReport(raw) {
  const content = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    const value = JSON.parse(content);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  return { resultado: content };
}

function branchPrompt(branch, canSplit, confirmed) {
  return [
    `Frente: ${branch.title}\nEscopo: ${branch.scope}\nCritério de pronto: ${branch.goal}`,
    confirmed && `O agente pai já confirmou: ${confirmed}`,
    'Concentre a leitura no escopo acima. Liste ou busque antes de abrir arquivos. Para imagens, áudio e outros binários, comece por nomes, referências e metadados. Abra só itens necessários para confirmar um achado. Evite repetir verificações que já concluiu.',
    canSplit
      ? 'Faça um inventário inicial. Se identificar duas ou três partes grandes, independentes e disjuntas, responda já com o que confirmou e proponha as frentes, cada uma com titulo, escopo (caminho relativo ao projeto) e objetivo específico. A ponte executará a divisão. Para uma tarefa pequena, conclua diretamente.'
      : 'Conclua a parte delimitada e informe pendências específicas se o escopo continuar grande.',
    'Devolva somente JSON com resultado (achados com evidências em até 420 caracteres), pendencias (até 250 caracteres) e frentes (lista vazia ou a divisão proposta, objetivos de até 200 caracteres cada).',
  ].filter(Boolean).join('\n\n');
}

export async function runDelegationTree({ args, ctx, rootId, deadline, runNode, onState }) {
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error('Informe o objetivo geral da árvore.');
  if (args.mode && args.mode !== 'plan') throw new Error('A árvore trabalha em modo plan. Delegue edições isoladamente com os resultados da árvore.');
  const roots = normalizeBranches(args.frentes);
  let reserved = roots.length;
  const results = [];
  const report = (node, status, result) => onState({ ...node, status, result });

  async function visit(branch, parentId, depth, position, confirmed = '') {
    const id = `${rootId}/${position}`;
    const node = { id, parentId, title: branch.title, scope: branch.scope, started: Date.now(), deadlineAt: deadline, position };
    let outcome = 'failed';
    let summary = '';
    let pending = '';
    let quota;
    let heartbeat;
    const childCtx = Object.create(ctx);
    try {
      if (ctx.cancelled) return;
      childCtx.treeWorker = true;
      childCtx.onStart = () => {
        node.started = Date.now();
        if (node.started >= deadline) throw new Error('O prazo da árvore terminou.');
        childCtx.delegationDeadline = node.deadlineAt = Math.min(deadline, node.started + NODE_MS);
        report(node, 'in_progress');
        heartbeat = setInterval(() => report(node, 'in_progress'), 20000);
        heartbeat.unref?.();
      };
      childCtx.progress = message => report(node, 'in_progress', clip(message, 180));
      const canSplit = depth < MAX_DEPTH && reserved + 2 <= MAX_NODES;
      const result = await runNode({
        cwd: args.cwd, model: args.model, effort: args.effort, peso: args.peso,
        timeout_seconds: NODE_MS / 1000,
        mode: 'plan', prompt: branchPrompt(branch, canSplit, confirmed), com_contexto: false,
        nova_conversa: true, escalar: false,
      }, childCtx);
      if (ctx.cancelled) return;
      const raw = (result?.content || []).filter(item => item.type === 'text').map(item => item.text).join('\n');
      if (result?.isError || !raw) {
        quota = result?._meta?.apotheosysQuota;
        if (heartbeat && /^Tempo esgotado/i.test(raw)) {
          const seconds = Math.ceil((node.deadlineAt - node.started) / 1000);
          throw new Error(`A frente atingiu o prazo de leitura de ${seconds}s.`);
        }
        throw new Error(clip(raw, 1100) || 'A frente terminou sem relatório.');
      }
      const parsed = parsedReport(raw);
      summary = clip(parsed.resultado, 420);
      pending = clip(parsed.pendencias, 250);
      outcome = 'completed';
      if (parsed.frentes != null && (!Array.isArray(parsed.frentes) || parsed.frentes.length)) {
        try {
          const children = normalizeBranches(parsed.frentes, branch);
          if (!canSplit || reserved + children.length > MAX_NODES) throw new Error('A divisão atingiu o limite da árvore.');
          reserved += children.length;
          node.deadlineAt = deadline;
          report(node, 'in_progress', `aguardando ${children.length} frentes filhas`);
          await Promise.all(children.map((child, i) => visit(child, id, depth + 1, `${position}.${i + 1}`, summary)));
        } catch (error) {
          pending = [pending, clip(error.message, 170)].filter(Boolean).join(' ').slice(0, 250);
        }
      }
      if (!summary && !pending && !parsed.frentes?.length) throw new Error('A frente terminou sem achados nem critério verificado.');
    } catch (error) {
      outcome = 'failed';
      pending = clip(error.message, 250);
    } finally {
      clearInterval(heartbeat);
      node.workerStarted = !!childCtx.workerStarted;
      if (ctx.cancelled) outcome = 'cancelled';
      const result = [summary, pending && `Pendente: ${pending}`].filter(Boolean).join(' · ');
      results.push({ ...node, outcome, result, pending, quota });
      report(node, outcome, result);
    }
  }

  await Promise.all(roots.map((branch, i) => visit(branch, rootId, 1, String(i + 1))));
  if (ctx.cancelled) return { report: 'Árvore cancelada.', failed: true };
  results.sort((a, b) => a.position.localeCompare(b.position, 'en', { numeric: true }));
  const failures = results.filter(node => node.outcome === 'failed');
  const incomplete = results.filter(node => node.outcome === 'completed' && node.pending).length;
  const header = `Árvore de agentes · ${results.length} frentes · ${failures.length} com falha · ${incomplete} com pendências`;
  const labels = results.map(node => `${node.position} ${node.title} (${clip(node.scope, 100)}) · ${node.outcome === 'failed' ? 'falhou' : node.pending ? 'parcial' : 'concluída'}`);
  const perResult = Math.floor((MAX_REPORT - header.length - labels.reduce((total, label) => total + label.length + 4, 0)) / results.length);
  const reportText = [header, ...results.map((node, i) => {
    if (!node.result) return labels[i];
    const details = node.result.length > perResult && node.pending && node.outcome === 'completed'
      ? `${clip(node.result, Math.max(0, perResult - 130))}… · Pendente: ${clip(node.pending, 114)}`
      : node.result;
    return `${labels[i]} · ${details.length > perResult ? clip(details, perResult - 1) + '…' : details}`;
  })].join('\n');
  return {
    report: reportText,
    failed: failures.length === results.length,
    quota: failures.length === results.length ? failures.find(node => node.quota)?.quota : undefined,
  };
}
