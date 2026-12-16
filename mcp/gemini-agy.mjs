import agyCli from '../lib/agy-args.js';
const { agyArgs } = agyCli;
import { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { randomUUID } from "node:crypto";
import modelPolicy from '../lib/model-policy.js';
import routing from '../engines/unified.js';
const { policy: modelLimits, catalog: modelCatalog } = modelPolicy.fromEnv();
const geminiCatalog = modelCatalog.filter(c => /^gemini:gemini/i.test(c.value));
const allowedTiers = routing.modelsFromChoices(modelPolicy.filterChoices(geminiCatalog, modelLimits, 'gemini')).agy;
import { serve, runChild, resolveCwd, safeOption, delegationTimeout, delegationTimeLeft, MAX_TIMEOUT_S, accessLevel, validAddDirs, proc, text, quotaError, conversationContext, executionEnvironment, CONTEXT_PARAM, ESCALATE_TAIL, ESCALATE_PARAM, escalationRequest, escalatedPrompt, prefixed, commitContext, capReply, recordUsage, contextWanted, CLI_RESTRICT } from "./lib/server.mjs";
import { TREE_PARAM } from './lib/delegation-tree.mjs';
import { WRITE_PARAM } from './lib/agent-writes.mjs';

const AGY =
  process.env.AGY_PATH ||
  (process.env.LOCALAPPDATA && existsSync(join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe")) ? join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe") : "agy");
const DEFAULT_TIMEOUT_S = delegationTimeout(process.env.AGY_TIMEOUT_S, 600);
const MAX_ARG = 4000;
const LIMIT = /usage limit|rate.?limit|limit (reached|exceeded)|reached your|hit your (usage |rate )?limit|quota (exceeded|exhausted|reached)|exceeded (your |the )?(current )?quota|(usage|credits?) exhausted|resource_exhausted|(status|http|error|code)\W{0,3}429|429 too many|too many requests|out of (credits|usage)/i;
// "auto" pula todas as permissões do agy (inclusive terminal), então só com acesso total:
// no acesso auto o Gemini não tem classificador de comandos como o Claude, e cai em accept-edits.
const ALLOWED_MODES = { plan: ["plan"], ask: ["plan"], edits: ["plan", "accept-edits"], auto: ["plan", "accept-edits"], full: ["plan", "accept-edits", "auto"] };
// o agy headless não consegue perguntar: nega a ferramenta e às vezes sai com código 0 e sem texto
const DENIED = /headless mode cannot prompt|cannot prompt for (the )?permission|required the \S+ permission|user-configured deny rule/i;
const MODE_UNAVAILABLE = /--mode (\S+) is not available/i;
const LIMIT_COOLDOWN_MS = Math.max(0, Number(process.env.AGY_LIMIT_COOLDOWN_S ?? 1800)) * 1000;
const USER_SETTINGS = join(homedir(), ".gemini", "antigravity-cli", "settings.json");
// Testado no agy 1.5.18 (headless):
// - "--mode plan" só prefixa "/plan" no pedido: é uma dica ao modelo e NÃO impede escrita;
// - permissions.deny é aplicado pelo próprio agy e vence o allow; a checagem write_file cobre edit_file;
// - a escrita já vale sem regra no cwd, nas pastas confiáveis e nas de --add-dir; fora delas o headless nega;
// - allow por pasta (dir/*, dir/**) não funciona, só caminho exato ou "*" (que liberaria o disco todo).
// - com --sandbox, comandos de terminal rodam sem gravar em lugar nenhum (nem no projeto), sem apagar e
//   sem rede (EPERM / fetch failed); a ferramenta de editar arquivo continua funcionando normalmente.
// Por isso: plan nega escrita; accept-edits escreve no projeto (--add-dir cwd); nos dois o terminal
// roda só dentro do sandbox (ler, git status/diff, checar sintaxe, linter). Sem sandbox
// (AGY_SANDBOX_COMMANDS=0) o terminal volta a ser negado.
const SANDBOX_COMMANDS = process.env.AGY_SANDBOX_COMMANDS !== "0";
const DENY_READONLY = SANDBOX_COMMANDS ? ["write_file(*)"] : ["write_file(*)", "command(*)"];
const DENY_EDITS = SANDBOX_COMMANDS ? [] : ["command(*)"];
const ALLOW_SANDBOXED = SANDBOX_COMMANDS ? ["command(*)"] : [];

let limitUntil = 0;
let limitDetail = "";

// Conversa reaproveitada (--conversation): chamadas seguidas do mesmo orquestrador continuam a mesma
// conversa do agy e leem o histórico do cache, em vez de abrir uma conversa nova a cada pedido.
// Testado no agy 1.5.18: --output-format json devolve conversation_id e a retomada usa cache_read_tokens.
const REUSE_IDLE_MS = Math.max(0, Number(process.env.AGY_REUSE_IDLE_S ?? 1800)) * 1000;
const REUSE_MAX_TURNS = Math.max(1, Number(process.env.AGY_REUSE_MAX_TURNS ?? 8));
const conversations = new Map();

function conversationKey(cwd, mode, model) {
  return [cwd, mode, model || ""].join("|");
}

function reusable(key, wantNew) {
  const c = conversations.get(key);
  if (wantNew || !c) return null;
  if (Date.now() - c.at > REUSE_IDLE_MS || c.turns >= REUSE_MAX_TURNS) {
    conversations.delete(key);
    return null;
  }
  return c;
}

// "leve": perguntas curtas, leitura e resumo vão para o modelo flash mais barato da conta.
// A lista vem de "agy models" uma vez por processo (os nomes mudam com o tempo, não dá para fixar).
let fastModelPromise = null;
function fastModel() {
  if (process.env.AGY_FAST_MODEL) return Promise.resolve(process.env.AGY_FAST_MODEL);
  if (!fastModelPromise) {
    fastModelPromise = runChild(AGY, ["models"], { cwd: tmpdir(), timeoutMs: 30000 })
      .then((r) => pickFastModel(r.out))
      .catch(() => null);
  }
  return fastModelPromise;
}

function pickFastModel(listing) {
  const ids = String(listing || "")
    .split(/\r?\n/)
    .map((l) => l.trim().split(/\s+/)[0])
    .filter((id) => /^[\w.-]+$/.test(id || ""));
  const flash = ids.filter((id) => /flash|lite/i.test(id));
  return flash.find((id) => /-low$/.test(id)) || flash.find((id) => /-medium$/.test(id)) || flash[0] || null;
}

function parseJsonResult(raw) {
  const s = String(raw || "").trim();
  const start = s.indexOf("{");
  if (start < 0) return null;
  try {
    const j = JSON.parse(s.slice(start));
    return j && typeof j === "object" && ("response" in j || "conversation_id" in j) ? j : null;
  } catch {
    return null;
  }
}

const TOOLS = [
  {
    name: "ask_gemini",
    background: true,
    description:
      "Envia um pedido ao Gemini (Antigravity CLI, conta Google AI Ultra do usuario) e devolve a resposta em texto. " +
      "Bom para propostas de design, layout, UI, paleta, componentes, segunda opiniao e leitura de muito conteudo. " +
      "Por padrao roda em modo 'plan': le os arquivos do 'cwd' mas nao edita. Os modos que editam so funcionam se o usuario liberou. " +
      "Se a resposta trouxer LIMITE, a cota do Gemini acabou: nao chame de novo, faca voce mesmo ou use outra IA.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "O pedido completo para o Gemini." },
        cwd: { type: "string", description: "Pasta do projeto que o Gemini pode ler (caminho absoluto)." },
        mode: { type: "string", enum: ["plan", "edit", "accept-edits", "auto"], description: "plan (padrao) so le. edit, accept-edits e auto editam, se o usuario liberou." },
        model: { type: "string", description: "Modelo opcional (veja 'agy models')." },
        effort: { type: "string", enum: modelPolicy.LEVELS, description: "Esforco de raciocinio opcional, conforme o catálogo e os limites configurados." },
        peso: {
          type: "string",
          enum: ["leve", "normal"],
          description: "leve: pergunta curta, leitura, busca ou resumo (usa o modelo flash, bem mais barato). normal: design, codigo, analise. Sem peso: leitura (mode plan) vai no leve e edicao no normal.",
        },
        nova_conversa: {
          type: "boolean",
          description: "Abre uma sessão nova por padrão. Use false somente para continuar a mesma frente com o histórico anterior.",
        },
        ...CONTEXT_PARAM,
        ...ESCALATE_PARAM,
        ...TREE_PARAM,
        ...WRITE_PARAM,
        timeout_seconds: { type: "number", description: `Limite em segundos. Padrão: ${DEFAULT_TIMEOUT_S}. Máximo: ${MAX_TIMEOUT_S}, sujeito ao orçamento do chat.` },
      },
      required: ["prompt"],
    },
  },
];

