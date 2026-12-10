'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');

function createDom() {
  class TextNode {
    constructor(data) {
      this.nodeType = 3;
      this.data = String(data == null ? '' : data);
      this.parentNode = null;
    }
    appendData(s) {
      this.data += String(s);
    }
    get textContent() {
      return this.data;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
  }

  class El {
    constructor(tag) {
      this.tagName = String(tag || '').toUpperCase();
      this.children = [];
      this.parentNode = null;
      this.className = '';
      this._html = '';
      if (this.tagName === 'TEMPLATE') this.content = new El('#FRAGMENT');
    }
    get innerHTML() {
      if (this.children.length) return this.children.map((c) => (c.nodeType === 3 ? c.data : c.outerHTML)).join('');
      return this._html;
    }
    set innerHTML(v) {
      this.children.forEach((c) => (c.parentNode = null));
      this.children = [];
      this._html = String(v == null ? '' : v);
      if (this.tagName === 'TEMPLATE') {
        this.content.children = [];
        if (this._html) {
          const b = new El('BLOCK');
          b._html = this._html;
          b.parentNode = this.content;
          this.content.children.push(b);
        }
      }
    }
    get outerHTML() {
      return this.innerHTML;
    }
    get textContent() {
      if (this.children.length) return this.children.map((c) => c.textContent).join('');
      return this._html.replace(/<[^>]*>/g, '');
    }
    set textContent(v) {
      this.children.forEach((c) => (c.parentNode = null));
      this.children = [];
      this._html = String(v == null ? '' : v);
    }
    appendChild(n) {
      return this.insertBefore(n, null);
    }
    insertBefore(n, ref) {
      const list = n.tagName === '#FRAGMENT' ? n.children.slice() : [n];
      if (n.tagName === '#FRAGMENT') n.children = [];
      let idx = ref ? this.children.indexOf(ref) : -1;
      list.forEach((item) => {
        if (item.parentNode) item.remove();
        item.parentNode = this;
        if (idx >= 0) this.children.splice(idx++, 0, item);
        else this.children.push(item);
      });
      return n;
    }
    remove() {
      if (!this.parentNode) return;
      const i = this.parentNode.children.indexOf(this);
      if (i >= 0) this.parentNode.children.splice(i, 1);
      this.parentNode = null;
    }
    querySelector(sel) {
      if (sel !== 'code') return null;
      if (/<code[\s>]/.test(this._html) && !this.children.length) {
        const pre = this._html.split(/<code[^>]*>/)[0];
        const post = this._html.split('</code>').slice(1).join('</code>');
        const code = new El('CODE');
        const before = new El('RAW');
        before._html = pre;
        const after = new El('RAW');
        after._html = post;
        this._html = '';
        this.appendChild(before);
        this.appendChild(code);
        this.appendChild(after);
        code._wrap = true;
        return code;
      }
      for (const c of this.children) {
        if (c.tagName === 'CODE') return c;
        if (c.querySelector) {
          const r = c.querySelector(sel);
          if (r) return r;
        }
      }
      return null;
    }
  }
  El.prototype.toString = function () {
    return this.innerHTML;
  };
  const RawProto = El.prototype;
  Object.defineProperty(RawProto, 'outerHTML', {
    get() {
      if (this.tagName === 'RAW' || this.tagName === 'BLOCK') return this.innerHTML;
      if (this.tagName === 'CODE') return '<code>' + this.children.map((c) => (c.nodeType === 3 ? escHtml(c.data) : c.outerHTML)).join('') + '</code>';
      return this.innerHTML;
    },
  });
  function escHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  }
  const document = {
    createElement: (t) => new El(t),
    createTextNode: (d) => new TextNode(d),
  };
  return { document, El, TextNode };
}

function loadUi(opts) {
  const dom = createDom();
  const win = {};
  const doc = opts && opts.noTextNodes ? { createElement: dom.document.createElement } : dom.document;
  const ctx = vm.createContext({ window: win, document: doc, Set, Map, RegExp, Number, String, Math, Array, Object });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'media', 'shared', 'utils.js'), 'utf8'), ctx, { filename: 'utils.js' });
  vm.runInContext(fs.readFileSync(path.join(ROOT, 'media', 'chat', 'markdown.js'), 'utf8'), ctx, { filename: 'markdown.js' });
  return { U: win.ApoUtils, Md: win.ApoMd, dom };
}

