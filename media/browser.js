(function () {
  'use strict';
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('browser');
  const U = window.ApoUtils || {};
  const esc = U.esc || ((s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]));
  const post = (m) => vscode.postMessage(m);

  function label(url) {
    try {
      const u = new URL(url);
      return (u.host + (u.pathname === '/' ? '' : u.pathname)).replace(/\/$/, '');
    } catch {
      return url;
    }
  }

  function render(state) {
    const recent = state.recent || [];
    const sub = state.integrated ? 'Páginas abrem em abas dentro da IDE.' : 'Fora da Apotheosys IDE as páginas abrem no seu navegador padrão.';
    let h = `<div class="side-top"><b>Navegador</b><span>${esc(sub)}</span></div>`;
    h += '<form id="go" class="br-go" role="search"><input id="url" class="br-url" type="text" spellcheck="false" autocomplete="off" placeholder="Endereço ou pesquisa" aria-label="Endereço ou pesquisa"><button type="submit" class="btn primary">Abrir</button></form>';
    if (state.integrated) h += '<div class="br-actions"><button type="button" class="btn" data-a="new">Nova aba</button><button type="button" class="btn" data-a="tabs">Abas abertas</button></div>';
    h += '<div class="br-hint">No chat, escreva <b>@browser</b> para a IA usar estas abas.</div>';
    const profs = state.profiles || [];
    if (state.integrated && profs.length) {
      const active = profs.find((p) => p.active) || profs[0];
      h += '<div class="br-sec">Perfis</div>';
      h += '<div class="br-profiles">';
      profs.forEach((p) => {
        const sel = p.active ? ' sel' : '';
        const del = p.name ? `<button type="button" class="linkbtn br-x" data-a="removeProfile" data-name="${esc(p.name)}" title="Apagar perfil" aria-label="Apagar perfil">×</button>` : '';
        h += `<div class="br-item"><button type="button" class="linkbtn br-link${sel}" data-a="profile" data-name="${esc(p.name)}"${p.active ? ' aria-current="true"' : ''}><span aria-hidden="true">${p.active ? '● ' : '○ '}</span>${esc(p.label)}</button>${del}</div>`;
      });
      h += '</div>';
      h += '<div class="br-actions"><button type="button" class="btn" data-a="newProfile">Novo perfil</button></div>';
      void active;
    }
    const exts = state.extensions || [];
    if (state.integrated) {
      h += '<div class="br-sec">Extensões</div>';
      if (exts.length) {
        h += '<div class="br-list">';
        exts.forEach((e) => {
          h += `<div class="br-item"><span class="br-link" title="${esc(e.path)}">${esc(e.name)}${e.version ? ' <span class="br-dim">' + esc(e.version) + '</span>' : ''}</span><button type="button" class="linkbtn br-x" data-a="removeExtension" data-path="${esc(e.path)}" title="Remover" aria-label="Remover">×</button></div>`;
        });
        h += '</div>';
      } else {
        h += '<div class="br-hint">Nenhuma extensão. Importe as do seu Chrome ou aponte uma pasta.</div>';
      }
      h += '<div class="br-actions"><button type="button" class="btn" data-a="importChrome">Importar do Chrome</button><button type="button" class="btn" data-a="addExtension">Pasta…</button></div>';
    }
    if (recent.length) {
      h += '<div class="br-sec">Recentes</div><div class="br-list">';
      recent.forEach((u) => {
        h += `<div class="br-item"><button type="button" class="linkbtn br-link" data-a="open" data-url="${esc(u)}" title="${esc(u)}">${esc(label(u))}</button><button type="button" class="linkbtn br-x" data-a="forget" data-url="${esc(u)}" title="Remover dos recentes" aria-label="Remover dos recentes">×</button></div>`;
      });
      h += '</div>';
    }
    const focused = document.activeElement && document.activeElement.id === 'url';
    const typed = document.getElementById('url') ? document.getElementById('url').value : '';
    root.innerHTML = h;
    const input = document.getElementById('url');
    input.value = typed;
    if (focused) input.focus();
  }

  root.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('url');
    const url = input.value.trim();
    if (!url) return;
    post({ type: 'open', url, input: url });
  });

  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-a]');
    if (!b) return;
    const a = b.dataset.a;
    if (a === 'new') post({ type: 'open', url: '' });
    else if (a === 'tabs') post({ type: 'tabs' });
    else if (a === 'open') post({ type: 'open', url: b.dataset.url });
    else if (a === 'forget') post({ type: 'forget', url: b.dataset.url });
    else if (a === 'profile') post({ type: 'profile', name: b.dataset.name });
    else if (a === 'newProfile') post({ type: 'newProfile' });
    else if (a === 'removeProfile') post({ type: 'removeProfile', name: b.dataset.name });
    else if (a === 'importChrome') post({ type: 'importChrome' });
    else if (a === 'addExtension') post({ type: 'addExtension' });
    else if (a === 'removeExtension') post({ type: 'removeExtension', path: b.dataset.path });
  });

  window.addEventListener('message', (e) => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'state') render(m);
    if (m.type === 'opened') {
      const input = document.getElementById('url');
      if (input && input.value.trim() === m.input) input.value = '';
    }
  });

  render({ recent: [], integrated: true });
  post({ type: 'ready' });
})();
