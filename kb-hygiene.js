'use strict';
// Faxina de regras e skills: aponta o que merece revisão, sem mudar nada sozinho.
//   - criada pela IA (o usuário nunca escreveu; pode ter ficado velha)
//   - regra que cita uma skill que não existe ou está desligada
//   - regras ou skills quase iguais
const STOP = new Set('a o os as de da do das dos e em no na nos nas um uma para por com que se ao à sem não nao mais ou como antes depois sempre nunca use usar'.split(' '));

function words(s) {
  return new Set(
    String(s || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .split(/[^a-z0-9-]+/)
      .filter((w) => w.length > 2 && !STOP.has(w))
  );
}

function similarity(a, b) {
  const A = words(a);
  const B = words(b);
  if (A.size < 3 || B.size < 3) return 0;
  let both = 0;
  A.forEach((w) => B.has(w) && both++);
  return both / (A.size + B.size - both);
}

const SIMILAR = 0.6;

function hygiene({ rules = [], skills = [] } = {}) {
  const out = { rules: {}, skills: {}, count: 0 };
  const add = (bucket, key, msg) => {
    (out[bucket][key] = out[bucket][key] || []).push(msg);
    out.count++;
  };
  const byName = new Map(skills.map((s) => [String(s.name).toLowerCase(), s]));
  const activeRules = rules.filter((r) => r.enabled !== false);

  activeRules.forEach((r) => {
    if (r.source === 'ia') add('rules', r.id, 'criada pela IA: confira se ainda vale');
    const t = String(r.text || '');
    const cited = new Set();
    (t.match(/skill[s]?\s+[`"']?([a-z0-9][a-z0-9-]{2,})/gi) || []).forEach((m) => cited.add(m.replace(/^skills?\s+[`"']?/i, '').toLowerCase()));
    (t.match(/\b[a-z0-9]+(?:-[a-z0-9]+){2,}\b/gi) || []).forEach((m) => byName.has(m.toLowerCase()) && cited.add(m.toLowerCase()));
    cited.forEach((name) => {
      const s = byName.get(name);
      if (!s) {
        if (/-/.test(name)) add('rules', r.id, `cita a skill "${name}", que não existe`);
      } else if (s.enabled === false) add('rules', r.id, `cita a skill "${name}", que está desligada`);
    });
  });
  for (let i = 0; i < activeRules.length; i++)
    for (let j = i + 1; j < activeRules.length; j++)
      if (similarity(activeRules[i].text, activeRules[j].text) >= SIMILAR) add('rules', activeRules[j].id, `parecida com: "${String(activeRules[i].text).slice(0, 60)}"`);

  const activeSkills = skills.filter((s) => s.enabled !== false);
  activeSkills.forEach((s) => {
    if (s.author === 'ia') add('skills', s.name, 'criada pela IA: confira se ainda vale');
  });
  for (let i = 0; i < activeSkills.length; i++)
    for (let j = i + 1; j < activeSkills.length; j++)
      if (similarity(activeSkills[i].description, activeSkills[j].description) >= 0.5) add('skills', activeSkills[j].name, `parecida com a skill "${activeSkills[i].name}"`);
  return out;
}

module.exports = { hygiene, similarity };
