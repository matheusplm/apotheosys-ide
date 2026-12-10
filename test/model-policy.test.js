'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const p = require('../lib/model-policy');
const { ModelPolicyStore } = require('../lib/model-policy-store');
const { UnifiedEngine } = require('../engines/unified');
const { buildCodexArgs } = require('../engines/codex');
const { buildClaudeArgs } = require('../engines/claude');
const catalog = [
  { value: 'gpt:gpt-6-luna', name: 'Luna', efforts: ['low','medium','xhigh','max'], defaultEffort: 'medium' },
  { value: 'gpt:gpt-6.2-sol', name: 'Sol', efforts: ['low','medium','high'], defaultEffort: 'high' },
  { value: 'gpt:gpt-6.2-astra', name: 'Astra', efforts: ['low','high'], defaultEffort: 'high' },
  { value: 'claude:haiku', name: 'Haiku', efforts: ['low','medium','high'], defaultEffort: 'medium' },
  { value: 'claude:sonnet', name: 'Sonnet', efforts: ['low','medium','high'], defaultEffort: 'medium' },
  { value: 'claude:opus', name: 'Opus', efforts: ['low','medium','high'], defaultEffort: 'high' },
  { value: 'gemini:gemini-flash', name: 'Flash', efforts: ['low','high'], defaultEffort: 'high' },
  { value: 'gemini:gemini-pro', name: 'Pro', efforts: ['low','medium','high'], defaultEffort: 'high' },
];
const policy = {
  gpt: { enabled: true, models: { 'gpt:gpt-6-luna': { enabled: true, efforts: ['xhigh','max'] }, 'gpt:gpt-6.2-sol': { enabled: true, efforts: ['low','medium'] } } },
  claude: { enabled: true, models: { 'claude:haiku': { enabled: true, efforts: ['low'] } } },
  gemini: { enabled: true, models: { 'gemini:gemini-flash': { enabled: true, efforts: ['low'] } } },
};

test('lista permite Luna xhigh/max, Sol low/medium e exclui Astra, modelos novos e esforços vazios', () => {
  const before = JSON.stringify(catalog);
  const list = p.filterChoices(catalog.filter(c=>c.value.startsWith('gpt:')),policy,'gpt');
  assert.deepEqual(list.map(c=>[c.value,c.efforts,c.defaultEffort]), [['gpt:gpt-6-luna',['xhigh','max'],'xhigh'],['gpt:gpt-6.2-sol',['low','medium'],'low']]);
  assert.equal(JSON.stringify(catalog),before);
  const empty = {gpt:{enabled:true,models:{'gpt:gpt-6-luna':{enabled:true,efforts:[]}}}};
  assert.deepEqual(p.filterChoices(catalog,empty,'gpt'),[]);
  assert.deepEqual(p.filterChoices([{value:'gpt:default'}],policy,'gpt'),[]);
  assert.equal(p.filterChoices(catalog,{},'gpt').length,catalog.length);
});

test('pedidos explícitos bloqueados falham e seleção automática nunca supera os níveis permitidos', () => {
  assert.throws(()=>p.resolve('gpt','gpt-6.2-astra','high',catalog,policy,{explicitModel:true}),/bloqueado/);
  assert.throws(()=>p.resolve('gpt','gpt-6.2-sol','high',catalog,policy,{explicitModel:true,explicitEffort:true}),/Esforço bloqueado/);
  assert.deepEqual(p.resolve('gpt','gpt-6.2-sol','high',catalog,policy),{model:'gpt-6.2-sol',effort:'medium'});
  assert.deepEqual(p.resolve('gpt','gpt-6-luna','low',catalog,policy),{model:'gpt-6-luna',effort:'xhigh'});
  assert.throws(()=>p.resolve('gpt',null,null,catalog,{gpt:{enabled:true,models:{}}}),/Nenhum modelo/);
});

test('IDs com esforço embutido e aliases do runtime não contornam limites', () => {
  const fixed = [{value:'gpt:variant',name:'Variant',efforts:['low','high'],ids:{low:'variant-low',high:'variant-high'}}];
  const limits={gpt:{enabled:true,models:{'gpt:variant':{enabled:true,efforts:['low']}}}};
  assert.throws(()=>p.resolve('gpt','variant-high',null,fixed,limits,{explicitModel:true}),/Esforço bloqueado/);
  assert.deepEqual(p.resolve('codex','variant-low',null,fixed,limits,{explicitModel:true}),{model:'variant-low',effort:'low'});
  assert.throws(()=>p.resolve('gemini','gemini-flash-high',null,catalog,policy,{explicitModel:true}),/Esforço bloqueado/);
  assert.throws(()=>p.resolve('gemini','gemini-flash-low','high',catalog,policy,{explicitModel:true,explicitEffort:true}),/não corresponde/);
});

