import { appendFileSync, readFileSync } from 'node:fs';
import telemetry from '../../lib/codex-agents.js';

export const TURN_BUDGET_CODE = 'APO_TURN_BUDGET';

export function openTurnBudget(contextFile = process.env.APO_CONTEXT_FILE) {
  if (!contextFile) return null;
  let budget;
  try { budget = JSON.parse(readFileSync(contextFile, 'utf8')).budget; } catch { return null; }
  if (!budget?.id || !Number.isFinite(budget.limit) || budget.limit <= 0) return null;
  const file = `${contextFile}.budget`;
  const tail = new telemetry.JsonlTail();
  tail.offset = Math.max(0, Number(budget.offset) || 0);
  let used = 0;

  return {
    reason: `As frentes delegadas atingiram o orçamento deste turno (${budget.limit.toLocaleString('pt-BR')} tokens processados). Os arquivos salvos foram preservados. Consolide o que já foi entregue e indique as pendências.`,
    add(tokens) {
      if (tokens > 0 && Number.isFinite(tokens)) {
        try { appendFileSync(file, JSON.stringify({ id: budget.id, tokens }) + '\n', { mode: 0o600 }); } catch {}
      }
    },
    exhausted() {
      if (used < budget.limit) {
        tail.read(file, event => {
          if (event?.id === budget.id && Number.isFinite(event.tokens) && event.tokens > 0) used += event.tokens;
        });
      }
      return used >= budget.limit;
    },
  };
}
