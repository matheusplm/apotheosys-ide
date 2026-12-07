'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function createFakeDom() {
  class FakeNode {
    constructor(tagName) {
      this.tagName = String(tagName || '').toUpperCase();
      this.parentNode = null;
      this.children = [];
      this.className = '';
      this._innerHTML = '';
      if (this.tagName === 'TEMPLATE') {
        this.content = new FakeNode('#DOCUMENT-FRAGMENT');
      }
    }

    get innerHTML() {
      if (this.children.length) {
        return this.children.map((c) => c._innerHTML || c.innerHTML).join('');
      }
      return this._innerHTML;
    }

    set innerHTML(val) {
      const html = String(val == null ? '' : val);
      for (const ch of this.children) ch.parentNode = null;
      this.children = [];
      this._innerHTML = html;
      if (this.tagName === 'TEMPLATE') {
        this.content.children = [];
        if (html) {
          const item = new FakeNode('BLOCK');
          item._innerHTML = html;
          item.parentNode = this.content;
          this.content.children.push(item);
        }
      }
    }

    appendChild(node) {
      return this.insertBefore(node, null);
    }

    insertBefore(node, refNode) {
      const list = node.tagName === '#DOCUMENT-FRAGMENT' ? node.children.slice() : [node];
      if (node.tagName === '#DOCUMENT-FRAGMENT') node.children = [];
      const idx = refNode ? this.children.indexOf(refNode) : -1;
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (item.parentNode) item.remove();
        item.parentNode = this;
        if (idx >= 0) this.children.splice(idx + i, 0, item);
        else this.children.push(item);
      }
      return node;
    }

    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
  }

  const document = {
    createElement(tag) {
      return new FakeNode(tag);
    },
  };

  return { FakeNode, document };
}

function loadUiModules() {
  const dom = createFakeDom();
  const windowObj = {};
  const sandbox = {
    window: windowObj,
    document: dom.document,
    Set,
    Map,
    RegExp,
    Number,
    String,
    Math,
    Array,
    Object,
  };
  const root = path.join(__dirname, '..');
  const utilsSrc = fs.readFileSync(path.join(root, 'media', 'shared', 'utils.js'), 'utf8');
  const mdSrc = fs.readFileSync(path.join(root, 'media', 'chat', 'markdown.js'), 'utf8');
  const ctx = vm.createContext(sandbox);
  vm.runInContext(utilsSrc, ctx, { filename: 'media/shared/utils.js' });
  vm.runInContext(mdSrc, ctx, { filename: 'media/chat/markdown.js' });
  return { ApoUtils: windowObj.ApoUtils, ApoMd: windowObj.ApoMd, dom };
}