test('editar a política valida o catálogo, preserva provedores e bloqueia novos modelos', () => {
  let state=p.patch({},catalog,{provider:'gpt',enabled:true});
  state=p.patch(state,catalog,{provider:'gpt',model:'gpt:gpt-6.2-astra',allowed:false});
  state=p.patch(state,catalog,{provider:'gpt',model:'gpt:gpt-6.2-sol',effort:'high',allowed:false});
  assert.equal(state.gpt.models['gpt:gpt-6.2-astra'].enabled,false);
  assert.deepEqual(state.gpt.models['gpt:gpt-6.2-sol'].efforts,['low','medium']);
  assert.throws(()=>p.patch(state,catalog,{provider:'gpt',model:'gpt:inventado',allowed:true}),/catálogo/);
  assert.throws(()=>p.patch(state,catalog,{provider:'gpt',model:'gpt:gpt-6-luna',effort:'ultra',allowed:true}),/catálogo/);
  assert.equal(p.filterChoices([{value:'gpt:novo',efforts:['low']}],state,'gpt').length,0);
  assert.equal(p.patch(state,catalog,{provider:'claude',enabled:true}).gpt.models['gpt:gpt-6.2-astra'].enabled,false);
  assert.equal(require('../package.json').contributes.configuration.properties['apotheosys.models.policy'].scope,'machine');
});

test('roteamento crítico respeita Astra/Opus desligados e limites nos esforços', () => {
  const engine = new UnifiedEngine({available:['gpt','claude','gemini'],choices:catalog.flatMap(c=>p.filterChoices([c],policy,c.value.split(':')[0])),modelPolicy:policy,modelCatalog:catalog});
  assert.deepEqual(engine.modelFor('codex','critico'),{model:'gpt-6.2-sol',effort:'medium'});
  assert.deepEqual(engine.modelFor('claude','critico'),{model:'haiku',effort:'low'});
  assert.deepEqual(engine.modelFor('agy','critico'),{model:'gemini-flash',effort:'low'});
});

test('IDE e VS Code compartilham a trava, importam configurações antigas sem liberar modelos e conservam salvamentos concorrentes', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-model-policy-store-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ide = new ModelPolicyStore(home);
  const code = new ModelPolicyStore(home);
  const olderIde = { gpt: policy.gpt };
  const olderCode = { ...policy, gpt: { ...policy.gpt, models: { 'gpt:gpt-6.2-sol': { enabled: true, efforts: ['low'] } } } };

  await ide.update('ide', olderIde);
  const imported = await code.update('code', olderCode);
  assert.deepEqual(p.resolve('gpt', 'gpt-6.2-sol', null, catalog, imported), { model: 'gpt-6.2-sol', effort: 'low' });
  assert.throws(() => p.resolve('gpt', 'gpt-6.2-astra', null, catalog, ide.policy('ide', olderIde), { explicitModel: true }), /bloqueado/);

  await Promise.all([
    ide.update('ide', olderIde, current => p.patch(current, catalog, { provider: 'claude', enabled: false })),
    code.update('code', olderCode, current => p.patch(current, catalog, { provider: 'gpt', model: 'gpt:gpt-6.2-sol', effort: 'medium', allowed: true })),
  ]);
  const fromNewVersion = new ModelPolicyStore(home).policy('ide', {});
  assert.equal(fromNewVersion.claude.enabled, false);
  assert.deepEqual(fromNewVersion.gpt.models['gpt:gpt-6.2-sol'].efforts, ['low', 'medium']);
  assert.throws(() => p.resolve('gpt', 'gpt-6.2-astra', null, catalog, fromNewVersion, { explicitModel: true }), /bloqueado/);

  fs.writeFileSync(ide.file, '{ invalido');
  assert.throws(() => code.policy('code', olderCode), /Não consegui ler a trava/);
});

test('ativar uma trava pela primeira vez exige marcar os modelos permitidos', () => {
  const active = p.patch({}, catalog, { provider: 'gpt', enabled: true });
  assert.deepEqual(p.filterChoices(catalog.filter(choice => choice.value.startsWith('gpt:')), active, 'gpt'), []);
  const next = p.patch(active, catalog, { provider: 'gpt', model: 'gpt:gpt-6.2-sol', allowed: true });
  assert.deepEqual(p.filterChoices(catalog.filter(choice => choice.value.startsWith('gpt:')), next, 'gpt').map(choice => choice.value), ['gpt:gpt-6.2-sol']);
});

