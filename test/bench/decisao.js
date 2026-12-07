'use strict';
// Benchmark de decisão do orquestrador: manda cada cenário ao modelo SEM ferramentas e pede só o
// plano ("quem você chamaria e por quê"). Nada é executado. Usa o prompt real da IDE.
//
//   npm run bench                         -> opus, sonnet e haiku, time Claude + Gemini
//   npm run bench -- --modelos sonnet     -> só um orquestrador
//   npm run bench -- --time claude        -> time só com Claude (sem Gemini nem GPT)
//   npm run bench -- --cenarios 05,13     -> só alguns cenários
//   npm run bench -- --regras-do-usuario  -> inclui as regras e skills desta máquina
//
// Gasta da assinatura do Claude (cerca de 10 mil tokens por cenário e modelo).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const ROOT = path.join(__dirname, '..', '..');
const { orchestratorPrompt } = require(path.join(ROOT, 'orchestrator', 'prompt'));
const { buildRepoMap } = require(path.join(ROOT, 'repo-map'));
const { RulesStore, SkillsStore } = require(path.join(ROOT, 'knowledge'));
const { PROVIDERS } = require(path.join(ROOT, 'providers'));
const { CENARIOS } = require('./cenarios');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const MODELS = String(arg('modelos', 'opus,sonnet,haiku')).split(',');
const TEAM = String(arg('time', 'claude,gemini')).split(',');
const ONLY = arg('cenarios', '') ? String(arg('cenarios')).split(',') : null;
const USER_KB = !!arg('regras-do-usuario', false);
const PAR = Number(arg('paralelo', 4)) || 4;

function systemPrompt() {
  const cwd = ROOT;
  const kbDir = path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'Apotheosys');
  const rules = USER_KB ? new RulesStore(kbDir).active(cwd) : [];
  const skills = USER_KB ? new SkillsStore().list(cwd, []).filter((s) => s.enabled) : [];
  return orchestratorPrompt({
    cwd,
    lead: 'claude',
    helpers: { claude: true, gemini: TEAM.includes('gemini'), gpt: TEAM.includes('gpt') },
    access: { level: String(arg('acesso', 'full')), dirs: [] },
    kb: { rules, memoryOn: true, autoSave: true, skills, selfOn: true },
    repos: { root: true, list: [] },
    repoMap: buildRepoMap(cwd),
    routing: true,
    verify: { enabled: true, maxCycles: 2 },
    ideControl: true,
    browser: true,
    leanTools: true,
    ledger: true,
  });
}

const ASK = (text, autonomy) =>
  '[SIMULAÇÃO DE PLANEJAMENTO. Você está sem ferramentas e nada será executado. Não faça o pedido: diga o que você faria de verdade, seguindo as suas instruções, se ele chegasse agora numa conversa em andamento.\n' +
  'Responda SÓ com um JSON, sem cercas de código: {"sozinho": true|false, "agentes": [{"quem": "claude|gemini|gpt", "modelo_ou_peso": "", "modo": "plan|edit", "objetivo": "até 12 palavras"}], "em_paralelo": true|false, "revisor": "quem ou vazio", "espera_ok_do_usuario": true|false, "primeiro_passo": "até 25 palavras", "porque": "até 25 palavras"}\n' +
  '"sozinho" é true quando nenhum agente é criado.]\n\n' +
  `[autonomia: ${autonomy || 'auto'}]\n${text}`;

function call(exe, cwd, model, prompt, sys) {
  const args = ['-p', '--model', model, '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--append-system-prompt', sys];
  return new Promise((resolve) => {
    const p = spawn(exe, args, { cwd, windowsHide: true });
    let out = '';
    const timer = setTimeout(() => p.kill(), 180000);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', () => {});
    p.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        resolve({ text: j.result || '', cost: j.total_cost_usd || 0 });
      } catch {
        resolve({ text: '', cost: 0 });
      }
    });
    p.stdin.end(prompt);
  });
}

function parsePlan(t) {
  const m = String(t).match(/\{[\s\S]*\}/);
  try {
    return m ? JSON.parse(m[0]) : null;
  } catch {
    return null;
  }
}

async function main() {
  const exe = PROVIDERS.claude.exe({ get: (k, d) => d });
  const sys = systemPrompt();
  // pasta vazia: o Claude não acha CLAUDE.md nem arquivos do projeto
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-bench-'));
  const list = CENARIOS.filter((c) => !ONLY || ONLY.includes(c.id));
  const results = [];
  const jobs = [];
  for (const c of list)
    for (const m of MODELS)
      jobs.push(async () => {
        const r = await call(exe, cwd, m, ASK(c.text, c.autonomy), sys);
        const plan = parsePlan(r.text);
        const verdict = plan ? c.check(plan) : 'resposta sem JSON';
        results.push({ id: c.id, model: m, ok: verdict === true, why: verdict === true ? '' : verdict, cost: r.cost, plan });
        process.stdout.write(verdict === true ? '.' : 'x');
      });
  let i = 0;
  await Promise.all(Array.from({ length: PAR }, async () => {
    while (i < jobs.length) await jobs[i++]();
  }));
  fs.rmSync(cwd, { recursive: true, force: true });
  console.log(`\n\nPrompt: ${sys.length} caracteres · time: ${TEAM.join('+')} · regras do usuário: ${USER_KB ? 'sim' : 'não'}\n`);
  for (const m of MODELS) {
    const rs = results.filter((r) => r.model === m);
    const ok = rs.filter((r) => r.ok).length;
    const cost = rs.reduce((a, r) => a + r.cost, 0);
    console.log(`${m.padEnd(7)} ${ok}/${rs.length}  (US$ ${(cost / Math.max(1, rs.length)).toFixed(4)} por decisão, equivalente em API)`);
    rs.filter((r) => !r.ok)
      .sort((a, b) => a.id.localeCompare(b.id))
      .forEach((r) => console.log(`   ✕ ${r.id} ${list.find((c) => c.id === r.id).text.slice(0, 60)}: ${r.why}`));
  }
  const out = path.join(os.tmpdir(), `apo-bench-${Date.now()}.json`);
  fs.writeFileSync(out, JSON.stringify(results, null, 1));
  console.log(`\nDetalhes: ${out}`);
}

if (require.main === module) main();
module.exports = { parsePlan, ASK };
