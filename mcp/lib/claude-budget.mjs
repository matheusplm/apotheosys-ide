const MAX_LINE = 4 * 1024 * 1024;

export const CLAUDE_AGENT_STEPS = 60;
export const CLAUDE_AGENT_CONTEXT = 120000;

export function claudeAgentBudget(env = process.env) {
  return {
    maxSteps: Number(env.APO_AGENT_STEPS ?? CLAUDE_AGENT_STEPS),
    maxContext: Number(env.APO_AGENT_CTX ?? CLAUDE_AGENT_CONTEXT),
    steps: 0,
    tools: new Set(),
  };
}

const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const tokensOf = usage => TOKEN_FIELDS.reduce((count, field) => count + (Number(usage?.[field]) || 0), 0);

export function watchClaudeAgent(budget, onQuota, onTokens) {
  let pending = '';
  let skipping = false;
  let lastText = '';
  const messages = new Map();

  function onData(chunk, stop) {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop();
    if (skipping && lines.length) {
      lines.shift();
      skipping = false;
    }
    if (pending.length > MAX_LINE) {
      pending = '';
      skipping = true;
    }
    for (const line of lines) {
      if (line.length > MAX_LINE) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event?.type === 'rate_limit_event' && onQuota(event)) return;
      if (event?.type !== 'assistant' || !event.message) continue;
      const message = event.message;
      const usage = message.usage;
      const context = usage ? (usage.input_tokens || 0) + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0) : 0;
      if (usage) {
        const id = message.id || Symbol();
        const previous = messages.get(id);
        if (tokensOf(usage) >= tokensOf(previous)) {
          messages.set(id, usage);
          onTokens?.(tokensOf(usage) - tokensOf(previous));
        }
      }
      let usingTools = false;
      for (const block of message.content || []) {
        if (block.type === 'text' && !event.parent_tool_use_id && block.text?.trim()) lastText = block.text.trim().slice(-2400);
        if (block.type !== 'tool_use') continue;
        usingTools = true;
        if (block.id && budget.tools.has(block.id)) continue;
        if (block.id) budget.tools.add(block.id);
        budget.steps++;
      }
      const contextLimit = usingTools && budget.maxContext > 0 && context >= budget.maxContext;
      const stepLimit = budget.maxSteps > 0 && budget.steps >= budget.maxSteps;
      if (!contextLimit && !stepLimit) continue;
      stop(contextLimit ? `${context.toLocaleString('pt-BR')} tokens de contexto (limite ${budget.maxContext.toLocaleString('pt-BR')})` :
        `${budget.steps} chamadas de ferramenta (limite ${budget.maxSteps})`);
      return;
    }
  }

  function partialUsage() {
    const totals = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    for (const usage of messages.values()) {
      for (const key of Object.keys(totals)) totals[key] += Number(usage[key]) || 0;
    }
    return totals;
  }

  return { onData, partialUsage, lastText: () => lastText };
}
