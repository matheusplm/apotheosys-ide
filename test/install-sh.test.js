'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const script = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');

test('install.sh: fins de linha do Linux e nada roda antes de o arquivo chegar inteiro', () => {
  assert.ok(!script.includes('\r'), 'CRLF quebra o bash');
  assert.ok(script.trimEnd().endsWith('main "$@"'));
});

test('install.sh: só troca pasta que é instalação do Apotheosys e nunca usa sudo sozinho', () => {
  assert.match(script, /! is_apotheosys "\$dest"/);
  assert.ok(!script.split('\n').some((l) => /^\s*sudo\s/.test(l)));
});