test('quotaText diz "esgotado" (nunca "sem limite") e porcentagem quando ha cota', () => {
  const { U } = loadUi();
  assert.equal(U.quotaText({ exhausted: true, until: 'às 14:00' }), 'esgotado, volta às 14:00');
  assert.equal(U.quotaText({ exhausted: true }), 'esgotado');
  assert.equal(U.quotaText({ utilization: 0.456 }), '46%');
  assert.equal(U.quotaText({ utilization: 7 }), '100%');
  assert.equal(U.quotaText({ utilization: 'x' }), '0%');
  assert.equal(U.quotaText(null), '');
  for (const f of ['hub.js', 'side.js', 'main.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'media', f), 'utf8');
    assert.equal(/'sem limite'/.test(src), false, `${f} ainda usa "sem limite" para cota esgotada`);
  }
});

test('cota do Codex mostra o restante e o uso com a barra no mesmo sentido do /status', () => {
  const { U } = loadUi();
  const { parseGptRateLimits } = require('../providers');
  const { windows: [five, week] } = parseGptRateLimits({
    rateLimits: {
      primary: { usedPercent: 67, windowDurationMins: 300 },
      secondary: { usedPercent: 33, windowDurationMins: 10080 },
    },
  });
  assert.equal(five.utilization, 0.67);
  assert.equal(U.quotaText(five, 'gpt'), '33% restante · 67% usado');
  assert.equal(U.quotaText(week, 'gpt'), '67% restante · 33% usado');
  assert.equal(U.quotaDisplay(five.utilization, 'gpt').shortText, '33% restante');
  assert.equal(U.quotaDisplay(0, 'gpt').detailText, '100% restante · 0% usado');
  assert.equal(U.quotaDisplay(1, 'gpt').detailText, '0% restante · 100% usado');

  const bars = [];
  const html = U.accountsHtml({
    id: 'gpt', status: 'connected', accounts: [{ id: 'machine', label: 'Conta', inUse: true, five: five.utilization, week: week.utilization }],
  }, (used, fill) => { bars.push([Math.round(used * 100), Math.round(fill * 100)]); return ''; });
  assert.match(html, /33% restante · 67% usado/);
  assert.match(html, /67% restante · 33% usado/);
  assert.deepEqual(bars, [[67, 33], [33, 67]]);
});

test('isSafeImageSrc aceita so png/jpeg/webp/gif em data: e bloqueia svg e esquemas perigosos', () => {
  const { U } = loadUi();
  assert.equal(U.isSafeImageSrc('data:image/png;base64,iVBORw0KGgo='), true);
  assert.equal(U.isSafeImageSrc('data:image/webp;base64,UklGR'), true);
  assert.equal(U.isSafeImageSrc('data:image/svg+xml;base64,PHN2Zz4='), false);
  assert.equal(U.isSafeImageSrc('data:text/html;base64,PGI+'), false);
  assert.equal(U.isSafeImageSrc('javascript:alert(1)'), false);
  assert.equal(U.isSafeImageSrc('http://inseguro/x.png'), false);
  assert.equal(U.isSafeImageSrc('https://ok.example/x.png'), true);
  assert.equal(U.isSafeImageSrc('https://ok.example/x.png\u0000'), false);
  assert.equal(U.isSafeImageSrc(''), false);
});

test('archiveCount arquiva em blocos e nunca esvazia a conversa', () => {
  const { U } = loadUi();
  assert.equal(U.archiveCount(100, 160, 60), 0);
  assert.equal(U.archiveCount(160, 160, 60), 0);
  assert.equal(U.archiveCount(161, 160, 60), 60);
  assert.equal(U.archiveCount(400, 160, 60), 240);
  assert.equal(U.archiveCount(3, 1, 60), 2);
});

test('focusSignature monta seletor estavel ignorando data-on', () => {
  const { U } = loadUi();
  const node = { tagName: 'BUTTON', dataset: { kb: 'ruleToggle', id: 'a"b', on: 'true' } };
  const sig = U.focusSignature(node);
  assert.ok(sig.startsWith('button'));
  assert.ok(sig.includes('[data-kb="ruleToggle"]'));
  assert.ok(sig.includes('[data-id="a\\"b"]'));
  assert.equal(sig.includes('data-on'), false);
  assert.equal(U.focusSignature({ tagName: 'DIV', dataset: {} }), '');
  assert.equal(U.focusSignature({ tagName: 'BUTTON', dataset: { settingNum: 'x' } }), 'button[data-setting-num="x"]');
});

test('openFenceParts separa linhas fechadas da parcial e esconde fence de fechamento pela metade', () => {
  const { Md } = loadUi();
  assert.equal(Md.openFenceParts('texto normal'), null);
  assert.equal(Md.openFenceParts('```js'), null, 'linha de abertura ainda sem quebra');
  const a = Md.openFenceParts('```js\nconst a = 1;\nconst b');
  assert.equal(a.lang, 'js');
  assert.equal(a.committed, 'const a = 1;');
  assert.equal(a.partial, 'const b');
  const b = Md.openFenceParts('```js\nlinha\n``');
  assert.equal(b.partial, '', 'possivel fechamento nao aparece como codigo');
  assert.equal(Md.openFenceParts('```\nx\n```'), null, 'bloco ja fechado nao e tratado como vivo');
});

test('renderStreaming anexa codigo de bloco aberto sem recriar o DOM a cada chunk', () => {
  const { Md, dom } = loadUi();
  const container = dom.document.createElement('div');
  const state = {};
  let src = 'Intro\n\n```js\n';
  Md.renderStreaming(container, src, state);
  assert.ok(state.live, 'entrou no modo de codigo vivo');
  const node = state.live.committedNode;
  for (let i = 0; i < 200; i++) {
    src += `linha ${i} <b>\n`;
    Md.renderStreaming(container, src, state);
    assert.strictEqual(state.live.committedNode, node, 'mesmo no de texto reaproveitado');
  }
  assert.ok(node.data.includes('linha 199 <b>'));
  assert.equal(node.data.split('\n').length, 200);
  src += '```\n\nFim.';
  Md.renderStreaming(container, src, state);
  assert.equal(state.live, null, 'fechou o bloco e saiu do modo vivo');
  state.final = true;
  Md.renderStreaming(container, src, state);
  const html = container.innerHTML;
  assert.ok(html.includes('linha 199 &lt;b&gt;'), 'conteudo escapado no resultado final');
  assert.ok(html.includes('Fim.'));
  assert.equal(html.includes('<b>'), false);
});

test('renderStreaming sem createTextNode cai no caminho antigo e continua correto', () => {
  const { Md, dom } = loadUi({ noTextNodes: true });
  const container = dom.document.createElement('div');
  const state = {};
  Md.renderStreaming(container, '```py\nprint(1)\n', state);
  assert.equal(state.live, null);
  assert.ok(state.tailEl.innerHTML.includes('print(1)'));
});

test('markdown continua escapando HTML vindo da IA e bloqueando links perigosos', () => {
  const { Md } = loadUi();
  const html = Md.md('<img src=x onerror=alert(1)> **ok** [x](javascript:alert(1)) `<script>`');
  assert.equal(/<img|<script/i.test(html), false);
  assert.ok(html.includes('&lt;img'));
  assert.equal(html.includes('javascript:'), false);
  const code = Md.md('```"><svg onload=1>\nx\n```');
  assert.equal(/<svg/i.test(code), false);
});

test('browser-view so abre http(s), e file/about apenas no navegador integrado', () => {
  const originalLoad = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'vscode') return { window: {}, commands: {}, env: {}, Uri: {} };
    return originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[require.resolve('../browser-view')];
    const { normalizeUrl, canOpenUrl } = require('../browser-view');
    assert.equal(canOpenUrl(normalizeUrl('exemplo.com'), false), true);
    assert.equal(canOpenUrl(normalizeUrl('localhost:3000'), false), true);
    assert.equal(canOpenUrl(normalizeUrl('busca qualquer'), false), true);
    assert.equal(canOpenUrl('file:///C:/x/payload.bat', false), false);
    assert.equal(canOpenUrl('file:///C:/x/index.html', true), true);
    assert.equal(canOpenUrl('vscode://ext/acao', true), false);
    assert.equal(canOpenUrl('javascript://%0aalert(1)', true), false);
    assert.equal(canOpenUrl('about:blank', true), true);
    assert.equal(canOpenUrl('about:blank', false), false);
    assert.equal(canOpenUrl('', true), true);
    assert.equal(canOpenUrl('', false), false);
  } finally {
    Module._load = originalLoad;
  }
});

