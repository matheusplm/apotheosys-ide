'use strict';
// Estado único de trabalho de todas as conversas da janela, para a barra de status e os avisos.
//   working: alguma conversa trabalhando (inclui fila e agentes em segundo plano)
//   waiting: alguma conversa parada esperando o usuário (permissão)
//   done:    tudo parado depois de trabalhar
//   idle:    nada aconteceu ainda

function workState(chats) {
  const list = Array.isArray(chats) ? chats : [];
  const waiting = list.filter((c) => c.waiting).length;
  const working = list.filter((c) => c.working).length;
  if (waiting) return { state: 'waiting', count: waiting };
  if (working) return { state: 'working', count: working };
  return { state: 'idle', count: 0 };
}

function statusText(st, sinceMs, now) {
  const mins = sinceMs ? Math.max(0, Math.floor((now - sinceMs) / 60000)) : 0;
  const took = mins ? ` · ${mins} min` : '';
  if (st.state === 'waiting')
    return { text: `$(bell-dot) Apotheosys: esperando você`, tooltip: st.count > 1 ? `${st.count} conversas esperam sua resposta` : 'Uma permissão espera sua resposta. Clique para abrir o chat.' };
  if (st.state === 'working')
    return { text: `$(sync~spin) Apotheosys: trabalhando${took}`, tooltip: st.count > 1 ? `${st.count} conversas trabalhando` : 'A IA está trabalhando. Clique para abrir o chat.' };
  if (st.state === 'done') return { text: '$(check) Apotheosys: pronto', tooltip: 'A IA terminou. Clique para ver a resposta.' };
  return null;
}

// Aviso do sistema: só quando a janela está sem foco e algo mudou de verdade.
function notice(prev, next, focused) {
  if (focused || !prev || prev === next) return null;
  if (next === 'waiting') return 'A IA está esperando sua permissão.';
  if (prev === 'working' && next === 'idle') return 'A IA terminou.';
  return null;
}

module.exports = { workState, statusText, notice };