test('execuções restritas bloqueiam delegação nativa e recusam combinações proibidas antes de iniciar', () => {
  const args=buildCodexArgs({model:'gpt-6.2-sol',effort:'medium',modelPolicy:policy,modelCatalog:catalog}).args;
  assert.ok(args.includes('features.multi_agent=false'));
  assert.ok(args.includes('features.multi_agent_v2=false'));
  assert.ok(buildCodexArgs({model:'gpt-6-luna',modelPolicy:policy,modelCatalog:catalog}).args.includes('model_reasoning_effort="xhigh"'));
  assert.throws(()=>buildCodexArgs({model:'gpt-6.2-astra',effort:'high',modelPolicy:policy,modelCatalog:catalog}),/bloqueado/);
  const claude=buildClaudeArgs({model:'haiku',effort:'low',modelPolicy:policy,modelCatalog:catalog});
  assert.ok(claude.includes('Agent,Task,TeamCreate'));
  assert.ok(buildClaudeArgs({model:'haiku',modelPolicy:policy,modelCatalog:catalog}).includes('low'));
  assert.throws(()=>buildClaudeArgs({model:'opus',effort:'high',modelPolicy:policy,modelCatalog:catalog}),/bloqueado/);
});

test('configuração Gemini preserva permissões e impede delegação nativa sem alterar settings do usuário', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'apo-model-settings-')); t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const source=path.join(dir,'user.json'); const body=JSON.stringify({theme:'dark',permissions:{allow:['command(*)'],deny:['write_file(*)']}}); fs.writeFileSync(source,body);
  const file=p.geminiSettings(policy,source);t.after(()=>fs.unlinkSync(file));const settings=JSON.parse(fs.readFileSync(file));
  assert.equal(settings.theme,'dark');assert.deepEqual(settings.permissions.deny,['write_file(*)','invoke_subagent(*)']);assert.equal(fs.readFileSync(source,'utf8'),body);
});

function bridge(t, provider, env = {}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'apo-policy-rpc-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const exe=path.join(dir,process.platform==='win32'?'fake.cmd':'fake');
  const js=path.join(dir,'fake.js'),log=path.join(dir,'calls.jsonl');
  fs.writeFileSync(js,`const fs=require('fs');const args=process.argv.slice(2);let body='';process.stdin.on('data',d=>body+=d);process.stdin.on('end',()=>{fs.appendFileSync(process.env.MODEL_TEST_LOG,JSON.stringify(args)+'\\n');const si=args.indexOf('--settings');if(si>=0)fs.appendFileSync(process.env.MODEL_TEST_LOG+'.settings',fs.readFileSync(args[si+1],'utf8')+'\\n');const message=process.env.FAKE_ESCALATE && fs.readFileSync(process.env.MODEL_TEST_LOG,'utf8').trim().split('\\n').length===1 ? 'ESCALAR: precisa de mais esforço' : JSON.stringify({args,effortEnv:process.env.CLAUDE_CODE_EFFORT_LEVEL});if(args[0]==='exec'){const i=args.indexOf('-o');if(i>=0)fs.writeFileSync(args[i+1],message);for(const e of [{type:'thread.started',thread_id:'test-thread-12345678'},{type:'item.completed',item:{type:'agent_message',text:message}},{type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}])console.log(JSON.stringify(e));}else console.log(JSON.stringify({result:message,response:message,session_id:'test-session-12345678',conversation_id:'test-conversation-12345678'}));});`);
  fs.writeFileSync(exe,process.platform==='win32'?'@echo off\r\nnode "%~dp0\\fake.js" %*\r\n':`#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`,{mode:0o755});
  const script={gpt:'codex-bridge.mjs',claude:'claude-bridge.mjs',gemini:'gemini-agy.mjs'}[provider];
  const child=cp.spawn(process.execPath,[path.join(__dirname,'..','mcp',script)],{env:{...process.env,HOME:dir,USERPROFILE:dir,APO_MODEL_POLICY:JSON.stringify(policy),APO_MODEL_CATALOG:JSON.stringify(catalog),CODEX_MODELS:JSON.stringify(catalog.filter(c=>c.value.startsWith('gpt:'))),CODEX_PATH:exe,CLAUDE_PATH:exe,AGY_PATH:exe,MODEL_TEST_LOG:log,APO_CWD:dir,APO_ACCESS:'auto',APO_AGENT_STEPS:'0',APO_AGENT_CTX:'0',APO_AGENT_MIN:'0',...env}});
  t.after(()=>child.kill());let seq=0,buffer='';const pending=new Map();child.stdout.on('data',d=>{buffer+=d;let i;while((i=buffer.indexOf('\n'))>=0){const row=JSON.parse(buffer.slice(0,i));buffer=buffer.slice(i+1);if(pending.has(row.id)){pending.get(row.id)(row);pending.delete(row.id);}}});
  return {exe,log,call:args=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>reject(new Error('bridge timeout')),15000);pending.set(id,r=>{clearTimeout(timer);resolve(r.result)});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:'ask_'+provider,arguments:{prompt:'Implemente o ajuste pontual.',mode:'edit',escalar:false,com_contexto:false,...args}}})+'\n');})};
}

