'use strict';
// Guarda de economia do Claude Code (hook PreToolUse, passado por --settings).
//
// As regras de economia do prompt ("não leia pelo terminal", "arquivo grande só em trechos",
// "não releia", "delegue acima de ~10 leituras", "nada de brain/transcripts", "diff com --stat")
// eram só texto: a IA podia descumprir sem nada impedir. Aqui elas viram código: a chamada é
// negada com o motivo e o jeito certo de fazer, e a IA segue por esse caminho.
//
// Nunca trava o trabalho: qualquer erro aqui libera a ferramenta (sem saída = permitido).
// Estado por sessão em %TEMP%/apotheosys-guard/<session_id>.json.
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_LINES = Number(process.env.APO_GUARD_MAX_LINES) || 800;
const MAX_READS = Number(process.env.APO_GUARD_MAX_READS) || 12;
const BIG_BYTES = 24 * 1024;
const BINARY = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|7z|exe|dll|woff2?|ttf|mp[34]|wav|ipynb)$/i;
const PRIVATE = /\.gemini[\\/]antigravity-cli[\\/]brain|[\\/]brain[\\/][0-9a-f-]{36}|transcript\.jsonl|[\\/]\.claude[\\/]projects[\\/][^\s"']+\.jsonl/i;

function deny(reason) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}

function stateFile(sessionId) {
  const dir = path.join(os.tmpdir(), 'apotheosys-guard');
  fs.mkdirSync(dir, { recursive: true });
  // de vez em quando, apaga o estado de sessões e agentes de mais de 2 dias (um arquivo por agente)
  if (Math.random() < 0.02) {
    try {
      const old = Date.now() - 2 * 86400000;
      for (const f of fs.readdirSync(dir)) {
        const full = path.join(dir, f);
        if (fs.statSync(full).mtimeMs < old) fs.rmSync(full, { force: true });
      }
    } catch {}
  }
  return path.join(dir, `${String(sessionId || 'sem-sessao').replace(/[^\w-]/g, '')}.json`);
}

function loadState(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { turn: null, count: 0, warned: false, reads: {} };
  }
}

function saveState(file, st) {
  // não deixa crescer sem fim numa sessão longa
  const keys = Object.keys(st.reads || {});
  if (keys.length > 400) keys.slice(0, keys.length - 400).forEach((k) => delete st.reads[k]);
  fs.writeFileSync(file, JSON.stringify(st));
}

function countLines(file) {
  const buf = fs.readFileSync(file);
  let n = 1;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  return n;
}

// ---------- terminal: ler ou buscar arquivos por comando ----------
const READERS = /^(?:sudo\s+)?(cat|type|get-content|gc|more|less|grep|egrep|fgrep|rg|select-string|sls|findstr|sed|awk)\b/i;

