'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { groupClaudeModels, groupAgyModels } = require('../providers');
const { filterChoices } = require('../lib/model-policy');
const { withModelBenchmark } = require('../lib/model-benchmarks');
const { modelPickerRows } = require('../media/chat/model-picker');

const levels = ['low', 'medium', 'high', 'xhigh'];
const codex = (model, name) => withModelBenchmark({ value: 'gpt:' + model, name, group: 'GPT', efforts: levels });

test('o catálogo do Claude usa o modelo anunciado e preserva o ID salvo do Fable', () => {
  const choices = groupClaudeModels([
    { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable 5.2', supportedEffortLevels: levels },
    { value: 'default', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: levels },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5', supportedEffortLevels: levels },
    { value: 'claude-sonnet-4-6', supportedEffortLevels: ['low', 'high', 'max'] },
    { value: 'claude-haiku-4-5-20251001' },
  ]).map(withModelBenchmark);
  assert.equal(choices[0].value, 'claude:claude-fable-5-2');
  assert.equal(choices[0].benchmark.scores.high, 62);
  assert.equal(choices[1].benchmark.kind, 'archive');
  assert.equal(choices[1].benchmark.scores.xhigh, 34.4);
  assert.deepEqual(choices[2].efforts, ['low', 'high', 'max']);
  assert.deepEqual(choices[3].efforts, []);
  assert.equal(choices[4].value, 'claude:default');
  assert.equal(choices[4].benchmark, undefined);
});

test('a comparação respeita os esforços permitidos e identifica uma referência via Antigravity', () => {
  const id = 'gemini:claude-opus-5-5';
  const groups = groupAgyModels(levels.map(level => ({ id: 'claude-opus-5-5-' + level, name: 'Claude Opus 5.5 (' + level + ')' })));
  const [choice] = filterChoices(groups, { gemini: { enabled: true, models: { [id]: { enabled: true, efforts: ['low'] } } } }, 'gemini').map(withModelBenchmark);
  assert.deepEqual(choice.benchmark.scores, { low: 35 });
  assert.match(choice.benchmark.reference, /referência para o Antigravity/);
  assert.deepEqual(modelPickerRows([choice], { effort: 'xhigh', sort: 'score' }), []);
});

test('ordena o mesmo benchmark por esforço sem misturar as escalas em um ranking', () => {
  const astra = codex('gpt-6.3-astra', 'Astra');
  const olderAstra = codex('gpt-6.2-astra', 'Astra anterior');
  const coding = codex('gpt-6-sol', 'Sol');
  const other = withModelBenchmark({ value: 'gemini:gemini-4-neon', name: 'Neon', group: 'Gemini', efforts: levels });
  const choices = [coding, other, olderAstra, astra];
  assert.deepEqual(modelPickerRows(choices, { group: 'GPT', effort: 'low', sort: 'score' }), [
    { choice: olderAstra, section: 'Nota geral' },
    { choice: astra, section: 'Nota geral' },
    { choice: coding, section: 'Teste de código' },
  ]);
  assert.deepEqual(modelPickerRows(choices, { sort: 'name' }).map(row => row.choice.name), ['Astra', 'Astra anterior', 'Neon', 'Sol']);
});