function limitMessage() {
  const until = new Date(limitUntil).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  return (
    `LIMITE: a cota do Gemini (agy) acabou${limitDetail ? ` (${limitDetail})` : ""}. ` +
    `NAO chame ask_gemini de novo nesta conversa (bloqueado ate ${until}): faca voce mesmo ou delegue para outra IA conectada.`
  );
}

function limitLine(s) {
  const line = String(s || "")
    .split(/\r?\n/)
    .find((l) => LIMIT.test(l));
  return line ? line.trim().slice(0, 160) : "";
}

// Junta a configuração do usuário (modelo, pastas confiáveis, regras) com as regras de bloqueio,
// para a sessão funcionar igual se o agy tratar --settings como sobreposição ou como substituição.
function writeSettingsFile(denyRules, allowRules) {
  let base = {};
  try {
    const raw = JSON.parse(readFileSync(USER_SETTINGS, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) base = raw;
  } catch {}
  const perms = base.permissions && typeof base.permissions === "object" ? { ...base.permissions } : {};
  const deny = Array.isArray(perms.deny) ? perms.deny.slice() : [];
  denyRules.forEach((r) => {
    if (!deny.includes(r)) deny.push(r);
  });
  const allow = Array.isArray(perms.allow) ? perms.allow.slice() : [];
  (allowRules || []).forEach((r) => {
    if (!allow.includes(r)) allow.push(r);
  });
  const dir = join(tmpdir(), "apotheosys");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `agy-settings-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ ...base, permissions: { ...perms, deny, allow } }), { mode: 0o600 });
  return file;
}

// plan: só lê (escrita negada de verdade). accept-edits: edita só no projeto. Terminal só no sandbox.
// auto (só com acesso total): pula as permissões, porque o modo auto não existe em toda conta.

async function askGemini(a, ctx) {
  if (!a.prompt || typeof a.prompt !== "string") return text("Falta o 'prompt'.", true);
  if (limitUntil > Date.now()) return quotaError(limitMessage(), 'gemini', limitUntil);
  const cwd = resolveCwd(a.cwd);
  let model = safeOption(a.model, "model");
  let effort = safeOption(a.effort, "effort");
  let lightNote = "";
  // leitura e análise (mode plan) sem modelo nem peso pedidos vão no degrau leve; o ESCALAR sobe se não der
  if (!model && (a.peso === "leve" || (!a.peso && (!a.mode || a.mode === "plan")))) {
    model = await fastModel();
    // o esforço já vem no id do modelo flash (ex.: -low)
    if (model) {
      effort = null;
      lightNote = `[peso leve: usei ${model}]\n\n`;
    }
  }
  if (effort && !modelPolicy.LEVELS.includes(effort)) return text(`Esforço inválido: ${effort}.`, true);
  if (modelPolicy.restricted(modelLimits, 'gemini') && !a.model) {
    const selected = allowedTiers[lightNote ? 'rapido' : 'construcao'];
    if (selected) { model = selected.model; if (!a.effort) effort = selected.effort; }
  }
  try { ({ model, effort } = modelPolicy.resolve('gemini', model, effort, geminiCatalog, modelLimits, { explicitModel: !!a.model, explicitEffort: !!a.effort })); }
  catch (e) { return text(e.message, true); }
  if (lightNote) lightNote = `[peso leve: usei ${model}${effort ? ' ' + effort : ''}]\n\n`;
  // degrau atual na escada de escalonamento: leve (flash) -> normal -> esforço alto
  const rung = lightNote ? "leve" : ["high", "xhigh", "max"].includes(effort || "") ? "alto" : "normal";
  let nextUp = a.escalar === false ? null : rung === "leve" ? { peso: "normal", label: "o modelo normal" } : rung === "normal" ? { peso: "normal", effort: "high", label: "esforço alto" } : null;
  if (nextUp && modelPolicy.restricted(modelLimits, 'gemini')) {
    try {
      const candidate = nextUp.effort ? { model, effort: nextUp.effort } : allowedTiers.construcao || { model, effort };
      const selected = modelPolicy.resolve('gemini', candidate.model, candidate.effort, geminiCatalog, modelLimits, { explicitModel: true, explicitEffort: true });
      nextUp = selected.model === model && selected.effort === effort ? null : { ...nextUp, ...selected };
    } catch { nextUp = null; }
  }
  const timeout = delegationTimeout(a.timeout_seconds, DEFAULT_TIMEOUT_S);
  const timeLeft = delegationTimeLeft(ctx, timeout);
  if (!timeLeft()) return text(`Tempo esgotado (${timeout}s).`, true);
  const access = accessLevel();
  const allowed = ALLOWED_MODES[access] || ["plan"];
  const rawMode = a.mode || "plan";
  if (!["plan", "edit", "accept-edits", "auto"].includes(rawMode)) return text(`Modo inválido: ${rawMode}. Use plan, edit, accept-edits ou auto.`, true);
  const asked = rawMode === "edit" ? "accept-edits" : rawMode;
  // acesso total: edição roda sem as travas do agy. No accept-edits ele só grava dentro da pasta do projeto e
  // nega o resto (ex.: projeto irmão); pedir "auto" só depois de levar a negação gastava uma chamada à toa
  const wanted = access === "full" && asked === "accept-edits" ? "auto" : asked;
  const mode = allowed.includes(wanted) ? wanted : wanted === "auto" && allowed.includes("accept-edits") ? "accept-edits" : "plan";
  const downgraded = mode === "plan" && wanted !== "plan";
  const restrictedModels = modelPolicy.restricted(modelLimits, 'gemini');
  const skipping = mode === "auto";
  const sandboxed = !ctx.treeWorker && SANDBOX_COMMANDS && (CLI_RESTRICT || mode === "plan");
  const freeShell = !CLI_RESTRICT && mode === "accept-edits";
  const guard = ctx.treeWorker
    ? "Use as ferramentas de ler, listar e buscar arquivos. Terminal e edição estão indisponíveis.\n\n"
    : skipping || freeShell
    ? ""
    : sandboxed
      ? "IMPORTANTE: o terminal roda num sandbox SO DE LEITURA: comandos podem ler, rodar git status/diff/log, checar sintaxe e linter, " +
        "mas NAO conseguem gravar nem apagar arquivos (nem no projeto) e nao tem rede. Para alterar arquivos use as ferramentas de editar arquivo.\n\n"
      : "IMPORTANTE: NAO rode comandos de terminal/shell (sao bloqueados no modo headless e a sessao termina sem resposta). " +
        "Use apenas as ferramentas de ler, listar, buscar e editar arquivos.\n\n";
  const spills = [];
  let settingsFile = null;
  const viaCmd = proc.resolveCommand(AGY).viaCmd;
  try {
    if (ctx.treeWorker) settingsFile = writeSettingsFile(["write_file(*)", "command(*)", "invoke_subagent(*)"], []);
    else if (!skipping) settingsFile = writeSettingsFile([...(freeShell ? [] : mode === "accept-edits" ? DENY_EDITS : DENY_READONLY), ...(restrictedModels ? ['invoke_subagent(*)'] : [])], freeShell ? ["command(*)"] : ALLOW_SANDBOXED);
    else if (restrictedModels) settingsFile = writeSettingsFile(['invoke_subagent(*)'], []);
    const convKey = conversationKey(cwd, mode, model);
    const prev = reusable(convKey, a.nova_conversa !== false);
    const environment = ctx.treeWorker ? '' : await executionEnvironment(cwd);
    // montado a cada tentativa: numa conversa nova (ou que não reabriu) o contexto vai inteiro
    const bodyFor = (conversation) => {
      const context = conversationContext(convKey, { fresh: !conversation, enabled: contextWanted(a) });
      // o mesmo formato curto das outras pontes: a resposta volta para o orquestrador e é relida
      let body =
        guard +
        context +
        a.prompt +
        environment +
        (downgraded ? "\n\n[O usuario nao liberou edicao agora: so leia e proponha.]" : "") +
        (nextUp ? ESCALATE_TAIL : "") +
        (ctx.treeWorker ? "" : "\n\nNo final, responda de forma enxuta: RESUMO (ate 8 linhas, com caminhos e linhas quando citar codigo) · ARQUIVOS alterados · PENDENCIAS.");
      if (body.length > MAX_ARG || (viaCmd && /[\r\n]/.test(body))) {
        const dir = join(tmpdir(), "apotheosys");
        mkdirSync(dir, { recursive: true });
        const spill = join(dir, `pedido-${randomUUID()}.md`);
        spills.push(spill);
        writeFileSync(spill, body, { mode: 0o600 });
        body = `${guard}O pedido completo esta no arquivo ${spill}. Leia o arquivo inteiro e siga o que ele pede.`.replace(/\r?\n+/g, " ").trim();
      }
      return body;
    };
    const run = (conversation) =>
      runChild(AGY, agyArgs({ mode, access, sandboxCommands: sandboxed, body: bodyFor(conversation), timeout: Math.max(1, Math.ceil(timeLeft() / 1000)), model, effort, addDirs: validAddDirs(), settingsFile, cwd, conversation }), {
        cwd,
        timeoutMs: Math.max(1, timeLeft()),
        ctx,
      });
    ctx.progress(prev ? "Gemini trabalhando (continuando a conversa)" : "Gemini trabalhando");
    let r = await run(prev && prev.id);
    let resumed = !!prev;
    // conversa antiga sumiu ou não abre: recomeça uma vez do zero em vez de falhar
    if (prev && timeLeft() >= 1000 && !r.turnBudget && !r.cancelled && !r.timedOut && !r.spawnError && (r.code !== 0 || !parseJsonResult(r.out)) && !LIMIT.test(`${r.out}\n${r.err}`)) {
      conversations.delete(convKey);
      resumed = false;
      r = await run(null);
    }
    if (r.cancelled) return text("Cancelado.", true);
    if (r.timedOut) return text(`Tempo esgotado (${timeout}s).\n${r.out}\n${r.err}`.trim(), true);
    if (r.spawnError) return text(`Falha ao iniciar o agy (${AGY}): ${r.err}`, true);
    const json = parseJsonResult(r.out);
    if (json && json.usage) {
      const u = json.usage;
      recordUsage({ engine: "gemini", model: model || "", input: u.input_tokens, output: (u.output_tokens || 0) + (u.thinking_tokens || 0), cacheRead: u.cache_read_tokens }, ctx);
    }
    if (r.turnBudget) {
      if (prev && conversations.get(convKey)?.id === prev.id) conversations.delete(convKey);
      return text(r.budget, true);
    }
    if (!ctx.treeWorker && json && json.conversation_id && /^[\w-]{8,80}$/.test(String(json.conversation_id))) {
      const turns = resumed && prev ? prev.turns + 1 : 1;
      conversations.set(convKey, { id: String(json.conversation_id), at: Date.now(), turns });
    }
    // com --output-format json a resposta vem em "response"; sem JSON (versão antiga do agy) usa o texto cru
    const out = (json ? String(json.response || "") : r.out).trim();
    const all = `${r.out}\n${r.err}`;
    const errTail = r.err.trim().slice(-1500);
    const partial = capReply(out);
    // uma resposta longa e bem-sucedida pode falar de "rate limit" no próprio conteúdo: aí só vale o stderr
    const limitSource = r.code !== 0 || out.length < 400 ? all : r.err;
    if (LIMIT.test(limitSource)) {
      limitUntil = Date.now() + LIMIT_COOLDOWN_MS;
      limitDetail = limitLine(limitSource);
      return quotaError(`${limitMessage()}${partial ? `\n\nO que veio antes do limite:\n${partial}` : ""}`, 'gemini', limitUntil);
    }
    const modeOff = all.match(MODE_UNAVAILABLE);
    const modeNote = modeOff ? `[O agy avisou que o modo "${modeOff[1]}" não existe nesta conta e rodou no modo padrão.]\n\n` : "";
    if (DENIED.test(all)) {
      const why =
        mode === "plan"
          ? "o modo plan não grava nada"
          : "o agy negou a ação (escrita fora da pasta do projeto fica bloqueada, e no terminal os comandos rodam num sandbox que não grava)";
      const fix =
        mode === "plan"
          ? ""
          : access === "full"
            ? ' Tente de novo com mode "auto" ou faça a edição com outra IA.'
            : " Faça essa parte com outra IA a partir da proposta, ou peça ao usuário acesso total.";
      if (mode === "plan" && partial) return text(`${modeNote}${partial}\n\n[Aviso: o Gemini tentou gravar arquivos, mas ${why}.]`);
      return text(`${modeNote}O Gemini NAO alterou arquivos: ${why}.${fix}${partial ? `\n\nResposta dele:\n${partial}` : ""}\n${errTail}`.trim(), true);
    }
    if (r.code === 0 && out && (!json || !json.status || json.status === "SUCCESS")) {
      if (!ctx.treeWorker) commitContext(convKey);
      const esc = a.escalar !== false ? escalationRequest(out) : null;
      if (esc !== null) {
        if (!nextUp) return text(`[O Gemini (${model || "padrão"}, esforço ${effort || "padrão"}) pediu um modelo maior, mas este já é o degrau mais alto. O que ele disse:]\n\n${capReply(esc)}`);
        ctx.progress(`Gemini pediu escalonamento: subindo para ${nextUp.label}`);
        const up = await askGemini(
          { ...a, model: nextUp.model, peso: nextUp.peso, effort: nextUp.effort || a.effort, nova_conversa: true, prompt: escalatedPrompt(a.prompt, `o Gemini ${model || ""} (${rung})`.replace("  ", " "), esc) },
          ctx
        );
        return prefixed(up, `[escalei o Gemini de ${rung} para ${nextUp.label}: ${esc.split(/\r?\n/)[0].slice(0, 200)}]\n\n`);
      }
      const prefix = downgraded ? `[Rodei em modo plan: o usuário não liberou "${rawMode}".]\n\n` : "";
      const cont = resumed ? "[continuei a conversa anterior com o Gemini; use nova_conversa: true para um assunto novo]\n\n" : "";
      return text((ctx.treeWorker ? "" : prefix + lightNote + cont + modeNote) + partial);
    }
    if (json && json.status && json.status !== "SUCCESS") {
      return text(`${modeNote}O agy terminou com status ${json.status}.${partial ? `\n\n${partial}` : ""}\n${errTail}`.trim(), true);
    }
    if (r.code === 0) return text(`${modeNote}O agy terminou sem nenhuma resposta (código 0, saída vazia). Trate como falha: nada foi confirmado.\n${errTail}`.trim(), true);
    const hint = /auth|login|sign in|credential/i.test(all) ? "\n\nO agy parece nao estar logado. Peca ao usuario para conectar o Gemini no Apotheosys." : "";
    return text(`agy saiu com codigo ${r.code}.\n${modeNote}${partial}\n${errTail}${hint}`.trim(), true);
  } finally {
    [...spills, settingsFile].forEach((f) => {
      if (!f) return;
      try {
        unlinkSync(f);
      } catch {}
    });
  }
}

serve({ name: "gemini-agy", tools: TOOLS, maxConcurrent: 3, delegationTimeoutS: DEFAULT_TIMEOUT_S, call: (name, args, ctx) => askGemini(args, ctx) });
