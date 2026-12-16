(function () {
  'use strict';

  const levels = ['low', 'medium', 'high', 'xhigh'];
  const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
  const sourceOrder = { general: 0, archive: 1, coding: 2 };
  const sourceSections = { general: 'Nota geral', archive: 'Índice anterior', coding: 'Teste de código' };

  function modelPickerRows(choices, { group, effort, sort } = {}) {
    const rows = choices.filter(choice => (!group || choice.group === group) && (!effort || choice.efforts?.includes(effort))).map(choice => {
      const scores = (effort ? [effort] : levels).flatMap(level => {
        const score = choice.benchmark?.scores[level];
        return choice.efforts?.includes(level) && Number.isFinite(score) ? [score] : [];
      });
      const score = scores.length ? Math.max(...scores) : null;
      const kind = score === null ? null : choice.benchmark.kind;
      return { choice, score, kind };
    });
    const byName = (a, b) => collator.compare(a.choice.name, b.choice.name);
    if (sort === 'name') rows.sort(byName);
    else if (sort === 'score') {
      rows.sort((a, b) => (sourceOrder[a.kind] ?? 3) - (sourceOrder[b.kind] ?? 3) || (b.score ?? -1) - (a.score ?? -1) || byName(a, b));
    } else {
      const groups = [...new Set(choices.map(choice => choice.group))];
      rows.sort((a, b) => groups.indexOf(a.choice.group) - groups.indexOf(b.choice.group));
    }
    return rows.map(({ choice, kind }) => ({
      choice,
      section: sort === 'score' ? sourceSections[kind] || 'Sem nota para esta comparação' : sort === 'name' ? '' : choice.group,
    }));
  }

  const api = { levels, modelPickerRows };
  if (typeof module !== 'undefined') module.exports = api;
  else window.ApoModelPicker = api;
})();
