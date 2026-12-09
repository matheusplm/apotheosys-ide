(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('terminal');
  const U = window.ApoUtils || {};
  const esc = U.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const post = (m) => vscode.postMessage(m);

  function base(dir) {
    const parts = String(dir).replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || dir;
  }

  function render(state) {
    const shells = state.shells || [];
    const terms = state.terminals || [];
    const snippets = state.snippets || [];
    const folders = state.folders || [];
    const recent = state.recentCwds || [];

    let h = '<div class="side-top"><b>Terminal</b><span>Lançador, terminais abertos e comandos salvos.</span></div>';

    h += '<div class="br-sec">Novo terminal</div><div class="tm-shells">';
    shells.forEach((s) => {
      h += `<button type="button" class="btn tm-shell" data-a="launch" data-id="${esc(s.id)}">${esc(s.name)}</button>`;
    });
    h += '<button type="button" class="btn" data-a="new">Padrão</button>';
    h += '</div>';

    h += '<div class="br-sec">Abertos</div>';
    if (terms.length) {
      h += '<div class="br-list">';
      terms.forEach((t) => {
        const sel = t.active ? ' sel' : '';
        const idx = Number(t.index) || 0;
        const nm = esc(t.name);
        const ic = (a, title, glyph, cls) =>
          `<button type="button" class="linkbtn ${cls || 'tm-ic'}" data-a="${a}" data-index="${idx}" data-terminal-id="${esc(t.terminalId)}" title="${title}" aria-label="${title} ${nm}"><span aria-hidden="true">${glyph}</span></button>`;
        h += `<div class="br-item tm-row"><button type="button" class="linkbtn br-link${sel}" data-a="focus" data-index="${idx}" data-terminal-id="${esc(t.terminalId)}" title="Focar"${t.active ? ' aria-current="true"' : ''}><span aria-hidden="true">${t.active ? '● ' : '○ '}</span>${nm}</button>`;
        h += `<span class="tm-acts">`;
        h += ic('split', 'Dividir', '⫿');
        h += ic('editor', 'Abrir no editor', '⇥');
        h += ic('rename', 'Renomear', '✎');
        h += ic('clear', 'Limpar', '∅');
        h += ic('kill', 'Encerrar', '×', 'br-x');
        h += `</span></div>`;
      });
      h += '</div>';
    } else {
      h += '<div class="br-hint">Nenhum terminal aberto.</div>';
    }

    h += '<div class="br-sec">Comandos salvos</div>';
    if (snippets.length) {
      h += '<div class="br-list">';
      snippets.forEach((s, i) => {
        const lbl = esc(s.label || s.command);
        h += `<div class="br-item tm-row"><button type="button" class="linkbtn br-link" data-a="runSnippet" data-index="${i}" title="Rodar: ${esc(s.command)}"><span aria-hidden="true">▶ </span>${lbl}</button>`;
        h += `<span class="tm-acts"><button type="button" class="linkbtn tm-ic" data-a="runSnippetNew" data-index="${i}" title="Rodar em novo terminal" aria-label="Rodar ${lbl} em novo terminal"><span aria-hidden="true">＋</span></button>`;
        h += `<button type="button" class="linkbtn br-x" data-a="removeSnippet" data-index="${i}" title="Remover" aria-label="Remover comando ${lbl}">×</button></span></div>`;
      });
      h += '</div>';
    } else {
      h += '<div class="br-hint">Salve comandos que você usa sempre.</div>';
    }
    h += '<div class="br-actions"><button type="button" class="btn" data-a="addSnippet">Salvar comando</button></div>';

    const cwds = [];
    folders.forEach((f) => cwds.push({ path: f.path, label: f.name }));
    recent.forEach((p) => { if (!folders.some((f) => f.path === p)) cwds.push({ path: p, label: base(p) }); });
    if (cwds.length) {
      h += '<div class="br-sec">Abrir em pasta</div><div class="br-list">';
      cwds.forEach((c) => {
        h += `<div class="br-item"><button type="button" class="linkbtn br-link" data-a="folder" data-path="${esc(c.path)}" title="${esc(c.path)}"><span aria-hidden="true">📁 </span>${esc(c.label)}</button></div>`;
      });
      h += '</div>';
    }
    h += '<div class="br-actions"><button type="button" class="btn" data-a="folderPick">Escolher pasta…</button></div>';

    if (h === lastHtml) return;
    lastHtml = h;
    const ae = document.activeElement;
    let sig = '';
    if (ae && root.contains(ae) && U.focusSignature) {
      try {
        sig = U.focusSignature(ae);
      } catch {
        sig = '';
      }
    }
    root.innerHTML = h;
    if (sig) {
      let again = null;
      try {
        again = root.querySelector(sig);
      } catch {
        again = null;
      }
      if (again) again.focus({ preventScroll: true });
    }
  }
  let lastHtml = '';

  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const a = b.dataset.a;
    const index = b.dataset.index;
    if (a === 'launch') post({ type: 'launch', id: b.dataset.id });
    else if (a === 'new') post({ type: 'new' });
    else if (['focus', 'kill', 'split', 'editor', 'rename', 'clear'].includes(a)) post({ type: a, index, terminalId: b.dataset.terminalId });
    else if (a === 'runSnippet') post({ type: 'runSnippet', index });
    else if (a === 'runSnippetNew') post({ type: 'runSnippet', index, newTerm: true });
    else if (a === 'addSnippet') post({ type: 'addSnippet' });
    else if (a === 'removeSnippet') post({ type: 'removeSnippet', index });
    else if (a === 'folder') post({ type: 'folder', path: b.dataset.path });
    else if (a === 'folderPick') post({ type: 'folder', path: '__pick__' });
  });

  window.addEventListener('message', (e) => {
    if (e.data && typeof e.data === 'object' && e.data.type === 'state') render(e.data);
  });

  render({ shells: [], terminals: [], snippets: [], folders: [], recentCwds: [] });
  post({ type: 'ready' });
})();
