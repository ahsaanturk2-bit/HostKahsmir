'use strict';

(() => {
  const $ = (selector) => document.querySelector(selector);
  const state = { user: null, websites: [], versions: new Map(), page: 'dashboard', otpRequested: false };
  const DOMAIN = 'hostkashmir.gulfvs.com';
  const STORAGE_LIMIT = 100 * 1024 * 1024;
  const MAX_WEBSITES = 5;

  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
  const formatBytes = (bytes) => {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  };
  const formatDate = (value) => {
    if (!value) return 'Date unavailable';
    const normalized = String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`;
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  };
  const domainFor = (site) => `${site.subdomain}.${DOMAIN}`;
  const showToast = (message) => {
    const toast = $('#toast');
    toast.textContent = message;
    toast.classList.add('visible');
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toast.classList.remove('visible'), 3500);
  };
  const setMessage = (selector, message, error = false) => {
    const el = $(selector);
    if (!el) return;
    el.textContent = message || '';
    el.classList.toggle('error', Boolean(error));
    el.classList.toggle('success', Boolean(message) && !error);
  };

  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    let body = options.body;
    if (body && !(body instanceof FormData) && typeof body !== 'string') {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(body);
    }
    const response = await fetch(path, { ...options, body, headers, credentials: 'same-origin' });
    const raw = await response.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw }; }
    if (!response.ok) {
      if (response.status === 401 && path !== '/api/auth/me' && !path.startsWith('/api/auth/')) {
        showAuth('Your session has expired. Please sign in again.');
      }
      throw new Error(data.message || data.error || `Request failed (${response.status})`);
    }
    return data;
  }

  function showAuth(message = '') {
    $('#appShell').hidden = true;
    $('#authScreen').hidden = false;
    $('#authEmail').disabled = false;
    $('#authCode').value = '';
    $('#authCode').required = state.otpRequested;
    $('#otpGroup').hidden = !state.otpRequested;
    $('#authTitle').textContent = state.otpRequested ? 'Verify your email' : 'Sign in to HostKashmir';
    $('#authDescription').textContent = state.otpRequested
      ? 'Enter the six-digit code sent to your email address. The code expires after 10 minutes.'
      : 'Enter your email address. We will send you a one-time verification code.';
    $('#authSubmit').textContent = state.otpRequested ? 'Verify and sign in' : 'Send verification code';
    $('#authBack').hidden = !state.otpRequested;
    setMessage('#authMessage', message);
  }

  async function handleAuthSubmit(event) {
    event.preventDefault();
    const email = $('#authEmail').value.trim().toLowerCase();
    const button = $('#authSubmit');
    button.disabled = true;
    setMessage('#authMessage', 'Please wait…');
    try {
      if (!state.otpRequested) {
        await api('/api/auth/request-otp', { method: 'POST', body: { email } });
        state.otpRequested = true;
        showAuth('Verification code sent. Check your inbox.');
      } else {
        const code = $('#authCode').value.trim();
        await api('/api/auth/verify-otp', { method: 'POST', body: { email, code } });
        state.otpRequested = false;
        await initializeApp();
      }
    } catch (error) {
      setMessage('#authMessage', error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  function switchPage(page) {
    const allowed = ['dashboard', 'websites', 'deploy', 'versions', 'settings', 'account'];
    if (!allowed.includes(page)) page = 'dashboard';
    state.page = page;
    document.querySelectorAll('.page').forEach(el => el.classList.toggle('active', el.id === `page-${page}`));
    document.querySelectorAll('.nav-link').forEach(el => el.classList.toggle('active', el.dataset.page === page));
    $('#breadcrumb').textContent = page.charAt(0).toUpperCase() + page.slice(1);
    $('#sidebar').classList.remove('open');
    if (page === 'versions') loadVersions($('#versionWebsite').value);
    if (page === 'settings') renderSettings();
  }

  function websiteCard(site) {
    const id = Number(site.id);
    const visibility = site.visibility === 'private' ? 'Private' : 'Public';
    return `<article class="website-card">
      <div class="website-card-top"><span class="site-status">${escapeHtml(site.status || 'active')}</span><span class="visibility">${visibility}</span></div>
      <h3>${escapeHtml(site.subdomain)}</h3>
      <a class="site-domain" href="https://${escapeHtml(domainFor(site))}/" target="_blank" rel="noopener noreferrer">${escapeHtml(domainFor(site))} ↗</a>
      <div class="website-card-meta">Created ${escapeHtml(formatDate(site.created_at))}</div>
      <div class="website-card-actions">
        <button class="small-button" data-action="settings" data-id="${id}">Manage</button>
        <button class="small-button" data-action="deploy" data-id="${id}">Deploy</button>
        <button class="small-button" data-action="versions" data-id="${id}">Versions</button>
      </div>
    </article>`;
  }

  function populateWebsiteSelects() {
    const selects = ['#deployWebsite', '#versionWebsite', '#settingsWebsite'];
    for (const selector of selects) {
      const select = $(selector);
      const old = select.value;
      select.innerHTML = '<option value="">Select a website</option>' + state.websites.map(site =>
        `<option value="${Number(site.id)}">${escapeHtml(site.subdomain)}.${DOMAIN}</option>`
      ).join('');
      if (state.websites.some(site => String(site.id) === old)) select.value = old;
    }
  }

  async function loadAllVersions() {
    state.versions.clear();
    const results = await Promise.allSettled(state.websites.map(async site => {
      const data = await api(`/api/websites/${encodeURIComponent(site.id)}/versions`);
      const versions = Array.isArray(data.versions) ? data.versions : [];
      state.versions.set(String(site.id), versions);
      return versions;
    }));
    return results;
  }

  function renderDashboard() {
    const count = state.websites.length;
    const allVersions = [...state.versions.values()].flat();
    const storage = state.websites.reduce((sum, site) => {
      return sum + (state.versions.get(String(site.id)) || []).reduce((n, version) => n + (Number(version.storage_bytes) || 0), 0);
    }, 0);
    $('#statWebsites').innerHTML = `${count} <small>/ ${MAX_WEBSITES}</small>`;
    $('#statStorage').textContent = formatBytes(storage);
    $('#statDeployments').textContent = String(allVersions.length);
    $('#storageProgress').style.width = `${Math.min(100, storage / STORAGE_LIMIT * 100)}%`;
    $('#storageNote').textContent = `${formatBytes(storage)} of 100 MB`;
    $('#dashboardWebsites').innerHTML = state.websites.length
      ? state.websites.slice(0, 4).map(websiteCard).join('')
      : '<div class="empty-state">You have not created a website yet. Create one to get started.</div>';
    const activity = [];
    for (const site of state.websites) {
      for (const version of (state.versions.get(String(site.id)) || [])) {
        activity.push({ site, version });
      }
    }
    activity.sort((a, b) => String(b.version.created_at || '').localeCompare(String(a.version.created_at || '')));
    $('#recentActivity').innerHTML = activity.length ? activity.slice(0, 5).map(({site, version}) =>
      `<div class="activity-item"><span class="activity-dot"></span><div><strong>${escapeHtml(site.subdomain)} — Version ${Number(version.version_number) || '?'}</strong><small>${escapeHtml(formatBytes(version.storage_bytes))}${version.is_current ? ' · Current version' : ''}</small></div><span class="activity-time">${escapeHtml(formatDate(version.created_at))}</span></div>`
    ).join('') : '<div class="empty-state">No deployments have been recorded yet.</div>';
  }

  async function loadWebsites() {
    const data = await api('/api/websites');
    state.websites = Array.isArray(data.websites) ? data.websites : [];
    populateWebsiteSelects();
    $('#websiteApiStatus').textContent = `${state.websites.length} website(s) in your account.`;
    $('#allWebsites').innerHTML = state.websites.length
      ? state.websites.map(websiteCard).join('')
      : '<div class="empty-state">No websites yet. Select “New website” to create your first website.</div>';
    await loadAllVersions();
    renderDashboard();
  }

  async function initializeApp() {
    try {
      const data = await api('/api/auth/me');
      state.user = data.user;
      if (!state.user) throw new Error('Your session could not be verified.');
      const email = state.user.email || 'Verified account';
      $('#welcomeEmail').textContent = `Signed in as ${email}`;
      $('#accountEmail').textContent = email;
      $('#userAvatar').textContent = email.charAt(0).toUpperCase();
      $('#accountAvatar').textContent = email.charAt(0).toUpperCase();
      $('#appShell').hidden = false;
      $('#authScreen').hidden = true;
      await loadWebsites();
      switchPage(location.hash.slice(1) || 'dashboard');
    } catch (error) {
      showAuth(error.message === 'Failed to fetch' ? 'Cannot reach the HostKashmir server. Please try again.' : '');
    }
  }

  async function createWebsite(event) {
    event.preventDefault();
    const button = $('#createWebsiteButton');
    button.disabled = true;
    setMessage('#createWebsiteMessage', 'Creating website…');
    try {
      const subdomain = $('#newSubdomain').value.trim().toLowerCase();
      const visibility = $('#newVisibility').value;
      await api('/api/websites', { method: 'POST', body: { subdomain, visibility } });
      $('#createWebsiteForm').reset();
      $('#createWebsitePanel').hidden = true;
      setMessage('#createWebsiteMessage', '');
      await loadWebsites();
      showToast('Website created successfully.');
    } catch (error) {
      setMessage('#createWebsiteMessage', error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  async function deployWebsite() {
    const websiteId = $('#deployWebsite').value;
    const file = $('#zipFile').files[0];
    if (!websiteId) return setMessage('#deployMessage', 'Choose a website first.', true);
    if (!file) return setMessage('#deployMessage', 'Choose a ZIP file first.', true);
    if (!file.name.toLowerCase().endsWith('.zip')) return setMessage('#deployMessage', 'Only ZIP files are accepted.', true);
    if (file.size > 50 * 1024 * 1024) return setMessage('#deployMessage', 'The ZIP file exceeds the 50 MB limit.', true);
    const button = $('#deployButton');
    button.disabled = true;
    setMessage('#deployMessage', 'Uploading and deploying. Please keep this page open…');
    try {
      const form = new FormData();
      form.append('file', file);
      const result = await api(`/api/websites/${encodeURIComponent(websiteId)}/deploy`, { method: 'POST', body: form });
      $('#zipFile').value = '';
      $('#selectedFile').textContent = 'No file selected.';
      await loadWebsites();
      setMessage('#deployMessage', result.message || 'Deployment completed successfully.');
      showToast('Website deployed successfully.');
    } catch (error) {
      setMessage('#deployMessage', error.message, true);
    } finally {
      button.disabled = false;
    }
  }

  async function loadVersions(websiteId) {
    const container = $('#versionList');
    if (!websiteId) {
      container.textContent = 'Select a website to view its versions.';
      return;
    }
    container.textContent = 'Loading versions…';
    try {
      const data = await api(`/api/websites/${encodeURIComponent(websiteId)}/versions`);
      const versions = Array.isArray(data.versions) ? data.versions : [];
      state.versions.set(String(websiteId), versions);
      container.innerHTML = versions.length ? versions.map(version => `
        <div class="version-row">
          <div><strong>Version ${Number(version.version_number) || '?'}</strong>${version.is_current ? '<span class="current-tag">CURRENT</span>' : ''}<small>${escapeHtml(formatDate(version.created_at))} · ${escapeHtml(formatBytes(version.storage_bytes))}</small></div>
          ${version.is_current ? '' : `<button class="small-button" data-action="restore" data-website-id="${Number(websiteId)}" data-version-id="${Number(version.id)}">Restore</button>`}
        </div>`).join('') : '<div class="empty-state">No deployments exist for this website yet.</div>';
      renderDashboard();
    } catch (error) {
      container.textContent = error.message;
    }
  }

  function renderSettings() {
    const websiteId = $('#settingsWebsite').value;
    const site = state.websites.find(item => String(item.id) === String(websiteId));
    const container = $('#settingsDetails');
    if (!site) {
      container.textContent = 'Select a website to manage its settings.';
      return;
    }
    container.innerHTML = `
      <div class="settings-detail"><div><span class="muted">Website address</span><strong>${escapeHtml(domainFor(site))}</strong></div><a href="https://${escapeHtml(domainFor(site))}/" target="_blank" rel="noopener noreferrer">Open website ↗</a></div>
      <div class="settings-detail"><div><span class="muted">Visibility</span><strong>${escapeHtml(site.visibility)}</strong></div><button class="small-button" data-action="visibility" data-id="${Number(site.id)}">Change visibility</button></div>
      <div class="settings-detail"><div><span class="muted">Subdomain</span><strong>${escapeHtml(site.subdomain)}</strong></div><button class="small-button" data-action="rename" data-id="${Number(site.id)}">Rename</button></div>
      <div class="settings-detail"><div><span class="muted">Created</span><strong>${escapeHtml(formatDate(site.created_at))}</strong></div></div>
      <div class="settings-danger"><strong>Delete website</strong><p class="muted">This permanently deletes this website and its deployment versions.</p><button class="danger-button" data-action="delete" data-id="${Number(site.id)}">Delete website</button></div>`;
  }

  async function handleAction(event) {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const action = button.dataset.action;
    const id = button.dataset.id;
    try {
      if (action === 'settings') {
        $('#settingsWebsite').value = id;
        location.hash = 'settings';
        switchPage('settings');
        renderSettings();
      } else if (action === 'deploy') {
        $('#deployWebsite').value = id;
        location.hash = 'deploy';
        switchPage('deploy');
      } else if (action === 'versions') {
        $('#versionWebsite').value = id;
        location.hash = 'versions';
        switchPage('versions');
        await loadVersions(id);
      } else if (action === 'restore') {
        if (!confirm('Restore this version? The selected release will become the live website.')) return;
        await api(`/api/websites/${encodeURIComponent(button.dataset.websiteId)}/restore/${encodeURIComponent(button.dataset.versionId)}`, { method: 'POST' });
        await loadWebsites();
        await loadVersions(button.dataset.websiteId);
        showToast('Version restored.');
      } else if (action === 'visibility') {
        const site = state.websites.find(item => String(item.id) === String(id));
        const visibility = site.visibility === 'private' ? 'public' : 'private';
        await api(`/api/websites/${encodeURIComponent(id)}/visibility`, { method: 'PATCH', body: { visibility } });
        await loadWebsites();
        $('#settingsWebsite').value = id;
        renderSettings();
        showToast(`Website is now ${visibility}.`);
      } else if (action === 'rename') {
        const site = state.websites.find(item => String(item.id) === String(id));
        const next = prompt('Enter the new subdomain (letters, numbers and hyphens):', site.subdomain);
        if (next === null || !next.trim()) return;
        await api(`/api/websites/${encodeURIComponent(id)}/rename`, { method: 'PATCH', body: { subdomain: next.trim() } });
        await loadWebsites();
        $('#settingsWebsite').value = id;
        renderSettings();
        showToast('Website subdomain updated.');
      } else if (action === 'delete') {
        const site = state.websites.find(item => String(item.id) === String(id));
        if (!confirm(`Permanently delete ${site.subdomain}.${DOMAIN} and all its versions? This cannot be undone.`)) return;
        await api(`/api/websites/${encodeURIComponent(id)}`, { method: 'DELETE' });
        await loadWebsites();
        $('#settingsWebsite').value = '';
        renderSettings();
        showToast('Website deleted.');
      }
    } catch (error) {
      showToast(error.message);
    }
  }

  async function logout() {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch (error) { showToast(error.message); }
    state.user = null;
    state.websites = [];
    state.versions.clear();
    state.otpRequested = false;
    $('#authForm').reset();
    showAuth('You have been signed out.');
  }

  document.addEventListener('DOMContentLoaded', () => {
    $('#authForm').addEventListener('submit', handleAuthSubmit);
    $('#authBack').addEventListener('click', () => { state.otpRequested = false; showAuth(); });
    $('#createWebsiteForm').addEventListener('submit', createWebsite);
    $('#showCreateWebsite').addEventListener('click', () => { $('#createWebsitePanel').hidden = false; $('#newSubdomain').focus(); });
    $('#cancelCreateWebsite').addEventListener('click', () => { $('#createWebsitePanel').hidden = true; });
    $('#deployButton').addEventListener('click', deployWebsite);
    $('#zipFile').addEventListener('change', () => {
      const file = $('#zipFile').files[0];
      $('#selectedFile').textContent = file ? `${file.name} (${formatBytes(file.size)})` : 'No file selected.';
    });
    $('#versionWebsite').addEventListener('change', event => loadVersions(event.target.value));
    $('#settingsWebsite').addEventListener('change', renderSettings);
    $('#logoutButton').addEventListener('click', logout);
    $('#menuButton').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
    document.addEventListener('click', handleAction);
    document.addEventListener('click', event => {
      const link = event.target.closest('[data-page], [data-go]');
      if (!link) return;
      const page = link.dataset.page || link.dataset.go;
      if (page) switchPage(page);
    });
    window.addEventListener('hashchange', () => switchPage(location.hash.slice(1)));
    initializeApp();
  });
})();