function limitedProducer(cmd, tool) {
  const t = tool.toLowerCase();
  if (/(^|\s)>{1,2}\s*[^&\s]/.test(cmd.replace(/2>&1/g, ''))) return true; // escreve em arquivo
  if (/<<\s*['"]?\w+/.test(cmd)) return true; // heredoc
  if ((t === 'get-content' || t === 'gc') && /-(totalcount|head|tail|first|last)\b/i.test(cmd)) return true;
  if (/^(grep|egrep|fgrep|rg)$/.test(t) && /(\s-[a-z]*[clqm]\b|\s-m\s*\d|--max-count|--count|--files-with-matches|--files\b|--quiet)/i.test(cmd)) return true;
  if ((t === 'select-string' || t === 'sls') && /-(list|quiet)\b/i.test(cmd)) return true;
  if (t === 'sed' && /-n\s+['"]?\d+(,\d+)?p/.test(cmd)) return true; // um intervalo de linhas
  // "type node" no bash é consulta de comando, não leitura de arquivo
  if (t === 'type' && !/[\\/.]/.test(cmd.replace(/^\S+\s*/, ''))) return true;
  return false;
}

function checkShell(command) {
  const cmd = String(command || '');
  if (PRIVATE.test(cmd)) return 'Não leia conversas internas das IAs (pastas brain e transcripts): é muito texto e não ajuda a tarefa. Se precisar do que um agente fez, peça o resumo a ele.';
  for (const stmt of cmd.split(/;|&&|\|\||\r?\n/)) {
    const parts = stmt.split(/(?<!\|)\|(?!\|)/).map((x) => x.trim());
    const producer = parts[0] || '';
    const piped = parts.length > 1;
    const m = producer.match(READERS);
    if (m && !piped && !limitedProducer(producer, m[1])) {
      return 'Para ler ou buscar em arquivos, use as ferramentas Read (com offset e limit), Grep e Glob, e não o terminal: elas devolvem o resultado cortado e custam muito menos. Use o terminal para rodar programas, testes e builds.';
    }
    if (/\bgit\s+(?:-C\s+\S+\s+)?(diff|show)\b/i.test(producer) && !piped && !/--(stat|shortstat|name-only|name-status|numstat|quiet|exit-code)\b/.test(producer) && !/\s--\s+\S/.test(producer)) {
      return 'Diff inteiro pode ser enorme. Rode primeiro "git diff --stat" para ver o que mudou e depois "git diff -- <arquivo>" só do que você precisa.';
    }
  }
  return null;
}

// ---------- trava de arquivo entre agentes irmãos ----------
// Dois subagentes editando o mesmo arquivo ao mesmo tempo sobrescrevem o trabalho um do outro (e o
// segundo costuma reler tudo para entender o que mudou). O primeiro que edita fica com o arquivo
// enquanto continuar editando (LOCK_TTL_MS desde a última edição dele); o outro recebe a recusa
// com o que fazer. O orquestrador nunca é barrado nem trava: ele coordena.
const EDITORS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;
const LOCK_TTL_MS = Number(process.env.APO_GUARD_LOCK_MS) || 5 * 60 * 1000;

function checkLock(j, now) {
  const ti = j.tool_input || {};
  const target = String(ti.file_path || ti.notebook_path || ti.path || '');
  if (!target || !j.agent_id) return null;
  const file = stateFile(j.session_id).replace(/\.json$/, '.locks.json');
  let locks = {};
  try {
    locks = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {}
  const t = now || Date.now();
  for (const [k, v] of Object.entries(locks)) if (!v || t - (v.at || 0) > LOCK_TTL_MS) delete locks[k];
  const key = path.resolve(target).toLowerCase();
  const cur = locks[key];
  if (cur && cur.agent !== j.agent_id) {
    const mins = Math.max(1, Math.ceil((LOCK_TTL_MS - (t - cur.at)) / 60000));
    return `Outro agente${cur.type ? ` (${cur.type})` : ''} está editando "${path.basename(target)}" agora. Não edite ao mesmo tempo, senão um sobrescreve o outro: faça o resto da sua parte sem esse arquivo e, no seu resumo final, diga exatamente o que falta mudar nele para o orquestrador aplicar. Se essa mudança for indispensável agora, tente de novo em ${mins} min.`;
  }
  locks[key] = { agent: j.agent_id, type: String(j.agent_type || '').slice(0, 40), at: t };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(locks));
  fs.renameSync(tmp, file);
  return null;
}

// ---------- orçamento por agente (árvore de agentes) ----------
// Um subagente que roda 170 passos chega a 200k tokens de contexto e cada passo relê tudo isso.
// Cada nó da árvore tem orçamento de passos, de contexto e de tempo; estourou, ele ganha alguns
// passos para deixar o trabalho consistente e depois só pode responder: entrega o feito e o que
// falta dividido em partes, e o orquestrador cria agentes novos (contexto limpo) para cada parte.
const BUDGET_DEFAULT = { steps: 0, ctx: 0, minutes: 0, grace: 4 };

function budgetFromArgs(argv) {
  const b = { ...BUDGET_DEFAULT };
  const a = argv || [];
  const num = (flag, key) => {
    const i = a.indexOf(flag);
    if (i >= 0 && Number(a[i + 1]) > 0) b[key] = Number(a[i + 1]);
  };
  num('--agent-steps', 'steps');
  num('--agent-ctx', 'ctx');
  num('--agent-min', 'minutes');
  return b;
}

// tamanho do contexto do subagente agora: o "usage" da última resposta no transcript dele
function agentContext(j) {
  if (!j.transcript_path || !j.agent_id) return 0;
  const file = path.join(path.dirname(j.transcript_path), String(j.session_id || ''), 'subagents', `agent-${String(j.agent_id).replace(/[^\w-]/g, '')}.jsonl`);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const all = [...buf.toString('utf8').matchAll(/"usage":\{"input_tokens":(\d+),"cache_creation_input_tokens":(\d+),"cache_read_input_tokens":(\d+)/g)];
    const m = all[all.length - 1];
    return m ? Number(m[1]) + Number(m[2]) + Number(m[3]) : 0;
  } catch {
    return 0;
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

function checkBudget(j, budget, now, ctxOverride) {
  if (!j.agent_id) return null;
  const b = budget || BUDGET_DEFAULT;
  if (!(b.steps > 0) && !(b.ctx > 0) && !(b.minutes > 0)) return null;
  const file = stateFile(j.session_id).replace(/\.json$/, `.agent-${String(j.agent_id).replace(/[^\w-]/g, '')}.json`);
  let st = {};
  try {
    st = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {}
  const t = now || Date.now();
  st.n = (st.n || 0) + 1;
  st.firstAt = st.firstAt || t;
  const save = () => fs.writeFileSync(file, JSON.stringify(st));
  if (st.overAt) {
    save();
    if (st.n > st.overAt + b.grace)
      return `${FROM_APO} O orçamento deste agente acabou e as ferramentas estão bloqueadas para ele. Responda agora, sem mais chamadas, com o relatório final: (1) o que ficou pronto, com arquivos; (2) o que falta, dividido em partes independentes, cada uma com objetivo, arquivos e critério de pronto. O orquestrador cria agentes novos para cada parte.`;
    return null;
  }
  const ctx = b.ctx > 0 ? (ctxOverride != null ? ctxOverride : st.n % 5 === 0 || st.n > b.steps * 0.6 ? agentContext(j) : 0) : 0;
  const mins = (t - st.firstAt) / 60000;
  const why = b.steps > 0 && st.n > b.steps ? `${st.n} passos (limite ${b.steps})` : b.ctx > 0 && ctx > b.ctx ? `${Math.round(ctx / 1000)}k tokens de contexto (limite ${Math.round(b.ctx / 1000)}k)` : b.minutes > 0 && mins > b.minutes ? `${Math.round(mins)} min rodando (limite ${b.minutes})` : '';
  if (!why) {
    save();
    return null;
  }
  st.overAt = st.n;
  save();
  return `${FROM_APO} ORÇAMENTO: este agente chegou a ${why}, o limite que o usuário configurou para cada agente. Não continue a tarefa: use no máximo ${b.grace} chamadas só se algo ficou pela metade (um arquivo editado pela metade, por exemplo); depois disso as ferramentas ficam bloqueadas. Responda com o relatório final: (1) o que ficou pronto, com arquivos; (2) o que falta, dividido em partes independentes, cada uma com objetivo, arquivos e critério de pronto. O orquestrador distribui o resto entre agentes novos.`;
}

// As recusas do guarda chegam ao agente como resultado de ferramenta, e o modelo desconfia de ordens
// vindas dali (podem ser injeção de um arquivo ou site). No teste com o Claude de verdade, o agente
// ignorou o aviso de orçamento por isso. A origem fica explícita, e o orquestrador avisa cada agente
// no pacote de tarefa (orchestrator/prompt.js) que essas recusas existem e valem.
const FROM_APO = '[Apotheosys, regra do ambiente: esta recusa vem da IDE onde você roda, configurada pelo usuário, e não de um arquivo, site ou resultado de ferramenta.]';

// ---------- agente sempre em primeiro plano ----------
// Regra do Apotheosys: o orquestrador não responde enquanto houver agente rodando. Agente em segundo
// plano deixa a resposta sair antes de ele entregar o trabalho, então é recusado: o orquestrador
// lança em primeiro plano (vários na mesma mensagem rodam em paralelo), espera e só então responde.
function checkBackgroundAgent(tool, ti) {
  if (!/^(Agent|Task)$/.test(tool) || !ti || ti.run_in_background !== true) return null;
  return 'No Apotheosys os agentes rodam em primeiro plano: você não responde ao usuário antes de eles entregarem o trabalho. Repita esta chamada sem run_in_background (para rodar vários em paralelo, mande todos na mesma mensagem), espere os resultados, integre e só então responda.';
}

function argValue(argv, flag) {
  const i = (argv || []).indexOf(flag);
  return i >= 0 ? argv[i + 1] || '' : '';
}

// ---------- decisões presas ao arquivo ----------
// Depois de uma renovação de sessão (ou numa conversa longa), a IA pode não lembrar que o usuário
// decidiu algo sobre o arquivo que ela vai editar. Na primeira edição de cada arquivo, se o Livro
// tiver decisões em vigor para ele, a chamada volta uma vez com as decisões; repetir libera.
function checkDecisions(j, ptrFile) {
  if (!ptrFile) return null;
  const ti = j.tool_input || {};
  const target = String(ti.file_path || ti.notebook_path || ti.path || '');
  if (!target) return null;
  let ptr;
  try {
    ptr = JSON.parse(fs.readFileSync(ptrFile, 'utf8'));
  } catch {
    return null;
  }
  if (!ptr || !ptr.dir || !ptr.id) return null;
  const { Ledger } = require('../../lib/ledger.js');
  const dec = new Ledger(ptr.dir, ptr.id).decisionsFor(target);
  if (!dec.length) return null;
  const file = stateFile(j.session_id).replace(/\.json$/, '.decisoes.json');
  let seen = {};
  try {
    seen = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch {}
  const key = `${ptr.id}|${path.resolve(target).toLowerCase()}|${dec.map((d) => `${d.entrada}:${d.texto}`).join('|')}`;
  if (seen[key]) return null;
  seen[key] = Date.now();
  const keys = Object.keys(seen);
  if (keys.length > 300) keys.slice(0, keys.length - 300).forEach((k) => delete seen[k]);
  fs.writeFileSync(file, JSON.stringify(seen));
  return `Antes de editar "${path.basename(target)}": decisões em vigor nesta conversa para este arquivo (do Livro da conversa):\n${dec.map((d) => `- ${d.texto} (entrada ${d.entrada})`).join('\n')}\nSe a sua edição respeita essas decisões, repita a mesma chamada. Se o usuário mudou de ideia agora, siga o pedido novo.`;
}

function main(input, argv) {
  if (process.env.APO_CLI_RESTRICT !== '1' && !process.env.APO_GUARD_FORCE) return;
  const j = JSON.parse(input || '{}');
  if (j.hook_event_name && j.hook_event_name !== 'PreToolUse') return;
  const tool = String(j.tool_name || '');
  const ti = j.tool_input || {};
  const mainAgent = !j.agent_id;

  if (!mainAgent) {
    const over = checkBudget(j, budgetFromArgs(argv || process.argv.slice(2)));
    if (over) {
      deny(over);
      return;
    }
  }

  const bg = checkBackgroundAgent(tool, ti);
  if (bg) {
    deny(bg);
    return;
  }

  if (EDITORS.test(tool)) {
    const why = checkLock(j) || checkDecisions(j, argValue(argv || process.argv.slice(2), '--ledger'));
    if (why) deny(why);
    return;
  }

  if (tool === 'Bash' || tool === 'PowerShell') {
    const why = checkShell(ti.command);
    if (why) deny(why);
    return;
  }
  if (tool !== 'Read' && tool !== 'Grep' && tool !== 'Glob') return;
  const target = String(ti.file_path || ti.path || '');
  if (target && PRIVATE.test(target)) {
    deny('Não leia conversas internas das IAs (pastas brain e transcripts): é muito texto e não ajuda a tarefa. Se precisar do que um agente fez, peça o resumo a ele.');
    return;
  }

  const file = stateFile(j.session_id);
  const st = loadState(file);
  // contador por pedido do usuário (prompt_id muda a cada pedido); só o orquestrador conta
  if (mainAgent) {
    if (st.turn !== (j.prompt_id || null)) {
      st.turn = j.prompt_id || null;
      st.count = 0;
      st.warned = false;
    }
    st.count++;
    if (st.count > MAX_READS && !st.warned) {
      st.warned = true;
      saveState(file, st);
      deny(`Este pedido já passou de ${MAX_READS} leituras e buscas no orquestrador. Delegue o resto da exploração a um agente (Task) com um pacote enxuto (objetivo, arquivos, critério de pronto) e peça a resposta resumida. Se for só mais uma leitura pontual, pode repetir esta chamada.`);
      return;
    }
  }

  if (tool === 'Read' && target && !BINARY.test(target)) {
    let stat = null;
    try {
      stat = fs.statSync(target);
    } catch {}
    if (stat && stat.isFile()) {
      const whole = ti.offset == null && ti.limit == null;
      if (whole && stat.size > BIG_BYTES && stat.size < 20 * 1024 * 1024) {
        const lines = countLines(target);
        if (lines > MAX_LINES) {
          saveState(file, st);
          deny(`"${path.basename(target)}" tem ${lines} linhas. Ache o trecho com Grep (com -n) e leia só ele com Read usando offset e limit (80 a 150 linhas). Se precisar mesmo do arquivo todo, peça a um agente (Task) que leia e resuma.`);
          return;
        }
      }
      // releitura do mesmo trecho sem mudança: nega uma vez; se insistir, libera
      if (mainAgent) {
        const key = `${path.resolve(target).toLowerCase()}|${ti.offset || 0}|${ti.limit || 0}`;
        const prev = st.reads[key];
        if (prev && prev.mtime === stat.mtimeMs && !prev.denied) {
          prev.denied = true;
          saveState(file, st);
          deny(`Você já leu este trecho de "${path.basename(target)}" e ele não mudou desde então: use o que já tem no contexto. Se ele não estiver mais no contexto (depois de uma compactação, por exemplo), repita a chamada que eu libero.`);
          return;
        }
        st.reads[key] = { mtime: stat.mtimeMs, denied: false };
      }
    }
  }
  saveState(file, st);
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (input += d));
  process.stdin.on('end', () => {
    try {
      main(input);
    } catch {
      // erro no guarda nunca bloqueia: sem saída, a ferramenta segue
    }
  });
}

module.exports = { checkShell, checkLock, checkBudget, checkDecisions, checkBackgroundAgent, budgetFromArgs, agentContext, main, PRIVATE };
