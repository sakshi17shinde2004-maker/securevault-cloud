(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  // Always escape server data before putting it in HTML (file names are user controlled -> XSS)
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = b => b < 1024 ? b + ' B' : b < 1048576 ? (b / 1024).toFixed(1) + ' KB' : (b / 1048576).toFixed(2) + ' MB';
  const fmtDate = s => s ? new Date(s + 'Z').toLocaleString() : '';

  const ICONS = {
    pdf: ['bi-file-earmark-pdf', 'c-red'], png: ['bi-file-earmark-image', 'c-violet'], jpg: ['bi-file-earmark-image', 'c-violet'],
    jpeg: ['bi-file-earmark-image', 'c-violet'], gif: ['bi-file-earmark-image', 'c-violet'],
    docx: ['bi-file-earmark-word', 'c-blue'], xlsx: ['bi-file-earmark-spreadsheet', 'c-green'], csv: ['bi-file-earmark-spreadsheet', 'c-green'],
    pptx: ['bi-file-earmark-slides', 'c-orange'], zip: ['bi-file-earmark-zip', 'c-amber'], txt: ['bi-file-earmark-text', 'c-gray'],
  };
  const iconFor = ext => ICONS[ext] || ['bi-file-earmark', 'c-gray'];
  const TITLES = { files: 'My files', vault: 'Secure vault', trash: 'Recycle bin', logs: 'Activity', admin: 'Admin', profile: 'Profile & settings' };

  let token = localStorage.getItem('sv_token');
  let me = null, avatarUrl = null;
  let vaultToken = null, vaultTimer = null;
  let greetNext = false, welcomeNext = false;      // set right after an explicit login / new registration
  let currentFolder = null, folderPath = [], nameCallback = null;
  const modal = new bootstrap.Modal('#modal');

  /* ---------------- helpers ---------------- */
  function toast(msg, type = 'success') {
    const d = document.createElement('div');
    d.className = `alert alert-${type} shadow-sm py-2 mb-2`;
    d.textContent = msg;
    $('#toast-area').appendChild(d);
    setTimeout(() => d.remove(), 4500);
  }

  async function api(path, { method = 'GET', body, form, raw } = {}) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (vaultToken) headers['X-Vault-Token'] = vaultToken;
    let payload;
    if (form) payload = form;
    else if (body) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
    const r = await fetch('/api' + path, { method, headers, body: payload });
    if (!r.ok) {
      let msg = 'Error ' + r.status;
      try {
        const j = await r.json();
        msg = typeof j.detail === 'string' ? j.detail : (j.detail || []).map(d => d.msg).join('; ');
      } catch { /* ignore */ }
      if (r.status === 401 && token && !path.startsWith('/auth/login')) logout();
      if (r.status === 403 && /vault is locked/i.test(msg)) lockVault();
      throw new Error(msg);
    }
    if (raw) return r;
    return r.status === 204 ? null : r.json();
  }

  async function saveBlob(path, name) {
    const r = await api(path, { raw: true });
    const url = URL.createObjectURL(await r.blob());
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /* ---------------- theme (light / dark / system) ---------------- */
  const media = matchMedia('(prefers-color-scheme: dark)');
  let themePref = localStorage.getItem('sv_theme') || 'system';
  function applyTheme() {
    const dark = themePref === 'dark' || (themePref === 'system' && media.matches);
    document.documentElement.setAttribute('data-bs-theme', dark ? 'dark' : 'light');
    $$('.theme-icon').forEach(i => { i.className = 'bi theme-icon ' + (dark ? 'bi-sun' : 'bi-moon-stars'); });
    $$('[data-theme-pref]').forEach(b => b.classList.toggle('active', b.dataset.themePref === themePref));
  }
  function setTheme(pref) { themePref = pref; localStorage.setItem('sv_theme', pref); applyTheme(); }
  media.addEventListener('change', () => { if (themePref === 'system') applyTheme(); });
  $$('.theme-toggle').forEach(b => b.onclick = () =>
    setTheme(document.documentElement.getAttribute('data-bs-theme') === 'dark' ? 'light' : 'dark'));
  $$('[data-theme-pref]').forEach(b => b.onclick = () => setTheme(b.dataset.themePref));
  applyTheme();

  /* ---------------- auth ---------------- */
  $$('[data-auth]').forEach(b => b.onclick = () => {
    $$('[data-auth]').forEach(x => x.classList.toggle('active', x === b));
    $('#login-form').classList.toggle('d-none', b.dataset.auth !== 'login');
    $('#register-form').classList.toggle('d-none', b.dataset.auth !== 'register');
    $('#auth-error').classList.add('d-none');
  });
  const authError = m => { const e = $('#auth-error'); e.textContent = m; e.classList.remove('d-none'); };

  $('#login-form').onsubmit = async e => {
    e.preventDefault();
    try {
      const d = await api('/auth/login', { method: 'POST', body: { username: $('#login-user').value.trim(), password: $('#login-pass').value } });
      token = d.access_token; localStorage.setItem('sv_token', token);
      $('#login-pass').value = '';
      greetNext = true;
      await enterApp();
    } catch (err) { authError(err.message); }
  };
  $('#register-form').onsubmit = async e => {
    e.preventDefault();
    const username = $('#reg-user').value.trim(), password = $('#reg-pass').value;
    try {
      await api('/auth/register', { method: 'POST', body: { username, email: $('#reg-email').value.trim(), password } });
      const d = await api('/auth/login', { method: 'POST', body: { username, password } });   // sign in automatically
      token = d.access_token; localStorage.setItem('sv_token', token);
      e.target.reset(); welcomeNext = true;
      await enterApp();
    } catch (err) { authError(err.message); }
  };
  function logout() {
    token = null; me = null; currentFolder = null; folderPath = [];
    localStorage.removeItem('sv_token'); lockVault();
    if (avatarUrl) { URL.revokeObjectURL(avatarUrl); avatarUrl = null; }
    $('#app-view').classList.add('d-none'); $('#auth-view').classList.remove('d-none');
  }
  $('#logout').onclick = logout;

  async function enterApp() {
    me = await api('/auth/me');
    $('#auth-view').classList.add('d-none'); $('#app-view').classList.remove('d-none');
    await loadAvatar();
    renderMe();
    showTab('files');
    if (welcomeNext) showWelcome().catch(() => { });
    else if (greetNext) toast(greeting(), 'info');
    welcomeNext = greetNext = false;
    notifyDecisions().catch(() => { });
    if (me.role === 'ADMIN') refreshReqBadge().catch(() => { });
  }

  /* ---------------- profile rendering, greeting, welcome ---------------- */
  const displayName = () => me.display_name || me.username;
  function greeting() {
    const h = new Date().getHours();
    const g = h < 5 ? 'Hello' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : h < 21 ? 'Good evening' : 'Hello';
    return `${g}, ${displayName()}`;
  }
  async function showWelcome() {
    let bonuses = [];
    try { bonuses = (await api('/storage')).bonuses || []; } catch { /* optional */ }
    const mb = k => (bonuses.find(b => b.kind === k) || {}).mb;
    const tag = k => mb(k) ? ` <span class="badge-soft ms-1">+${mb(k)} MB</span>` : '';
    $('#modal-title').textContent = `Welcome to SecureVault, ${displayName()}!`;
    $('#modal-body').dataset.fid = ''; $('#modal-body').dataset.fname = '';
    const step = (tab, icon, title, text) => `<button class="btn btn-ghost text-start p-3 d-flex gap-3 align-items-center" data-tab="${tab}" data-bs-dismiss="modal">
      <i class="bi ${icon} fs-4" style="color:var(--brand)"></i><span><b>${title}</b><span class="d-block small text-muted">${text}</span></span></button>`;
    $('#modal-body').innerHTML = `<p class="text-muted">Your private vault is ready. Three good first steps earn you bonus storage:</p>
      <div class="d-grid gap-2">
        ${step('files', 'bi-cloud-arrow-up', 'Upload your first file' + tag('first_upload'), 'Drag it onto the upload box.')}
        ${step('vault', 'bi-safe2', 'Create your Vault PIN' + tag('vault_pin'), 'Keep your most sensitive files extra safe.')}
        ${step('profile', 'bi-person-circle', 'Add a profile photo' + tag('profile_photo'), 'Make the account yours.')}
      </div>
      <p class="small text-muted mt-3 mb-0">You start with ${fmtSize(me.quota_bytes)} of storage.</p>`;
    modal.show();
  }
  function renderAvatars() {
    $$('.avatar').forEach(a => {
      if (avatarUrl) { a.style.backgroundImage = `url("${avatarUrl}")`; a.textContent = ''; }
      else { a.style.backgroundImage = ''; a.textContent = me ? (displayName().trim()[0] || '?').toUpperCase() : ''; }
    });
  }
  async function loadAvatar() {
    if (avatarUrl) { URL.revokeObjectURL(avatarUrl); avatarUrl = null; }
    if (me && me.has_avatar) {
      try { avatarUrl = URL.createObjectURL(await (await api('/profile/avatar', { raw: true })).blob()); } catch { avatarUrl = null; }
    }
  }
  function renderQuota() {
    const pct = Math.min(100, me.used_bytes / me.quota_bytes * 100);
    $('#ring').style.setProperty('--pct', pct.toFixed(1));
    $('#ring-pct').textContent = Math.round(pct) + '%';
    $('#quota-text').textContent = `${fmtSize(me.used_bytes)} of ${fmtSize(me.quota_bytes)}`;
    $('#pf-storage').textContent = `${fmtSize(me.used_bytes)} used of ${fmtSize(me.quota_bytes)} (${pct.toFixed(1)}%)`;
    const bar = $('#pf-bar'); bar.style.width = pct + '%';
    bar.className = 'progress-bar ' + (pct > 90 ? 'bg-danger' : pct > 70 ? 'bg-warning' : 'bg-primary');
  }
  function renderMe() {
    const name = displayName();
    $('#who-name').textContent = name; $('#who-role').textContent = me.role;
    $('#dd-name').textContent = name; $('#dd-email').textContent = me.email;
    $('#hello').textContent = greeting();
    $('#pf-display').value = me.display_name || ''; $('#pf-username').value = me.username; $('#pf-email').value = me.email;
    $('#pf-role').textContent = me.role;
    $('#admin-nav').classList.toggle('d-none', me.role !== 'ADMIN');
    renderAvatars(); renderQuota();
  }
  // Replace `me` and tell the user when their quota grew (bonus or admin approval)
  function setMe(next) {
    const prev = me ? me.quota_bytes : null;
    me = next;
    if (prev !== null && next.quota_bytes > prev) toast(`Your storage increased by ${fmtSize(next.quota_bytes - prev)}`);
  }
  async function refreshQuota() { setMe(await api('/auth/me')); renderQuota(); }

  /* ---------------- tabs & sidebar ---------------- */
  const loaders = {
    files: loadFiles, vault: loadVault, trash: loadTrash, logs: loadLogs, admin: loadAdmin,
    profile: async () => { renderMe(); await loadStorageInfo(); },
  };
  function showTab(name) {
    $$('.side-link').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
    $$('.tab-section').forEach(s => s.classList.toggle('d-none', s.id !== 'tab-' + name));
    $('#page-title').textContent = TITLES[name];
    closeSidebar();
    refreshQuota().catch(() => { });
    loaders[name]().catch(err => toast(err.message, 'danger'));
  }
  document.addEventListener('click', e => {
    const t = e.target.closest('[data-tab]');
    if (t && me) showTab(t.dataset.tab);
  });
  const closeSidebar = () => { $('#sidebar').classList.remove('open'); $('#scrim').classList.remove('show'); };
  $('#menu-btn').onclick = () => { $('#sidebar').classList.add('open'); $('#scrim').classList.add('show'); };
  $('#scrim').onclick = closeSidebar;

  /* ---------------- files & folders ---------------- */
  function iconBtn(act, icon, title, f, cls = '') {
    return `<button class="icon-btn ${cls}" data-act="${act}" data-id="${f.id}" data-name="${esc(f.name)}" title="${title}" aria-label="${title}"><i class="bi ${icon}"></i></button>`;
  }
  // "more" menu (three dots) keeps every row clean: only the 1-2 main actions are visible
  function moreMenu(f, items) {
    return `<div class="dropdown d-inline-block"><button class="icon-btn" data-bs-toggle="dropdown" data-bs-popper-config='{"strategy":"fixed"}' aria-expanded="false" title="More actions" aria-label="More actions"><i class="bi bi-three-dots-vertical"></i></button>
      <ul class="dropdown-menu dropdown-menu-end">${items.map(([act, icon, label, cls]) =>
      `<li><button class="dropdown-item ${cls || ''}" data-act="${act}" data-id="${f.id}" data-name="${esc(f.name)}"><i class="bi ${icon}"></i>${label}</button></li>`).join('')}</ul></div>`;
  }
  function fileRow(f, mode) {
    let actions;
    if (mode === 'trash') actions = iconBtn('restore', 'bi-arrow-counterclockwise', 'Restore', f, 'good') + iconBtn('purge', 'bi-x-octagon', 'Delete forever', f, 'danger');
    else if (mode === 'files') actions = iconBtn('download', 'bi-download', 'Download', f) + iconBtn('share', 'bi-share', 'Share link', f) +
      moreMenu(f, [['versions', 'bi-clock-history', 'Version history'], ['movefile', 'bi-folder-symlink', 'Move to folder'],
      ['tovault', 'bi-safe2', 'Move to vault'], ['delete', 'bi-trash3', 'Move to Recycle bin', 'text-danger']]);
    else actions = iconBtn('download', 'bi-download', 'Download', f) +
      moreMenu(f, [['versions', 'bi-clock-history', 'Version history'], ['fromvault', 'bi-box-arrow-up', 'Move out of vault'],
      ['delete', 'bi-trash3', 'Move to Recycle bin', 'text-danger']]);
    const [icon, cls] = iconFor(f.extension);
    const sub = mode === 'trash' ? esc(f.category) : `${esc(f.category)} &middot; v${f.version}`;
    const when = mode === 'trash' ? fmtDate(f.deleted_at) : fmtDate(f.created_at);
    return `<tr><td><div class="fcell"><span class="ftile ${cls}"><i class="bi ${icon}"></i></span>
      <div class="min-w-0"><div class="fname" title="${esc(f.name)}">${esc(f.name)}</div><div class="fsub">${sub}</div></div></div></td>
      <td class="d-none d-md-table-cell">${fmtSize(f.size)}</td><td class="d-none d-lg-table-cell">${when}</td>
      <td class="text-end text-nowrap"><span class="act">${actions}</span></td></tr>`;
  }
  function folderRow(fd) {
    const n = (c, w) => `${c} ${w}${c === 1 ? '' : 's'}`;
    return `<tr class="folder-row" data-open-folder="${fd.id}" tabindex="0"><td><div class="fcell"><span class="ftile c-amber"><i class="bi bi-folder-fill"></i></span>
      <div class="min-w-0"><div class="fname" title="${esc(fd.name)}">${esc(fd.name)}</div><div class="fsub">${n(fd.file_count, 'file')} &middot; ${n(fd.folder_count, 'folder')}</div></div></div></td>
      <td class="d-none d-md-table-cell text-muted">&mdash;</td><td class="d-none d-lg-table-cell">${fmtDate(fd.created_at)}</td>
      <td class="text-end text-nowrap"><span class="act">${iconBtn('rename-folder', 'bi-pencil', 'Rename folder', fd)}${iconBtn('delete-folder', 'bi-trash3', 'Delete empty folder', fd, 'danger')}</span></td></tr>`;
  }
  const empty = (text, icon = 'bi-inbox') => `<tr><td colspan="4" class="text-center text-muted py-5"><i class="bi ${icon} fs-2 d-block mb-1"></i>${text}</td></tr>`;

  function renderCrumbs(path, searching) {
    const el = $('#crumbs');
    if (searching) { el.innerHTML = '<li class="breadcrumb-item active">Search results (all folders)</li>'; return; }
    const items = [{ id: null, name: 'My files' }, ...path];
    el.innerHTML = items.map((p, i) => i === items.length - 1
      ? `<li class="breadcrumb-item active" aria-current="page">${esc(p.name)}</li>`
      : `<li class="breadcrumb-item"><button class="btn btn-link p-0 align-baseline" data-folder="${p.id ?? ''}">${esc(p.name)}</button></li>`).join('');
  }

  async function loadFiles() {
    const q = $('#search').value.trim(), cat = $('#cat').value;
    const searching = !!(q || cat);
    let folders = [], files;
    if (searching) {
      const qs = new URLSearchParams(); if (q) qs.set('q', q); if (cat) qs.set('category', cat);
      files = await api('/files?' + qs);
    } else {
      let d;
      try { d = await api('/browse' + (currentFolder != null ? `?folder_id=${currentFolder}` : '')); }
      catch (err) { if (currentFolder == null) throw err; currentFolder = null; d = await api('/browse'); }
      folders = d.folders; files = d.files; folderPath = d.path;
    }
    renderCrumbs(folderPath, searching);
    $('#drop-target').textContent = 'Uploading to: ' + ['My files', ...folderPath.map(p => p.name)].join(' / ');
    const left = Math.max(0, me.quota_bytes - me.used_bytes);
    $('#file-stats').innerHTML = [['bi-files', searching ? 'Matches' : 'Files here', files.length], ['bi-hdd', 'Storage used', fmtSize(me.used_bytes)], ['bi-hourglass-split', 'Space left', fmtSize(left)]]
      .map(([i, k, v]) => `<div class="col-sm-4"><div class="card stat"><span class="tile"><i class="bi ${i}"></i></span><div><div class="k">${k}</div><div class="v">${esc(v)}</div></div></div></div>`).join('');
    $('#files-body').innerHTML = (folders.length || files.length)
      ? folders.map(folderRow).join('') + files.map(f => fileRow(f, 'files')).join('')
      : empty(searching ? 'No files match your search.' : 'This folder is empty. Drop a file above.', 'bi-folder2-open');
  }
  let searchTimer;
  $('#search').oninput = () => { clearTimeout(searchTimer); searchTimer = setTimeout(() => loadFiles().catch(e => toast(e.message, 'danger')), 300); };
  $('#cat').onchange = () => loadFiles().catch(e => toast(e.message, 'danger'));

  // open a folder / jump to a breadcrumb
  document.addEventListener('click', e => {
    if (e.target.closest('[data-act]') || e.target.closest('.dropdown-menu')) return;
    const row = e.target.closest('[data-open-folder]');
    const crumb = e.target.closest('[data-folder]');
    if (row) currentFolder = +row.dataset.openFolder;
    else if (crumb) currentFolder = crumb.dataset.folder === '' ? null : +crumb.dataset.folder;
    else return;
    loadFiles().catch(err => toast(err.message, 'danger'));
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('folder-row')) e.target.click();
  });

  /* simple name dialog used for "New folder" and "Rename" */
  function openNameModal(title, initial, onSubmit) {
    nameCallback = onSubmit;
    $('#modal-title').textContent = title;
    $('#modal-body').dataset.fid = ''; $('#modal-body').dataset.fname = '';
    $('#modal-body').innerHTML = `<form id="name-form"><input class="form-control" id="name-input" maxlength="60" value="${esc(initial)}" placeholder="Folder name" required>
      <div class="form-text">No slashes. Folders can be nested up to 4 levels.</div><button class="btn btn-sv mt-3">Save</button></form>`;
    modal.show();
  }
  $('#modal').addEventListener('shown.bs.modal', () => { const i = $('#name-input'); if (i) i.focus(); });
  $('#new-folder').onclick = () => openNameModal('New folder', '', async name => {
    await api('/folders', { method: 'POST', body: { name, parent_id: currentFolder } });
    toast('Folder created'); await loadFiles();
  });

  async function openMove(id, name) {
    const list = await api('/folders');
    const row = (fid, label, depth) => `<button class="list-group-item list-group-item-action d-flex align-items-center gap-2" style="padding-left:${12 + depth * 18}px" data-m="move-to" data-folder="${fid}"><i class="bi ${fid === '' ? 'bi-house' : 'bi-folder'}"></i>${esc(label)}</button>`;
    $('#modal-title').textContent = `Move "${name}"`;
    $('#modal-body').innerHTML = `<div class="list-group">${row('', 'My files (top level)', 0)}${list.map(f => row(f.id, f.name, f.depth)).join('')}</div>` +
      (list.length ? '' : '<p class="small text-muted mt-2 mb-0">You have no folders yet. Use "New folder" first.</p>');
    $('#modal-body').dataset.fid = id; $('#modal-body').dataset.fname = name;
    modal.show();
  }

  /* drag & drop / click upload (normal files and vault) */
  async function uploadMany(files, path, extra, tab) {
    let ok = 0;
    for (const f of files) {
      const fd = new FormData(); fd.append('file', f);
      for (const [k, v] of Object.entries(extra ? extra() : {})) if (v !== null && v !== undefined) fd.append(k, v);
      try { await api(path, { method: 'POST', form: fd }); ok++; }
      catch (err) { toast(`${f.name}: ${err.message}`, 'danger'); }
    }
    if (ok) toast(ok === 1 ? 'File uploaded' : `${ok} files uploaded`);
    showTab(tab);
  }
  function wireDrop(zoneSel, inputSel, path, extra, tab) {
    const dz = $(zoneSel), input = $(inputSel);
    dz.onclick = () => input.click();
    dz.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('drag'); }));
    ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('drag'); }));
    dz.addEventListener('drop', e => uploadMany([...e.dataTransfer.files], path, extra, tab));
    input.onchange = () => { uploadMany([...input.files], path, extra, tab); input.value = ''; };
  }
  wireDrop('#dropzone', '#upload-file', '/files/upload', () => ({ allow_duplicate: $('#upload-dup').checked ? 'true' : 'false', folder_id: currentFolder }), 'files');
  wireDrop('#vault-drop', '#vault-file', '/vault/upload', () => ({}), 'vault');

  async function loadTrash() {
    const list = await api('/trash');
    $('#trash-body').innerHTML = list.length ? list.map(f => fileRow(f, 'trash')).join('') : empty('The recycle bin is empty.', 'bi-recycle');
  }
  async function loadLogs() {
    const rows = await api('/me/logs?limit=100');
    $('#logs-body').innerHTML = rows.map(r => `<tr><td class="text-nowrap">${fmtDate(r.created_at)}</td><td><span class="badge-soft">${esc(r.action)}</span></td><td>${esc(r.detail)}</td><td>${esc(r.ip)}</td></tr>`).join('') || empty('No activity yet.', 'bi-activity');
  }

  /* ---------------- vault ---------------- */
  function lockVault() {
    vaultToken = null; clearTimeout(vaultTimer);
    if (me && !$('#tab-vault').classList.contains('d-none')) loadVault().catch(() => { });
  }
  async function loadVault() {
    const st = await api('/vault/status');
    const unlocked = !!vaultToken && st.unlocked;
    if (!unlocked) vaultToken = null;
    $('#vault-setup').classList.toggle('d-none', st.configured);
    $('#vault-locked').classList.toggle('d-none', !st.configured || unlocked);
    $('#vault-open').classList.toggle('d-none', !unlocked);
    if (unlocked) {
      const list = await api('/vault/files');
      $('#vault-body').innerHTML = list.length ? list.map(f => fileRow(f, 'vault')).join('') : empty('Your vault is empty.', 'bi-safe2');
    }
  }
  $('#vault-setup-form').onsubmit = async e => {
    e.preventDefault();
    if ($('#setup-pin').value !== $('#setup-pin2').value) return toast('PINs do not match', 'danger');
    try { await api('/vault/setup', { method: 'POST', body: { pin: $('#setup-pin').value } }); e.target.reset(); toast('Vault PIN created'); await refreshQuota(); loadVault(); }
    catch (err) { toast(err.message, 'danger'); }
  };
  $('#vault-unlock-form').onsubmit = async e => {
    e.preventDefault();
    try {
      const d = await api('/vault/unlock', { method: 'POST', body: { pin: $('#unlock-pin').value } });
      vaultToken = d.vault_token; e.target.reset();
      clearTimeout(vaultTimer);
      vaultTimer = setTimeout(() => { lockVault(); toast('Vault locked automatically', 'warning'); }, d.expires_in_minutes * 60000);
      loadVault();
    } catch (err) { toast(err.message, 'danger'); }
  };
  $('#vault-lock').onclick = () => { lockVault(); toast('Vault locked'); };

  /* ---------------- row actions ---------------- */
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const id = b.dataset.id, name = b.dataset.name, act = b.dataset.act;
    const tab = $$('.side-link').find(x => x.classList.contains('active'))?.dataset.tab || 'files';
    try {
      if (act === 'download') await saveBlob(`/files/${id}/download`, name);
      else if (act === 'versions') await openVersions(id, name);
      else if (act === 'share') await openShare(id, name);
      else if (act === 'movefile') await openMove(id, name);
      else if (act === 'rename-folder') openNameModal('Rename folder', name, async v => { await api(`/folders/${id}`, { method: 'PATCH', body: { name: v } }); toast('Folder renamed'); await loadFiles(); });
      else if (act === 'delete-folder') { if (confirm(`Delete the empty folder "${name}"?`)) { await api(`/folders/${id}`, { method: 'DELETE' }); toast('Folder deleted'); await loadFiles(); } }
      else if (act === 'delete') { if (confirm(`Move "${name}" to the Recycle bin?`)) { await api(`/files/${id}`, { method: 'DELETE' }); toast('Moved to Recycle bin'); showTab(tab); } }
      else if (act === 'restore') { await api(`/trash/${id}/restore`, { method: 'POST' }); toast('File restored'); showTab('trash'); }
      else if (act === 'purge') { if (confirm(`Delete "${name}" forever? This cannot be undone.`)) { await api(`/trash/${id}`, { method: 'DELETE' }); toast('Deleted forever'); showTab('trash'); } }
      else if (act === 'tovault') {
        if (!vaultToken) { toast('Open the Secure vault and unlock it first', 'warning'); return; }
        await api(`/vault/files/${id}/move`, { method: 'POST', body: { to_vault: true } }); toast('Moved to vault'); showTab('files');
      }
      else if (act === 'fromvault') { await api(`/vault/files/${id}/move`, { method: 'POST', body: { to_vault: false } }); toast('Moved out of vault'); showTab('vault'); }
    } catch (err) { toast(err.message, 'danger'); }
  });

  /* ---------------- versions modal ---------------- */
  async function openVersions(id, name) {
    const d = await api(`/files/${id}/versions`);
    const rows = [`<tr class="table-active"><td>v${d.current.version} <span class="badge-soft">current</span></td><td>${esc(d.current.name)}</td><td>${fmtSize(d.current.size)}</td><td>${fmtDate(d.current.created_at)}</td><td></td></tr>`]
      .concat(d.versions.map(v => `<tr><td>v${v.version}</td><td>${esc(v.name)}</td><td>${fmtSize(v.size)}</td><td>${fmtDate(v.created_at)}</td>
        <td class="text-end"><button class="btn btn-ghost btn-sm" data-m="restore-version" data-n="${v.version}">Restore</button></td></tr>`));
    $('#modal-title').textContent = 'Versions of ' + name;
    $('#modal-body').innerHTML = `<div class="table-responsive"><table class="table table-sm align-middle"><thead><tr><th>Version</th><th>Name</th><th>Size</th><th>Saved</th><th></th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
      <form id="ver-form" class="row g-2 mt-1"><div class="col-8"><input type="file" class="form-control" id="ver-file" required></div>
      <div class="col-4"><button class="btn btn-sv w-100">Upload new version</button></div></form>`;
    $('#modal-body').dataset.fid = id; $('#modal-body').dataset.fname = name;
    modal.show();
  }

  /* ---------------- share modal ---------------- */
  async function openShare(id, name) {
    const list = await api(`/files/${id}/shares`);
    const now = Date.now();
    const rows = list.map(s => {
      const expired = new Date(s.expires_at + 'Z') < now;
      const state = s.revoked ? 'revoked' : expired ? 'expired' : 'active';
      return `<tr><td>${esc(s.permission)}</td><td>${fmtDate(s.expires_at)}</td><td>${s.download_count}${s.max_downloads ? '/' + s.max_downloads : ''}</td><td>${state}</td>
        <td class="text-end">${state === 'active' ? `<button class="btn btn-ghost btn-sm text-danger" data-m="revoke" data-sid="${s.id}">Revoke</button>` : ''}</td></tr>`;
    }).join('') || '<tr><td colspan="5" class="text-muted text-center">No links yet.</td></tr>';
    $('#modal-title').textContent = 'Share ' + name;
    $('#modal-body').innerHTML = `<form id="share-form" class="row g-2 mb-3">
        <div class="col-md-3"><label class="form-label small">Permission</label><select id="sh-perm" class="form-select"><option value="download">Download</option><option value="view">View only</option></select></div>
        <div class="col-md-3"><label class="form-label small">Expires after</label><select id="sh-exp" class="form-select"><option value="15">15 minutes</option><option value="60" selected>1 hour</option><option value="1440">1 day</option><option value="10080">7 days</option></select></div>
        <div class="col-md-3"><label class="form-label small">Max downloads</label><input id="sh-max" type="number" min="1" max="1000" class="form-control" placeholder="Unlimited"></div>
        <div class="col-md-3 d-flex align-items-end"><button class="btn btn-sv w-100">Create link</button></div></form>
      <div id="share-result"></div>
      <div class="table-responsive"><table class="table table-sm align-middle"><thead><tr><th>Permission</th><th>Expires</th><th>Used</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>`;
    $('#modal-body').dataset.fid = id; $('#modal-body').dataset.fname = name;
    modal.show();
  }

  /* ---------------- storage: bonuses + requests (user side) ---------------- */
  const STATUS_BADGE = { pending: 'text-bg-warning', approved: 'text-bg-success', rejected: 'text-bg-secondary' };
  async function loadStorageInfo() {
    const s = await api('/storage');
    $('#bonus-list').innerHTML = `<div class="small fw-bold mb-1">Earn extra storage (${s.bonus_earned_mb} of ${s.bonus_total_mb} MB earned)</div>` +
      s.bonuses.map(b => `<div class="d-flex align-items-center gap-2 small py-1"><i class="bi ${b.earned ? 'bi-check-circle-fill text-success' : 'bi-circle text-muted'}"></i>
        <span class="${b.earned ? 'text-muted' : ''}">${esc(b.label)}</span><span class="ms-auto badge-soft">+${b.mb} MB</span></div>`).join('');
    const pending = s.requests.some(r => r.status === 'pending');
    const btn = $('#req-storage'); btn.disabled = pending;
    btn.innerHTML = pending ? '<i class="bi bi-hourglass-split me-1"></i>Request pending' : '<i class="bi bi-plus-circle me-1"></i>Request more storage';
    $('#req-list').innerHTML = s.requests.length ? '<div class="small fw-bold mb-1">Your requests</div>' + s.requests.map(r =>
      `<div class="d-flex align-items-start gap-2 small py-1"><span class="badge ${STATUS_BADGE[r.status] || 'text-bg-secondary'}">${esc(r.status)}</span>
        <span>${r.status === 'approved' ? '+' + r.granted_mb : r.requested_mb} MB &middot; ${esc(r.reason)}${r.admin_note ? `<div class="text-muted">Admin: ${esc(r.admin_note)}</div>` : ''}</span></div>`).join('') : '';
  }
  $('#req-storage').onclick = () => {
    $('#modal-title').textContent = 'Request more storage';
    $('#modal-body').dataset.fid = ''; $('#modal-body').dataset.fname = '';
    $('#modal-body').innerHTML = `<form id="req-form"><div class="mb-3"><label class="form-label fw-semibold">How much extra storage do you need?</label>
      <select id="req-mb" class="form-select">${[50, 100, 250, 500, 1000].map(n => `<option value="${n}">${n} MB</option>`).join('')}</select></div>
      <div class="mb-3"><label class="form-label fw-semibold">Why do you need it?</label>
      <textarea id="req-reason" class="form-control" rows="3" minlength="3" maxlength="255" required placeholder="e.g. Final-year project documents"></textarea></div>
      <button class="btn btn-sv">Send request to admin</button></form>`;
    modal.show();
  };
  async function notifyDecisions() {
    const s = await api('/storage');
    const unseen = (s.requests || []).filter(r => r.unseen);
    unseen.forEach(r => toast(r.status === 'approved' ? `Storage request approved: +${r.granted_mb} MB` : `Storage request declined${r.admin_note ? ': ' + r.admin_note : ''}`,
      r.status === 'approved' ? 'success' : 'warning'));
    if (unseen.length) await api('/storage/requests/seen', { method: 'POST' });
  }

  /* ---------------- shared modal handlers ---------------- */
  $('#modal-body').addEventListener('submit', async e => {
    e.preventDefault();
    const id = $('#modal-body').dataset.fid, name = $('#modal-body').dataset.fname;
    try {
      if (e.target.id === 'name-form') {
        await nameCallback($('#name-input').value.trim()); modal.hide();
      } else if (e.target.id === 'req-form') {
        await api('/storage/requests', { method: 'POST', body: { requested_mb: +$('#req-mb').value, reason: $('#req-reason').value.trim() } });
        modal.hide(); toast('Request sent to the admin'); await loadStorageInfo();
      } else if (e.target.id === 'ver-form') {
        const fd = new FormData(); fd.append('file', $('#ver-file').files[0]);
        await api(`/files/${id}/versions`, { method: 'POST', form: fd });
        toast('New version saved'); await openVersions(id, name); refreshQuota();
      } else if (e.target.id === 'share-form') {
        const body = { permission: $('#sh-perm').value, expires_minutes: +$('#sh-exp').value };
        if ($('#sh-max').value) body.max_downloads = +$('#sh-max').value;
        const d = await api(`/files/${id}/shares`, { method: 'POST', body });
        const link = `${location.origin}/share.html?token=${encodeURIComponent(d.token)}`;
        $('#share-result').innerHTML = `<div class="alert alert-success"><div class="small mb-1">Copy this link now. It is shown only once.</div>
          <div class="input-group"><input class="form-control" id="share-link" readonly value="${esc(link)}"><button type="button" class="btn btn-ghost" data-m="copy">Copy</button></div></div>`;
      }
    } catch (err) { toast(err.message, 'danger'); }
  });
  $('#modal-body').addEventListener('click', async e => {
    const b = e.target.closest('[data-m]'); if (!b) return;
    const id = $('#modal-body').dataset.fid, name = $('#modal-body').dataset.fname;
    try {
      if (b.dataset.m === 'move-to') {
        await api(`/files/${id}/move`, { method: 'POST', body: { folder_id: b.dataset.folder === '' ? null : +b.dataset.folder } });
        modal.hide(); toast('File moved'); showTab('files');
      } else if (b.dataset.m === 'restore-version') {
        await api(`/files/${id}/versions/${b.dataset.n}/restore`, { method: 'POST' });
        toast('Version restored'); await openVersions(id, name);
      } else if (b.dataset.m === 'revoke') {
        await api(`/shares/${b.dataset.sid}`, { method: 'DELETE' }); toast('Link revoked'); await openShare(id, name);
      } else if (b.dataset.m === 'copy') {
        await navigator.clipboard.writeText($('#share-link').value); toast('Link copied');
      }
    } catch (err) { toast(err.message, 'danger'); }
  });

  /* ---------------- profile & settings ---------------- */
  $('#avatar-pick').onclick = () => $('#avatar-input').click();
  $('#avatar-input').onchange = async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (f.size > 2 * 1024 * 1024) return toast('Photo must be smaller than 2 MB', 'danger');
    const fd = new FormData(); fd.append('file', f);
    try {
      setMe(await api('/profile/avatar', { method: 'POST', form: fd }));
      await loadAvatar(); renderMe(); toast('Profile photo updated'); loadStorageInfo().catch(() => { });
    } catch (err) { toast(err.message, 'danger'); }
  };
  $('#avatar-remove').onclick = async () => {
    if (!me.has_avatar) return toast('You have no profile photo', 'warning');
    try { await api('/profile/avatar', { method: 'DELETE' }); me = await api('/auth/me'); await loadAvatar(); renderMe(); toast('Profile photo removed'); }
    catch (err) { toast(err.message, 'danger'); }
  };
  $('#profile-form').onsubmit = async e => {
    e.preventDefault();
    try { me = await api('/profile', { method: 'PATCH', body: { display_name: $('#pf-display').value } }); renderMe(); toast('Profile saved'); }
    catch (err) { toast(err.message, 'danger'); }
  };
  $('#password-form').onsubmit = async e => {
    e.preventDefault();
    if ($('#pw-new').value !== $('#pw-new2').value) return toast('New passwords do not match', 'danger');
    try {
      await api('/profile/password', { method: 'POST', body: { current_password: $('#pw-current').value, new_password: $('#pw-new').value } });
      e.target.reset(); toast('Password updated');
    } catch (err) { toast(err.message, 'danger'); }
  };

  /* ---------------- admin ---------------- */
  function setReqBadge(n) { const b = $('#req-badge'); b.textContent = n; b.classList.toggle('d-none', !n); }
  async function refreshReqBadge() { setReqBadge((await api('/admin/stats')).pending_requests); }
  async function loadAdmin() {
    const [st, users, logs, reqs] = await Promise.all([api('/admin/stats'), api('/admin/users'), api('/admin/logs?limit=100'), api('/admin/storage-requests')]);
    setReqBadge(st.pending_requests);
    $('#admin-stats').innerHTML = [['bi-people', 'Users', st.users], ['bi-files', 'Files', st.files], ['bi-hdd', 'Storage used', fmtSize(st.used_bytes)], ['bi-inbox', 'Pending requests', st.pending_requests]]
      .map(([i, k, v]) => `<div class="col-6 col-md-3"><div class="card stat"><span class="tile"><i class="bi ${i}"></i></span><div><div class="k">${k}</div><div class="v">${esc(v)}</div></div></div></div>`).join('');
    $('#admin-reqs').innerHTML = reqs.length ? reqs.map(r => `<tr><td>${esc(r.username)}<div class="small text-muted">${fmtDate(r.created_at)}</div></td>
      <td>${r.requested_mb} MB</td><td class="small">${esc(r.reason)}${r.admin_note ? `<div class="text-muted">Note: ${esc(r.admin_note)}</div>` : ''}</td>
      <td><span class="badge ${STATUS_BADGE[r.status] || 'text-bg-secondary'}">${esc(r.status)}${r.status === 'approved' ? ' +' + r.granted_mb + ' MB' : ''}</span></td>
      <td class="text-end text-nowrap">${r.status === 'pending' ? `<button class="btn btn-ghost btn-sm text-success" data-req="approve" data-rid="${r.id}" data-mb="${r.requested_mb}">Approve</button>
      <button class="btn btn-ghost btn-sm text-danger" data-req="reject" data-rid="${r.id}">Reject</button>` : ''}</td></tr>`).join('')
      : '<tr><td colspan="5" class="text-center text-muted py-3">No storage requests yet.</td></tr>';
    $('#admin-users').innerHTML = users.map(u => `<tr><td>${esc(u.display_name || u.username)}<div class="small text-muted">${esc(u.username)} &middot; ${esc(u.email)}</div></td><td>${u.role}</td><td>${u.file_count}</td>
      <td>${fmtSize(u.used_bytes)} / ${fmtSize(u.quota_bytes)}</td><td>${u.is_active ? '<span class="badge text-bg-success">Active</span>' : '<span class="badge text-bg-secondary">Disabled</span>'}</td>
      <td class="text-end text-nowrap"><button class="btn btn-ghost btn-sm" data-adm="quota" data-uid="${u.id}">Set quota</button>
      <button class="btn btn-ghost btn-sm ${u.is_active ? 'text-danger' : 'text-success'}" data-adm="toggle" data-uid="${u.id}" data-active="${u.is_active}">${u.is_active ? 'Disable' : 'Enable'}</button></td></tr>`).join('');
    $('#admin-logs').innerHTML = logs.map(r => `<tr><td class="text-nowrap">${fmtDate(r.created_at)}</td><td>${esc(r.user || '-')}</td><td><span class="badge-soft">${esc(r.action)}</span></td><td>${esc(r.detail)}</td><td>${esc(r.ip)}</td></tr>`).join('');
  }
  $('#admin-reqs').addEventListener('click', async e => {
    const b = e.target.closest('[data-req]'); if (!b) return;
    try {
      if (b.dataset.req === 'approve') {
        const mb = prompt('How many MB to grant?', b.dataset.mb); if (!mb) return;
        await api(`/admin/storage-requests/${b.dataset.rid}/approve`, { method: 'POST', body: { granted_mb: parseInt(mb, 10) } });
      } else {
        const note = prompt('Reason for rejecting (optional):'); if (note === null) return;
        await api(`/admin/storage-requests/${b.dataset.rid}/reject`, { method: 'POST', body: { note } });
      }
      toast('Request updated'); loadAdmin();
    } catch (err) { toast(err.message, 'danger'); }
  });
  $('#admin-users').addEventListener('click', async e => {
    const b = e.target.closest('[data-adm]'); if (!b) return;
    try {
      if (b.dataset.adm === 'quota') {
        const mb = prompt('New TOTAL quota in MB (1 - 102400):'); if (!mb) return;
        await api(`/admin/users/${b.dataset.uid}`, { method: 'PATCH', body: { quota_mb: parseInt(mb, 10) } });
      } else {
        await api(`/admin/users/${b.dataset.uid}`, { method: 'PATCH', body: { is_active: b.dataset.active !== 'true' } });
      }
      toast('User updated'); loadAdmin();
    } catch (err) { toast(err.message, 'danger'); }
  });

  /* ---------------- start ---------------- */
  if (token) enterApp().catch(() => logout());
})();
