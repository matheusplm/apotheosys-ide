'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function (id, ...args) {
  return id === 'vscode' ? {} : originalLoad.call(this, id, ...args);
};
let HubView;
try {
  ({ HubView } = require('../hub-view'));
} finally {
  Module._load = originalLoad;
}

test('a Central reenvia o estado quando a webview volta a pedir os dados', async () => {
  const state = { providers: [] };
  const messages = [];
  const hub = new HubView({
    hubState: () => state,
    ensureProviders: async () => {},
    refreshUsage: () => {},
  });
  hub.view = {
    visible: true,
    webview: { postMessage: async (message) => { messages.push(message); return true; } },
  };

  await hub.refresh();
  await hub.refresh();
  assert.equal(messages.length, 1);
  hub.openSections.add('ais');
  await hub.onMessage({ type: 'ready' });
  assert.deepEqual(messages, [{ type: 'state', state }, { type: 'state', state }]);
  assert.equal(hub.openSections.size, 0);
});

test('a Central pode tentar enviar novamente após o descarte da mensagem', async () => {
  let deliveries = 0;
  const errors = [];
  const hub = new HubView({
    hubState: () => ({}),
    output: { appendLine: (message) => errors.push(message) },
  });
  hub.view = {
    visible: true,
    webview: {
      async postMessage() {
        deliveries++;
        if (deliveries === 1) return false;
        if (deliveries === 2) throw new Error('webview descartada');
        return true;
      },
    },
  };

  await hub.refresh();
  await hub.refresh();
  await hub.refresh();
  await hub.refresh();
  assert.equal(deliveries, 3);
  assert.deepEqual(errors, ['[central] webview descartada']);
});
