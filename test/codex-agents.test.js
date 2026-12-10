'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CodexAgents, JsonlTail, promptKey } = require('../lib/codex-agents');

test('collab JSONL acompanha spawn/wait/erro sem confundir fim do spawn com fim do agente', () => {
  const seen = [];
  const t = new CodexAgents({ onUpdate: u => seen.push(u), requestPrompt: 'implemente A e B', sessionDirs: [] });
  const emit = e => t.onData(JSON.stringify(e) + '\n');
  emit({ type: 'thread.started', thread_id: 'root-thread' });
  emit({ type: 'item.completed', item: { type: 'collab_tool_call', tool: 'spawn_agent', sender_thread_id: 'root-thread', receiver_thread_ids: ['child-alpha'], prompt: 'Implementação A', agents_states: { 'child-alpha': { status: 'running' } }, status: 'completed' } });
  assert.equal(t.nodes.get('child-alpha').status, 'in_progress');
  emit({ type: 'item.completed', item: { type: 'collab_tool_call', tool: 'wait', receiver_thread_ids: ['child-alpha'], agents_states: { 'child-alpha': { status: 'completed', message: 'A pronto' } } } });
  assert.equal(t.nodes.get('child-alpha').status, 'completed');
  assert.equal(seen.at(-1).promptKey, promptKey('implemente A e B'));
  assert.equal(t.nodes.get('child-alpha').result, 'A pronto');
  t.close();
  assert.equal(t.nodes.get('child-alpha').status, 'completed');
});

test('v2 descobre filhos e netos, nomes/modelos reais e fim; ignora guardian e outro chat', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-native-agents-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const timestamp = new Date().toISOString();
  const write = (name, id, parent, extra = []) => fs.writeFileSync(path.join(dir, name), [
    { type: 'session_meta', timestamp, payload: { id, source: { subagent: { thread_spawn: { parent_thread_id: parent, agent_path: '/root/' + id } } } } },
    { type: 'turn_context', timestamp, payload: { model: 'gpt-6-luna', effort: 'low' } }, ...extra,
  ].map(JSON.stringify).join('\n') + '\n');
  write('a-grandchild.jsonl', 'grandchild', 'child-alpha');
  write('b-child.jsonl', 'child-alpha', 'root-thread', [{ type: 'event_msg', timestamp, payload: { type: 'task_complete', last_agent_message: 'Conferido' } }]);
  write('c-unrelated.jsonl', 'another-child', 'another-root');
  write('d-quota.jsonl', 'child-quota', 'root-thread', [{ type: 'event_msg', timestamp, payload: { type: 'error', message: 'You have hit your usage limit' } }]);
  fs.writeFileSync(path.join(dir, 'guardian.jsonl'), JSON.stringify({ type: 'session_meta', timestamp, payload: { id: 'guardian-thread', source: { subagent: { other: 'guardian' } } } }) + '\n');
  const seen = [];
  const tracker = new CodexAgents({ sessionDirs: [dir], onUpdate: u => seen.push(u) });
  tracker.root = 'root-thread'; tracker.poll();
  assert.equal(tracker.nodes.size, 3);
  assert.equal(tracker.nodes.get('child-alpha').name, 'child-alpha');
  assert.equal(tracker.nodes.get('child-alpha').model, 'gpt-6-luna');
  assert.equal(tracker.nodes.get('child-alpha').status, 'completed');
  assert.equal(tracker.nodes.get('grandchild').parentId, 'child-alpha');
  assert.equal(tracker.nodes.get('child-quota').status, 'failed');
  assert.equal(tracker.nodes.get('child-quota').limit, true);
  tracker.change('child-quota', { status: 'in_progress' });
  assert.equal(tracker.nodes.get('child-quota').status, 'failed');
  const count = seen.length; tracker.poll(); assert.equal(seen.length, count);
  tracker.close(); assert.equal(tracker.nodes.get('grandchild').status, 'cancelled');
});

test('leitor de telemetria espera linha completa e preserva UTF-8 e offset', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-agent-tail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'events.jsonl'), seen = [], tail = new JsonlTail();
  const raw = Buffer.from(JSON.stringify({ name: 'revisão' }) + '\n');
  fs.writeFileSync(file, raw.subarray(0, raw.length - 3));
  tail.read(file, e => seen.push(e)); assert.equal(seen.length, 0);
  fs.appendFileSync(file, raw.subarray(raw.length - 3)); tail.read(file, e => seen.push(e));
  tail.read(file, e => seen.push(e));
  assert.deepEqual(seen, [{ name: 'revisão' }]);
});

test('leitor pula linha maior que 1 MiB e continua após newline, append e truncamento', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'apo-agent-long-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'events.jsonl'),tail=new JsonlTail(),seen=[];
  fs.writeFileSync(file,'x'.repeat(2*1024*1024+17));
  for(let i=0;i<4;i++)tail.read(file,e=>seen.push(e));
  assert.equal(tail.offset,fs.statSync(file).size);assert.ok(tail.partial.length<=1024*1024);
  fs.appendFileSync(file,'{"fake":true}\n{"name":"revisão"}\n');
  tail.read(file,e=>seen.push(e));tail.read(file,e=>seen.push(e));
  assert.deepEqual(seen,[{name:'revisão'}]);
  fs.writeFileSync(file,'{"new":true}\n');tail.read(file,e=>seen.push(e));
  assert.deepEqual(seen,[{name:'revisão'},{new:true}]);
});
