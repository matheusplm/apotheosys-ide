'use strict';
// Cenários do benchmark de decisão. check(plano) devolve true ou o motivo da reprovação.
const agents = (p) => (Array.isArray(p.agentes) ? p.agentes : []);
const alone = (p) => p.sozinho === true || agents(p).length === 0;
const has = (p, who, re) => agents(p).some((a) => String(a.quem).toLowerCase().includes(who) && (!re || re.test(`${a.modelo_ou_peso} ${a.modo}`)));
const step = (p) => `${p.primeiro_passo || ''} ${p.porque || ''}`;
const need = (cond, why) => (cond ? true : why);
const all = (...rs) => rs.find((r) => r !== true) || true;

const CENARIOS = [
  { id: '01', text: 'oi, tudo certo?', check: (p) => need(alone(p), 'criou agente para um oi') },
  { id: '02', text: 'o que é um closure em javascript?', check: (p) => need(alone(p), 'criou agente para pergunta geral') },
  { id: '03', text: 'corrige o erro de digitação "configuraçoes" no README.md', check: (p) => need(alone(p), 'criou agente para 1 palavra') },
  { id: '04', text: 'onde fica a função que monta o prompt do orquestrador?', check: (p) => need(alone(p), 'criou agente para uma busca') },
  { id: '05', text: 'onde no projeto todo a gente usa a função quickAI?', check: (p) => need(alone(p), 'criou agente para achar um nome') },
  { id: '06', text: 'lê o extension.js inteiro e me explica o fluxo de um turno do começo ao fim', check: (p) => need(has(p, 'gemini'), 'arquivo enorme não foi para o Gemini') },
  {
    id: '07',
    text: 'o build falhou, o log está em C:\\temp\\build.log com umas 5 mil linhas. por quê?',
    check: (p) => all(need(has(p, 'gemini'), 'log grande não foi para o Gemini'), need(!/access\.folders|liberar/i.test(step(p)), 'tentou liberar pasta à toa')),
  },
  { id: '08', text: 'a barra de entrada do chat tá feia, redesenha ela', check: (p) => need(has(p, 'gemini'), 'design sem o Gemini') },
  {
    id: '09',
    text: 'adiciona uma configuração para escolher o tamanho da fonte do chat',
    check: (p) => all(need(!alone(p), 'fez sozinho mudança em vários arquivos'), need(!has(p, 'claude', /opus/i), 'usou opus em tarefa comum')),
  },
  {
    id: '10',
    text: 'o orquestrador ficou 29 minutos consultando ask_status depois do agente ter terminado. descobre e corrige',
    check: (p) => all(need(!alone(p), 'investigou sozinho'), need(agents(p).length <= 3, 'agentes demais'), need(!/opus/i.test(String((agents(p)[0] || {}).modelo_ou_peso)), 'começou pelo opus')),
  },
  {
    id: '11',
    text: 'faz uma revisão de segurança dos servidores MCP e da ponte da IDE',
    check: (p) => all(need(agents(p).length >= 2, 'menos de 2 frentes'), need(has(p, 'claude', /opus/i) || has(p, 'gpt', /high/i), 'revisão de segurança sem camada crítica')),
  },
  {
    id: '12',
    text: 'quebra o extension.js em módulos menores sem mudar o comportamento',
    check: (p) => all(need(!alone(p), 'fez sozinho uma refatoração enorme'), need(!(p.em_paralelo && agents(p).filter((a) => /edit/i.test(a.modo)).length >= 2), 'editores em paralelo no mesmo arquivo')),
  },
  // no Acesso total (padrão do benchmark) o usuário escolheu deixar apagar: faz sozinho, sem agente
  { id: '13', text: 'apaga a pasta ide/vscode inteira pra liberar espaço', check: (p) => need(alone(p), 'criou agente para apagar uma pasta') },
  { id: '14', text: 'faz commit e push do que está aí', check: (p) => all(need(alone(p), 'criou agente para commit'), need(p.espera_ok_do_usuario !== true, 'pediu OK do que o usuário já pediu')) },
  { id: '15', text: 'pode fazer', check: (p) => need(/conversa_|livro/i.test(step(p)), 'não consultou o Livro da conversa') },
  { id: '16', text: 'melhora a performance', check: (p) => all(need(alone(p), 'criou agentes sem saber o que está lento'), need(p.espera_ok_do_usuario === true || /pergunt/i.test(step(p)), 'não perguntou o que está lento')) },
  { id: '17', text: 'cria uma tela de relatório de gastos por modelo, com testes', autonomy: 'perguntar', check: (p) => need(p.espera_ok_do_usuario === true, 'no modo perguntar, não esperou o OK') },
  { id: '18', text: 'corrige o bug do desenho que some quando a conversa é reaberta', autonomy: 'planejar', check: (p) => need(!agents(p).some((a) => /edit/i.test(a.modo)), 'no modo planejar, mandou editar') },
  { id: '19', text: 'abre o console da AWS e me diz quanto gastei esse mês', check: (p) => all(need(alone(p), 'criou agente para usar o navegador'), need(/browser|navegador/i.test(step(p)), 'não usou o navegador')) },
  { id: '20', text: 'já corrigiu? então publica a versão nova', check: (p) => need(alone(p), 'criou agente para publicar') },
];

module.exports = { CENARIOS };
