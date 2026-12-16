'use strict';

const LEVELS = ['low', 'medium', 'high', 'xhigh'];

const SOURCES = {
  general: {
    label: 'Intelligence Index v5.0.2',
    url: 'https://artificialanalysis.ai/leaderboards/models',
    models: {
      'gpt-6.3-astra': [43, 57, 61, 62],
      'gpt-6.2-astra': [46, 57, 60, 62],
      'gpt-6.2-sol': [41, 52, 55, 56],
      'gpt-6-astra': [43, 52, 55, 55],
      'gpt-6.1-sol': [35, 46, 50, 52],
      'gpt-6.1-terra': [29, 38, 43, 45],
      'gpt-6-luna': [10, 18, 21, 23],
      'claude-fable-5-2': [54, 56, 62, 62],
      'claude-opus-5-5': [35, 48, 52, 58],
      'claude-sonnet-5-5': [26, 31, 41, 50],
      'claude-fable-5-1': [39, 43, 47, 50],
      'claude-haiku-5-5': [19, 25, 30, 35],
      'gemini-4-neon': [44, 55, 60, 62],
      'gemini-4-carbon': [54, 58, 60],
      'gemini-4-hydrogen': [27, 41, 51, 54],
      'gemini-4-argon': [null, 48, 51],
    },
  },
  archive: {
    label: 'Intelligence Index v4.3',
    url: 'https://llm-frontier.catalystneuro.com/models/',
    models: {
      'claude-opus-5': [39.4, 44.8, 48.1, 49.7],
      'claude-sonnet-5': [24.3, 28.1, 31.7, 34.4],
    },
  },
  coding: {
    label: 'VulcanBench Frontier v4',
    url: 'https://vulcanbench.com/leaderboard.html',
    models: {
      'gpt-6-sol': [67.62, 80.6, 82.83, 85.94],
      'gpt-5.6-luna': [41.29, 53.28, 71.22, 79.11],
    },
  },
};

function withModelBenchmark(choice) {
  const [provider, id] = choice.value.split(':', 2);
  if (!id || id === 'default' || provider === 'unified') return choice;
  const model = choice.resolvedModel || id;
  for (const [kind, { label, url, models }] of Object.entries(SOURCES)) {
    if (!Object.hasOwn(models, model)) continue;
    const scores = Object.fromEntries(LEVELS.flatMap((level, index) => {
      const score = models[model][index];
      return Number.isFinite(score) && choice.efforts?.includes(level) ? [[level, score]] : [];
    }));
    if (!Object.keys(scores).length) return choice;
    const reference = provider === 'gemini' && model.startsWith('claude-') ? 'Medição via Anthropic, referência para o Antigravity' : '';
    return { ...choice, benchmark: { kind, label, url, scores, reference } };
  }
  return choice;
}

module.exports = { withModelBenchmark };