test('ApoUtils: esc, cssEsc, normText, safeHref, ALLOWED_IMG_MIME e EFF_LABEL', () => {
  const { ApoUtils } = loadUiModules();
  assert.equal(ApoUtils.esc('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.equal(ApoUtils.cssEsc('id.com:especiais[0]'), 'id\\.com\\:especiais\\[0\\]');
  assert.equal(ApoUtils.normText('Ação Rápida e Ótima'), 'acao rapida e otima');

  assert.equal(ApoUtils.safeHref('javascript:alert(1)'), null);
  assert.equal(ApoUtils.safeHref('  JavaScript:alert(1)'), null);
  assert.equal(ApoUtils.safeHref('data:text/html,<script>alert(1)</script>'), null);
  assert.equal(ApoUtils.safeHref('vbscript:msgbox(1)'), null);
  assert.equal(ApoUtils.safeHref('//evil.example/a.js'), null);
  assert.equal(ApoUtils.safeHref('https://exemplo.com/a?x=1&y=2'), 'https://exemplo.com/a?x=1&y=2');
  assert.equal(ApoUtils.safeHref('mailto:contato@exemplo.com'), 'mailto:contato@exemplo.com');
  assert.equal(ApoUtils.safeHref('src/app.js'), 'src/app.js');

  assert.equal(ApoUtils.ALLOWED_IMG_MIME.has('image/svg+xml'), false);
  for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
    assert.equal(ApoUtils.ALLOWED_IMG_MIME.has(mime), true, mime);
  }

  assert.equal(typeof ApoUtils.EFF_LABEL.minimal, 'string');
  assert.ok(ApoUtils.EFF_LABEL.minimal.length > 0);
});

test('ApoMd.inline evita duplo escape em data-href e evita ancora aninhada', () => {
  const { ApoMd } = loadUiModules();

  const withQuery = ApoMd.inline('[busca](https://exemplo.com/q?a=1&b=2)');
  assert.ok(withQuery.includes('data-href="https://exemplo.com/q?a=1&amp;b=2"'));
  assert.equal(withQuery.includes('&amp;amp;'), false);

  const urlInLabel = ApoMd.inline('[https://exemplo.com/um](https://exemplo.com/dois)');
  const openAnchors = urlInLabel.match(/<a\b/g) || [];
  const closeAnchors = urlInLabel.match(/<\/a>/g) || [];
  assert.equal(openAnchors.length, 1);
  assert.equal(closeAnchors.length, 1);
  assert.ok(urlInLabel.includes('data-href="https://exemplo.com/dois"'));
  assert.ok(urlInLabel.includes('>https://exemplo.com/um</a>'));

  const blocked = ApoMd.inline('[clique](javascript:void)');
  assert.equal(blocked, 'clique');
  assert.equal(ApoMd.inline('[clique](javascript:alert(1))').includes('<a'), false);
});

test('ApoMd.md limita profundidade de blockquote e preserva pipes em codigo inline na tabela', () => {
  const { ApoMd } = loadUiModules();

  const deepQuote = '> > > > > > > > nivel profundo';
  const quoteHtml = ApoMd.md(deepQuote);
  const openQuotes = quoteHtml.match(/<blockquote>/g) || [];
  assert.equal(openQuotes.length, 4);
  assert.ok(quoteHtml.includes('nivel profundo'));

  const tableMd = [
    '| Expressao | Resultado |',
    '| --- | --- |',
    '| `a | b` | verdadeiro |',
  ].join('\n');
  const tableHtml = ApoMd.md(tableMd);
  const tds = tableHtml.match(/<td>[\s\S]*?<\/td>/g) || [];
  assert.equal(tds.length, 2);
  assert.equal(tds[0], '<td><code>a | b</code></td>');
  assert.equal(tds[1], '<td>verdadeiro</td>');
});

test('ApoMd.renderStreaming preserva blocos fechados sem recriar DOM anterior', () => {
  const { ApoMd, dom } = loadUiModules();
  const container = dom.document.createElement('div');
  const state = {};

  ApoMd.renderStreaming(container, '# Titulo\n\nPrimeiro paragrafo\n\nSeg', state);
  assert.equal(container.children.length, 3);
  const headingNode = container.children[0];
  const para1Node = container.children[1];
  const tailNode = state.tailEl;
  headingNode.preservedId = 'h1';
  para1Node.preservedId = 'p1';
  assert.ok(headingNode.innerHTML.includes('Titulo'));
  assert.ok(para1Node.innerHTML.includes('Primeiro paragrafo'));
  assert.ok(tailNode.innerHTML.includes('Seg'));

  ApoMd.renderStreaming(container, '# Titulo\n\nPrimeiro paragrafo\n\nSegundo paragrafo\n\nTerceiro', state);
  assert.equal(container.children.length, 4);
  assert.strictEqual(container.children[0], headingNode);
  assert.strictEqual(container.children[1], para1Node);
  assert.equal(container.children[0].preservedId, 'h1');
  assert.equal(container.children[1].preservedId, 'p1');
  assert.strictEqual(state.tailEl, tailNode);
  assert.ok(container.children[2].innerHTML.includes('Segundo paragrafo'));
  assert.ok(tailNode.innerHTML.includes('Terceiro'));

  state.final = true;
  ApoMd.renderStreaming(container, '# Titulo\n\nPrimeiro paragrafo\n\nSegundo paragrafo\n\nTerceiro', state);
  assert.equal(state.tailEl, null);
  assert.equal(container.children.length, 4);
  assert.strictEqual(container.children[0], headingNode);
  assert.strictEqual(container.children[1], para1Node);
  assert.ok(container.children[3].innerHTML.includes('Terceiro'));
});

test('economia do turno: agentes mais baratos e cota de outra IA contam; agente mais caro não', () => {
  const win = {};
  require('vm').runInNewContext(require('fs').readFileSync(require('path').join(__dirname, '..', 'media', 'shared', 'utils.js'), 'utf8'), { window: win, document: { createElement: () => ({}) } });
  const s = win.ApoUtils.turnSavings;
  // orquestrador: 100k tokens por US$ 1 (US$ 0,00001 por token)
  const usage = { input: 100000, costUsd: 1 };
  const r = s(usage, {
    claude: { tokens: 50000, byModel: { haiku: { tokens: 50000, costUsd: 0.05 }, opus: { tokens: 10000, costUsd: 0.5 } } },
    gemini: { tokens: 200000, costIncomplete: true, byModel: { 'gemini-flash': { tokens: 200000, costUsd: 0 } } },
  });
  assert.equal(r.tokens, 250000, 'opus (mais caro) não entra');
  assert.ok(Math.abs(r.savedUsd - (0.5 - 0.05 + 2)) < 1e-9);
  assert.equal(r.otherQuota, 200000);
  assert.equal(s(usage, {}), null);
  // orquestrador sem custo informado: só conta os tokens
  assert.equal(s({ input: 1000 }, { gemini: { tokens: 10, byModel: { x: { tokens: 10 } } } }).savedUsd, null);
});