test('webviews nao usam style inline (bloqueado pela CSP) e todo listener de message checa objeto', () => {
  const files = ['main.js', 'hub.js', 'rules.js', 'side.js', 'terminal.js', 'browser.js', 'git-graph.js'];
  for (const f of files) {
    const src = fs.readFileSync(path.join(ROOT, 'media', f), 'utf8');
    assert.equal(/\sstyle="/.test(src), false, `${f} tem style="..." inline`);
    const listeners = src.split("addEventListener('message'").slice(1);
    assert.ok(listeners.length >= 1, `${f} sem listener de message`);
    for (const body of listeners) {
      const head = body.slice(0, 220);
      assert.ok(/typeof [\w.]+ (!==|===) 'object'/.test(head), `${f}: listener de message sem guarda de objeto`);
    }
  }
});

test('hosts das webviews ignoram mensagens que nao sao objeto', () => {
  for (const f of ['hub-view.js', 'rules-panel.js', 'side-views.js', 'git-graph-panel.js', 'terminal-view.js', 'browser-view.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.ok(/typeof m !== 'object'/.test(src), `${f} sem guarda de mensagem`);
    assert.ok(/script-src 'nonce-\$\{nonce\}'/.test(src) || /script-src 'nonce-/.test(src), `${f} sem CSP com nonce`);
  }
});
