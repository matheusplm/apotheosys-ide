'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { quickAI, pickFastModel } = require('../ai-quick');

// agy falso: lista modelos e, no -p, devolve em JSON os argumentos e as regras de permissão recebidas
const FAKE = `
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === 'models') { process.stdout.write('gemini-4-neon-xhigh Neon' + String.fromCharCode(10) + 'gemini-3.8-flash-low Flash'); process.exit(0); }
const i = a.indexOf('--settings');
const deny = i >= 0 ? JSON.parse(fs.readFileSync(a[i + 1], 'utf8')).permissions.deny : null;
const m = a.indexOf('--model');
process.stdout.write(JSON.stringify({ model: m >= 0 ? a[m + 1] : null, deny }));
`;

function fakeAgy(dir, script = FAKE) {
  fs.writeFileSync(path.join(dir, 'fake-agy.js'), script);
  if (process.platform === 'win32') {
    const shim = path.join(dir, 'agy.cmd');
    fs.writeFileSync(shim, '@ECHO off\r\nnode "%~dp0fake-agy.js" %*\r\n');
    return shim;
  }
  const sh = path.join(dir, 'agy');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'fake-agy.js')}" "$@"\n`, { mode: 0o755 });
  return sh;
}

test('pickFastModel escolhe o flash mais barato da lista', () => {
  assert.equal(pickFastModel('gemini-4-neon-high x\ngemini-3.8-flash-medium y\ngemini-3.8-flash-low z'), 'gemini-3.8-flash-low');
  assert.equal(pickFastModel('gemini-4-neon-high x'), null);
});

test('revisão usa o identificador Hydrogen com esforço embutido e lê a resposta do CLI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-hydrogen-'));
  const script = `
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1];
const format = args[args.indexOf('--output-format') + 1];
if (model !== 'gemini-4-hydrogen-low' || args.includes('--effort') || format !== 'json') {
  process.stdout.write(JSON.stringify({ status: 'ERROR', response: '', error: 'invalid model selection: ' + model }));
  process.exitCode = 1;
} else {
  process.stdout.write(JSON.stringify({ status: 'SUCCESS', response: JSON.stringify({ rota: 'subir', model }) }));
}
`;
  try {
    const result = await quickAI('Revise o pedido.', { agyExe: fakeAgy(dir, script), order: ['gemini'], geminiModel: 'gemini-4-hydrogen', effort: 'low' });
    assert.deepEqual(result, { rota: 'subir', model: 'gemini-4-hydrogen-low' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('revisão preserva a causa do erro mesmo quando o CLI imprime uma lista extensa', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-hydrogen-error-'));
  const script = String.raw`
const error = 'invalid model selection: o catálogo recusou o modelo\nAvailable models:\n' + 'Gemini 4 Hydrogen (Medium)\n'.repeat(60);
process.stderr.write(error);
process.stdout.write(JSON.stringify({ status: 'ERROR', response: '', error }));
process.exitCode = 1;
`;
  try {
    await assert.rejects(quickAI('Revise o pedido.', { agyExe: fakeAgy(dir, script), order: ['gemini'], geminiModel: 'gemini-4-hydrogen', effort: 'medium' }),
      error => /^gemini: invalid model selection:/.test(error.message) && error.message.length < 200);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('IA rápida no Gemini usa o flash e nega escrita e terminal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apo-quick-'));
  try {
    const j = await quickAI('resuma', { agyExe: fakeAgy(dir), order: ['gemini'] });
    assert.equal(j.model, 'gemini-3.8-flash-low');
    assert.deepEqual(j.deny.filter((r) => ['write_file(*)', 'command(*)'].includes(r)).sort(), ['command(*)', 'write_file(*)']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
