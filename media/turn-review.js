(() => {
  'use strict';

  const api = acquireVsCodeApi();
  const byId = id => document.getElementById(id);
  const names = { created: 'Novo', modified: 'Alterado', deleted: 'Removido' };
  const marks = { created: '+', modified: '•', deleted: '−' };
  const collator = new Intl.Collator('pt-BR', { numeric: true, sensitivity: 'base' });
  const sizes = ['byte', 'kilobyte', 'megabyte'].map(unit =>
    new Intl.NumberFormat('pt-BR', { style: 'unit', unit, maximumFractionDigits: 1 }));
  const orderKeys = ['name', 'type', 'size', 'status'];
  const saved = api.getState?.() || {};
  const openedFolders = new Set();
  const fullPreview = byId('full-preview');
  const inspector = byId('inspector');
  let entries = [];
  let revision;
  let selected;
  let request = 0;
  let folders = saved.folders !== false;
  let sort = orderKeys.includes(saved.sort) ? saved.sort : 'name';
  let descending = saved.descending === true;
  let focusOnClose;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function send(type) {
    api.postMessage({ type, revision, path: selected, request });
  }

  function compareFiles(a, b) {
    let result = 0;
    if (sort === 'size') {
      const aKnown = Number.isFinite(a.size);
      const bKnown = Number.isFinite(b.size);
      if (aKnown !== bKnown) return aKnown ? -1 : 1;
      if (aKnown) result = a.size - b.size;
    } else if (sort === 'type') result = collator.compare(a.extension || '', b.extension || '');
    else if (sort === 'status') result = collator.compare(names[a.action] || '', names[b.action] || '');
    if (!result) result = collator.compare(a.name, b.name) || collator.compare(a.path, b.path);
    return descending ? -result : result;
  }

  function buildTree(files) {
    const tree = { folders: new Map(), files: [] };
    for (const file of files) {
      const parts = file.directory ? file.directory.split('/') : [];
      let parent = tree;
      for (const part of parts) {
        if (!parent.folders.has(part)) {
          parent.folders.set(part, { name: part, path: parent.path ? `${parent.path}/${part}` : part,
            folders: new Map(), files: [], count: 0 });
        }
        parent = parent.folders.get(part);
        parent.count++;
      }
      parent.files.push(file);
    }
    return tree;
  }

  function fileRow(file) {
    const button = element('button', null, 'file');
    button.type = 'button';
    button.title = `${file.path} · ${names[file.action] || 'Alterado'}`;
    button.dataset.path = file.path;
    button.setAttribute('aria-pressed', String(file.path === selected));
    const name = element('span', file.name, 'file-name');
    if (!folders && file.directory) name.appendChild(element('small', file.directory, 'file-directory'));
    const type = element('span', file.extension || '—', 'file-type');
    const size = element('span', Number.isFinite(file.size) ? sizeText(file.size) : '—', 'file-size');
    const action = Object.hasOwn(names, file.action) ? file.action : 'modified';
    const status = element('span', marks[action], `file-status ${action}`);
    status.setAttribute('role', 'img');
    status.setAttribute('aria-label', names[action]);
    status.title = names[action];
    button.append(status, name, type, size);
    button.addEventListener('click', () => select(file, button));
    return button;
  }

  function appendTree(list, tree, searching) {
    const orderedFolders = [...tree.folders.values()].sort((a, b) => collator.compare(a.name, b.name));
    for (const folder of orderedFolders) {
      const branch = element('details', null, 'folder');
      const summary = element('summary', null, 'folder-row');
      summary.title = folder.path;
      summary.append(element('span', null, 'folder-icon'), element('span', folder.name, 'folder-name'),
        element('span', String(folder.count), 'folder-count'));
      branch.open = searching || openedFolders.has(folder.path);
      branch.addEventListener('toggle', () => {
        if (searching || !branch.isConnected) return;
        if (branch.open) openedFolders.add(folder.path);
        else openedFolders.delete(folder.path);
      });
      const children = element('div', null, 'folder-children');
      appendTree(children, folder, searching);
      branch.append(summary, children);
      list.appendChild(branch);
    }
    for (const file of tree.files.sort(compareFiles)) list.appendChild(fileRow(file));
  }

  function renderFiles({ reveal = false } = {}) {
    const query = byId('filter').value.trim().toLowerCase();
    const filter = byId('kind').value;
    const list = byId('files');
    const scrollTop = list.scrollTop;
    const shown = entries.filter(file => (!filter || file.kind === filter) && file.path.toLowerCase().includes(query));
    list.replaceChildren();
    if (!shown.length) list.appendChild(element('p', 'Nenhum arquivo corresponde ao filtro.', 'muted empty-files'));
    else if (folders) appendTree(list, buildTree(shown), !!query || !!filter);
    else for (const file of shown.sort(compareFiles)) list.appendChild(fileRow(file));
    list.scrollTop = scrollTop;
    if (reveal) list.querySelector('.file[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
  }

  function applyPreferences() {
    byId('folders').setAttribute('aria-pressed', String(folders));
    byId('flat').setAttribute('aria-pressed', String(!folders));
    byId('sort').value = sort;
    const direction = descending ? 'Ordem decrescente' : 'Ordem crescente';
    byId('order').setAttribute('aria-label', direction);
    byId('order').title = direction;
    byId('order').textContent = descending ? '↓' : '↑';
    api.setState?.({ folders, sort, descending });
  }

  function select(file, button) {
    selected = file.path;
    request++;
    if (button) {
      for (const item of byId('files').querySelectorAll('button')) item.setAttribute('aria-pressed', String(item === button));
    } else renderFiles({ reveal: true });
    byId('file-header').hidden = false;
    byId('filename').textContent = file.path.split('/').pop();
    byId('filepath').textContent = file.path;
    byId('diff').hidden = true;
    byId('open').hidden = true;
    byId('expand').hidden = true;
    byId('preview-size').hidden = true;
    byId('preview').replaceChildren();
    byId('message').textContent = 'Carregando arquivo…';
    send('select');
  }

  function sizeText(bytes) {
    const unit = bytes >= 1048576 ? 2 : bytes >= 1024 ? 1 : 0;
    return sizes[unit].format(bytes / 1024 ** unit);
  }

  function setPreviewSize(actual) {
    fullPreview.classList.toggle('actual', actual);
    byId('fit-preview').setAttribute('aria-pressed', String(!actual));
    byId('actual-preview').setAttribute('aria-pressed', String(actual));
  }

  function expandPreview(trigger) {
    if (fullPreview.open) return;
    focusOnClose = trigger;
    setPreviewSize(false);
    byId('full-content').appendChild(inspector);
    fullPreview.showModal();
    byId('close-preview').focus();
  }

  function closePreview() {
    if (fullPreview.open) fullPreview.close();
    if (inspector.parentElement !== byId('preview-home')) byId('preview-home').appendChild(inspector);
    if (focusOnClose?.isConnected && !focusOnClose.hidden) focusOnClose.focus({ preventScroll: true });
    focusOnClose = null;
  }

  function renderSide(label, side) {
    const section = element('section', null, 'revision');
    const heading = element('div', null, 'revision-head');
    heading.appendChild(element('h3', label));
    if (typeof side.size === 'number') heading.appendChild(element('span', sizeText(side.size), 'muted'));
    section.appendChild(heading);
    if (side.state !== 'available') {
      const statuses = {
        absent: 'O arquivo não existia nesta etapa.',
        tooLarge: 'O arquivo excede o limite de prévia.',
        unavailable: 'Conteúdo indisponível para esta etapa.',
      };
      section.appendChild(element('p', statuses[side.state], 'placeholder'));
    } else if (side.kind === 'text') {
      const code = element('pre', side.text || '(arquivo vazio)');
      code.tabIndex = 0;
      code.setAttribute('aria-label', label);
      section.appendChild(code);
      if (side.clipped) section.appendChild(element('p', 'Prévia abreviada. Abra o diff para ver todo o texto.', 'muted'));
    } else if (side.kind === 'binary') {
      section.appendChild(element('p', 'Arquivo binário sem prévia.', 'placeholder'));
    } else {
      const surface = side.kind === 'image'
        ? element('button', null, 'media checkerboard media-zoom')
        : element('div', null, 'media');
      const player = element(side.kind === 'image' ? 'img' : side.kind);
      if (side.kind === 'image') {
        player.alt = `${label} · ${selected}`;
        surface.type = 'button';
        surface.title = 'Ampliar prévia';
        surface.addEventListener('click', () => {
          if (fullPreview.open) setPreviewSize(!fullPreview.classList.contains('actual'));
          else expandPreview(surface);
        });
      } else {
        player.controls = true;
        player.preload = 'metadata';
        player.setAttribute('aria-label', label);
      }
      player.addEventListener('error', () => surface.replaceChildren(element('p', 'Esse formato não pôde ser exibido.', 'placeholder')), { once: true });
      player.src = side.src;
      surface.appendChild(player);
      section.appendChild(surface);
    }
    return section;
  }

  window.addEventListener('message', ({ data }) => {
    if (data?.type === 'files') {
      if (fullPreview.open) closePreview();
      entries = data.files.map(file => {
        const split = file.path.lastIndexOf('/');
        return { ...file, name: file.path.slice(split + 1), directory: split < 0 ? '' : file.path.slice(0, split) };
      });
      revision = data.revision;
      selected = undefined;
      openedFolders.clear();
      byId('filter').value = '';
      byId('kind').value = '';
      const count = `${entries.length} ${entries.length === 1 ? 'arquivo' : 'arquivos'}`;
      byId('turn-meta').textContent = data.finalizedAt ? `${count} · ${new Date(data.finalizedAt).toLocaleString('pt-BR')}` : count;
      const file = entries.find(file => file.path === data.selected) || [...entries].sort(compareFiles)[0];
      if (file) {
        let directory = file.directory;
        while (directory) {
          openedFolders.add(directory);
          const split = directory.lastIndexOf('/');
          directory = split < 0 ? '' : directory.slice(0, split);
        }
        select(file);
      }
      else {
        byId('file-header').hidden = true;
        byId('preview').replaceChildren();
        byId('message').textContent = 'Este turno não registrou alterações.';
        renderFiles();
      }
    } else if (data?.type === 'detail' && data.revision === revision && data.request === request && data.path === selected) {
      byId('message').textContent = data.error || '';
      if (data.error) return;
      byId('diff').hidden = !data.canDiff;
      byId('open').hidden = !data.canOpen;
      const sides = [data.before, data.after];
      byId('expand').hidden = !sides.some(side => side.state === 'available' && side.kind !== 'binary');
      byId('preview-size').hidden = !sides.some(side => side.state === 'available' && (side.kind === 'image' || side.kind === 'video'));
      byId('preview').replaceChildren(
        renderSide('Antes do turno', data.before),
        renderSide(data.after.current ? 'Atual no disco' : 'Ao fim do turno', data.after)
      );
    }
  });
  byId('filter').addEventListener('input', renderFiles);
  byId('kind').addEventListener('change', renderFiles);
  byId('folders').addEventListener('click', () => {
    folders = true;
    applyPreferences();
    renderFiles();
  });
  byId('flat').addEventListener('click', () => {
    folders = false;
    applyPreferences();
    renderFiles();
  });
  byId('sort').addEventListener('change', () => {
    sort = byId('sort').value;
    applyPreferences();
    renderFiles();
  });
  byId('order').addEventListener('click', () => {
    descending = !descending;
    applyPreferences();
    renderFiles();
  });
  byId('diff').addEventListener('click', () => send('diff'));
  byId('open').addEventListener('click', () => send('open'));
  byId('expand').addEventListener('click', () => expandPreview(byId('expand')));
  byId('fit-preview').addEventListener('click', () => setPreviewSize(false));
  byId('actual-preview').addEventListener('click', () => setPreviewSize(true));
  byId('close-preview').addEventListener('click', closePreview);
  fullPreview.addEventListener('close', () => { if (!fullPreview.open) closePreview(); });
  applyPreferences();
  api.postMessage({ type: 'ready' });
})();