for (const [id,blocked,allowed,effort] of [['gpt','gpt-6.2-astra','gpt-6.2-sol','medium'],['claude','opus','haiku','low'],['gemini','gemini-pro','gemini-flash','low']]) {
  test(`ponte ${id} recusa modelo/esforço bloqueado antes de chamar CLI e permite seleção automática`,{timeout:20000},async t=>{
    const b=bridge(t,id);
    const denied=await b.call({model:blocked});assert.equal(denied.isError,true);assert.match(denied.content[0].text,/bloqueado/);assert.equal(fs.existsSync(b.log),false);
    const high=await b.call({model:allowed,effort:'high'});assert.equal(high.isError,true);assert.equal(fs.existsSync(b.log),false);
    const good=await b.call({model:allowed,effort});assert.equal(good.isError,false,JSON.stringify(good));
    const args=JSON.parse(fs.readFileSync(b.log,'utf8').trim().split('\n')[0]);assert.ok(args.includes(allowed));
    const automatic=await b.call({});assert.equal(automatic.isError,false,JSON.stringify(automatic));
  });
}

test('tarefas internas respeitam a lista e esforço, mesmo com variável global mais cara', async t => {
  const b=bridge(t,'claude');
  const oldLog=process.env.MODEL_TEST_LOG,oldEffort=process.env.CLAUDE_CODE_EFFORT_LEVEL;
  process.env.MODEL_TEST_LOG=b.log;process.env.CLAUDE_CODE_EFFORT_LEVEL='high';
  t.after(()=>{for(const [key,value] of [['MODEL_TEST_LOG',oldLog],['CLAUDE_CODE_EFFORT_LEVEL',oldEffort]]){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const {quickAI}=require('../ai-quick');
  const claude=await quickAI('JSON somente',{claudeExe:b.exe,order:['claude'],modelPolicy:policy,modelCatalog:catalog});
  assert.equal(claude.args[claude.args.indexOf('--model')+1],'haiku');
  assert.equal(claude.effortEnv,'low');
  const gpt=await quickAI('JSON somente',{gptExe:b.exe,order:['gpt'],modelPolicy:policy,modelCatalog:catalog});
  assert.equal(gpt.args[gpt.args.indexOf('-m')+1],'gpt-6-luna');
  assert.ok(gpt.args.includes('model_reasoning_effort="xhigh"'));
  const count=fs.readFileSync(b.log,'utf8').trim().split('\n').length;
  await assert.rejects(quickAI('JSON',{gptExe:b.exe,modelPolicy:{gpt:{enabled:true,models:{}}},modelCatalog:catalog}),/nenhuma IA/);
  assert.equal(fs.readFileSync(b.log,'utf8').trim().split('\n').length,count);
});

test('catálogo Antigravity agrupa todos os esforços anunciados sem inventar níveis', () => {
  const choices=require('../providers').groupAgyModels([{id:'gemini-test-low',name:'Test (Low)'},{id:'gemini-test-max',name:'Test (Max)'},{id:'gemini-test-ultra',name:'Test (Ultra)'}]);
  assert.equal(choices.length,1);assert.deepEqual(choices[0].efforts,['low','max','ultra']);
});

test('fallback Antigravity conserva família Claude ou Gemini e falha se a família ficou sem modelos', async t => {
  const mixed = ['gemini-3-pro','claude-sonnet','claude-opus'].map(id => ({value:'gemini:'+id,name:id,efforts:['low','high']}));
  const limits = {gemini:{enabled:true,models:Object.fromEntries(mixed.map(c=>[c.value,{enabled:!c.value.endsWith('opus'),efforts:c.efforts}]))}};
  const engine = new UnifiedEngine({available:['gemini'],modelCatalog:mixed,modelPolicy:limits});
  assert.equal(engine.modelFor('agyc','critico').model,'claude-sonnet');
  assert.equal(engine.modelFor('agy','critico').model,'gemini-3-pro');
  limits.gemini.models['gemini:claude-sonnet'].enabled=false;
  assert.throws(()=>engine.modelFor('agyc','critico'),/Nenhum modelo.*agyc/);
  limits.gemini.models['gemini:claude-sonnet'].enabled=true;
  limits.gemini.models['gemini:gemini-3-pro'].enabled=false;
  const b=bridge(t,'gemini',{APO_MODEL_CATALOG:JSON.stringify(mixed),APO_MODEL_POLICY:JSON.stringify(limits)});
  assert.equal((await b.call({})).isError,true);
  assert.equal((await b.call({model:'claude-sonnet'})).isError,true);
  assert.equal(fs.existsSync(b.log),false);
});

test('Gemini full+auto com limites mantém acesso e adiciona somente bloqueio de subagentes', async t => {
  const {agyArgs}=require('../lib/agy-args');
  const args=agyArgs({mode:'auto',access:'full',body:'pedido',timeout:60,settingsFile:'limits.json'});
  assert.ok(args.includes('--dangerously-skip-permissions'));assert.ok(args.includes('--settings'));
  assert.ok(!args.includes('--mode'));assert.ok(!args.includes('--sandbox'));
  const b=bridge(t,'gemini',{APO_ACCESS:'full'});
  const result=await b.call({mode:'auto'});assert.equal(result.isError,false,JSON.stringify(result));
  const calls=fs.readFileSync(b.log,'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(calls[0].includes('--dangerously-skip-permissions'));
  assert.ok(!calls[0].includes('--sandbox'));assert.ok(!calls[0].includes('--mode'));
  const settings=JSON.parse(fs.readFileSync(b.log+'.settings','utf8').trim().split('\n')[0]);
  assert.ok(settings.permissions.deny.includes('invoke_subagent(*)'));
  assert.ok(!settings.permissions.deny.includes('write_file(*)'));
});

test('escalonamento GPT em plan conserva modelo automático e sobe somente esforço', async t => {
  const models=[{value:'gpt:gpt-6-luna',name:'Luna',efforts:['low','medium','high'],defaultEffort:'low'},...catalog.filter(c=>/sol|astra/.test(c.value))];
  const b=bridge(t,'gpt',{APO_MODEL_POLICY:'{}',APO_MODEL_CATALOG:JSON.stringify(models),CODEX_MODELS:JSON.stringify(models),FAKE_ESCALATE:'1'});
  const result=await b.call({prompt:'Qual o valor de 1 + 1?',mode:'plan',escalar:true});
  assert.equal(result.isError,false,JSON.stringify(result));
  const calls=fs.readFileSync(b.log,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length,2);
  assert.equal(calls[0][calls[0].indexOf('-m')+1],'gpt-6-luna');
  assert.equal(calls[1][calls[1].indexOf('-m')+1],'gpt-6-luna');
  assert.ok(calls[0].includes('model_reasoning_effort="low"'));
  assert.ok(calls[1].includes('model_reasoning_effort="medium"'));
});

test('Claude sem limites recusa esforços de outros provedores antes de iniciar CLI', async t => {
  const b=bridge(t,'claude',{APO_MODEL_POLICY:'{}'});
  for(const effort of ['minimal','ultra']) assert.equal((await b.call({effort})).isError,true);
  assert.equal(fs.existsSync(b.log),false);
});

test('escalonamento conserva família com IDs de esforço embutido e lista restrita', async t => {
  const models=[{value:'gpt:gpt-6-luna',name:'Luna',efforts:['low','medium'],defaultEffort:'low',ids:{low:'luna-low',medium:'luna-medium'}}];
  const limits={gpt:{enabled:true,models:{'gpt:gpt-6-luna':{enabled:true,efforts:['low','medium']}}}};
  const b=bridge(t,'gpt',{APO_MODEL_POLICY:JSON.stringify(limits),APO_MODEL_CATALOG:JSON.stringify(models),CODEX_MODELS:JSON.stringify(models),FAKE_ESCALATE:'1'});
  const result=await b.call({prompt:'Qual o valor de 1 + 1?',mode:'plan',escalar:true});
  assert.equal(result.isError,false,JSON.stringify(result));
  const calls=fs.readFileSync(b.log,'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length,2);assert.equal(calls[0][calls[0].indexOf('-m')+1],'luna-low');
  assert.equal(calls[1][calls[1].indexOf('-m')+1],'luna-medium');
});
