'use strict';

// exec has no interactive approval UI. Override saved thread settings on resume too.
// Automatic review keeps workspace isolation and can deny unsafe requests.
function policyArgs(mode, sandbox) {
  if (sandbox === 'full') return ['--dangerously-bypass-approvals-and-sandbox'];
  const review = mode === 'auto' && sandbox === 'workspace-write';
  return ['-c', `sandbox_mode=${JSON.stringify(sandbox)}`, '-c', `approval_policy=${JSON.stringify(review ? 'on-request' : 'never')}`,
    ...(review ? ['-c', 'approvals_reviewer="auto_review"'] : [])];
}

function failureHint(value) {
  const text = String(value || '');
  if (/approval request failed|client approval request failed|runs non-interactively|human for approval/i.test(text))
    return 'Falha de aprovação do Codex em execução não interativa. Confira a política de acesso; a sessão não precisa de novo login por este erro.';
  if (/not logged in|authentication required|please (log|sign) in|please log out and sign in|invalid authentication|refresh token.*(expired|invalid)|401 unauthorized/i.test(text))
    return 'O login do Codex precisa ser renovado no ambiente em que a extensão está rodando (WSL ou Windows). Conecte o GPT no Apotheosys.';
  if (/3221225786|0xc000013a/i.test(text)) return 'O processo Windows foi interrompido (0xC000013A). Confira cancelamento e o ambiente de execução; isto não comprova falha de login.';
  return '';
}

module.exports = { policyArgs, failureHint };
