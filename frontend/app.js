'use strict';

(() => {
  const $ = (selector) => document.querySelector(selector);
  const state = { user: null, websites: [], versions: new Map(), page: 'dashboard', otpRequested: false, upload: null, uploadKind: '' };
  const DOMAIN = 'hostkashmir.gulfvs.com';
  const STORAGE_LIMIT = 100 * 1024 * 1024;
  const MAX_WEBSITES = 5;
  const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
  const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  const formatBytes = (bytes) => { const n = Number(bytes) || 0; if (n < 1024) return `${n} B`; if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`; return `${(n / (1024 * 1024)).toFixed(1)} MB`; };
  const formatDate = (value) => { if (!value) return 'Date unavailable'; const normalized = String(value).includes('T') ? value : `${String(value).replace(' ', 'T')}Z`; const date = new Date(normalized); return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(); };
  const domainFor = (site) => `${site.subdomain}.${DOMAIN}`;
  const showToast = (message) => { const toast = $('#toast'); toast.textContent = message; toast.classList.add('visible'); clearTimeout(showToast.timer); showToast.timer = setTimeout(() => toast.classList.remove('visible'), 3500); };
  const setMessage = (selector, message, error = false) => { const el = $(selector); if (!el) return; el.textContent = message || ''; el.classList.toggle('error', Boolean(error)); el.classList.toggle('success', Boolean(message) && !error); };

  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {}); let body = options.body;
    if (body && !(body instanceof FormData) && typeof body !== 'string') { headers.set('Content-Type', 'application/json'); body = JSON.stringify(body); }
    const response = await fetch(path, { ...options, body, headers, credentials: 'same-origin' });
    const raw = await response.text(); let data = {}; try { data = raw ? JSON.parse(raw) : {}; } catch { data = { message: raw }; }
    if (!response.ok) { if (response.status === 401 && path !== '/api/auth/me' && !path.startsWith('/api/auth/')) showAuth('Your session has expired. Please sign in again.'); throw new Error(data.message || data.error?.message || data.error || `Request failed (${response.status})`); }
    return data;
  }
  function showAuth(message = '') {
    $('#appShell').hidden = true; $('#authScreen').hidden = false; $('#authEmail').disabled = false; $('#authCode').value = ''; $('#authCode').required = state.otpRequested; $('#otpGroup').hidden = !state.otpRequested;
    $('#authTitle').textContent = state.otpRequested ? 'Check your email' : 'Sign in to your account';
    $('#authDescription').textContent = state.otpRequested ? 'Enter the six-digit code we sent you. It expires after 10 minutes.' : 'Enter your email and we’ll send you a secure, one-time sign-in code.';
    $('#authSubmit').innerHTML = state.otpRequested ? 'Verify and sign in <span>→</span>' : 'Email me a sign-in code <span>→</span>'; $('#authBack').hidden = !state.otpRequested; setMessage('#authMessage', message);
  }
  async function handleAuthSubmit(event) {
    event.preventDefault(); const email = $('#authEmail').value.trim().toLowerCase(); const button = $('#authSubmit'); button.disabled = true; setMessage('#authMessage', 'Please wait…');
    try { if (!state.otpRequested) { await api('/api/auth/request-otp', { method: 'POST', body: { email } }); state.otpRequested = true; showAuth('Your sign-in code is on its way. Check your inbox.'); } else { await api('/api/auth/verify-otp', { method: 'POST', body: { email, code: $('#authCode').value.trim() } }); state.otpRequested = false; await initializeApp(); } }
    catch (error) { setMessage('#authMessage', error.message, true); } finally { button.disabled = false; }
  }
  function switchPage(page) {
    const allowed = ['dashboard', 'websites', 'deploy', 'versions', 'settings', 'account']; if (!allowed.includes(page)) page = 'dashboard'; state.page = page;
    document.querySelectorAll('.page').forEach(el => el.classList.toggle('active', el.id === `page-${page}`)); document.querySelectorAll('.nav-link').forEach(el => el.classList.toggle('active', el.dataset.page === page));
    $('#breadcrumb').textContent = ({dashboard:'Dashboard',websites:'My websites',deploy:'Deploy a site',versions:'Version history',settings:'Website settings',account:'My account'})[page]; $('#sidebar').classList.remove('open');
    if (page === 'versions') loadVersions($('#versionWebsite').value); if (page === 'settings') renderSettings();
  }
  function websiteCard(site) {
    const id = Number(site.id); const visibility = site.visibility === 'private' ? 'Private' : 'Public'; const status = site.status || 'active';
    return `<article class="website-card"><div class="website-card-top"><span class="site-status ${status !== 'active' ? 'status-pending' : ''}">${escapeHtml(status)}</span><span class="visibility">${visibility}</span></div><h3>${escapeHtml(site.subdomain)}</h3><a class="site-domain" href="https://${escapeHtml(domainFor(site))}/" target="_blank" rel="noopener noreferrer">${escapeHtml(domainFor(site))} ↗</a><div class="website-card-meta">Created ${escapeHtml(formatDate(site.created_at))}</div><div class="website-card-actions"><button class="small-button" data-action="settings" data-id="${id}">Manage</button><button class="small-button" data-action="deploy" data-id="${id}">Deploy</button><button class="small-button" data-action="versions" data-id="${id}">History</button><button class="small-button" data-action="copy" data-domain="${escapeHtml(domainFor(site))}">Copy link</button></div></article>`;
  }
  function populateWebsiteSelects() {
    for (const selector of ['#deployWebsite', '#versionWebsite', '#settingsWebsite']) { const select = $(selector); const old = select.value; select.innerHTML = '<option value="">Select a website</option>' + state.websites.map(site => `<option value="${Number(site.id)}">${escapeHtml(domainFor(site))}</option>`).join(''); if (state.websites.some(site => String(site.id) === old)) select.value = old; }
    updateDeployButton();
  }
  async function loadAllVersions() {
    state.versions.clear(); await Promise.allSettled(state.websites.map(async site => { const data = await api(`/api/websites/${encodeURIComponent(site.id)}/versions`); state.versions.set(String(site.id), Array.isArray(data.versions) ? data.versions : []); }));
  }
  function renderDashboard() {
    const count = state.websites.length; const allVersions = [...state.versions.values()].flat(); const storage = state.websites.reduce((sum, site) => sum + (state.versions.get(String(site.id)) || []).reduce((n, version) => n + (Number(version.storage_bytes) || 0), 0), 0);
    $('#statWebsites').innerHTML = `${count} <small>/ ${MAX_WEBSITES}</small>`; $('#statStorage').textContent = formatBytes(storage); $('#statDeployments').textContent = String(allVersions.length); $('#storageProgress').style.width = `${Math.min(100, storage / STORAGE_LIMIT * 100)}%`; $('#storageNote').textContent = `${formatBytes(storage)} of 100 MB used`; $('#websiteAllowance').textContent = `${MAX_WEBSITES - count} ${MAX_WEBSITES - count === 1 ? 'website slot' : 'website slots'} remaining`;
    $('#dashboardWebsites').innerHTML = state.websites.length ? state.websites.slice(0, 4).map(websiteCard).join('') : '<div class="empty-state">Your first website is one click away. Create a site to get started.</div>';
    const activity = []; for (const site of state.websites) for (const version of (state.versions.get(String(site.id)) || [])) activity.push({site, version}); activity.sort((a,b) => String(b.version.created_at || '').localeCompare(String(a.version.created_at || '')));
    $('#recentActivity').innerHTML = activity.length ? activity.slice(0,5).map(({site,version}) => `<div class="activity-item"><span class="activity-dot"></span><div><strong>${escapeHtml(site.subdomain)} · Version ${Number(version.version_number) || '?'}</strong><small>${escapeHtml(formatBytes(version.storage_bytes || 0))} published</small></div><time>${escapeHtml(formatDate(version.created_at))}</time></div>`).join('') : '<div class="empty-state">No deployments yet. Your first publish will show up here.</div>';
  }
  function renderWebsiteList() {
    const query = ($('#websiteSearch')?.value || '').trim().toLowerCase(); const filtered = state.websites.filter(site => `${site.subdomain}.${DOMAIN}`.toLowerCase().includes(query)); $('#allWebsites').innerHTML = filtered.map(websiteCard).join(''); $('#websiteEmpty').hidden = !(query && !filtered.length); $('#websiteCount').textContent = `${filtered.length} ${filtered.length === 1 ? 'website' : 'websites'}`;
  }
  async function loadWebsites() {
    const data = await api('/api/websites'); state.websites = Array.isArray(data.websites) ? data.websites : []; populateWebsiteSelects(); renderWebsiteList(); await loadAllVersions(); renderDashboard(); renderWebsiteList();
  }
  async function initializeApp() {
    try { const data = await api('/api/auth/me'); state.user = data.user; if (!state.user) throw new Error('Your session could not be verified.'); const email = state.user.email || 'Verified account'; $('#welcomeEmail').textContent = `Signed in as ${email}`; $('#accountEmail').textContent = email; $('#userMenuEmail').textContent = email; $('#userAvatar').textContent = email.charAt(0).toUpperCase(); $('#accountAvatar').textContent = email.charAt(0).toUpperCase(); $('#appShell').hidden = false; $('#authScreen').hidden = true; await loadWebsites(); switchPage(location.hash.slice(1) || 'dashboard'); }
    catch (error) { showAuth(error.message === 'Failed to fetch' ? 'Can’t reach the HostKashmir server right now. Please try again.' : ''); }
  }
  async function createWebsite(event) {
    event.preventDefault(); const button = $('#createWebsiteButton'); button.disabled = true; setMessage('#createWebsiteMessage', 'Creating your website…');
    try { await api('/api/websites', { method:'POST', body:{ subdomain:$('#newSubdomain').value.trim().toLowerCase(), visibility:$('#newVisibility').value } }); $('#createWebsiteForm').reset(); $('#createWebsitePanel').hidden = true; setMessage('#createWebsiteMessage',''); await loadWebsites(); showToast('Your website is ready.'); }
    catch(error) { setMessage('#createWebsiteMessage', error.message, true); } finally { button.disabled = false; }
  }

  // Build a standard, uncompressed ZIP in-browser so users can deploy folders without installing tools.
  const crcTable = (() => { const table = new Uint32Array(256); for (let n=0;n<256;n++){let c=n;for(let k=0;k<8;k++)c=(c&1)?(0xedb88320^(c>>>1)):(c>>>1);table[n]=c>>>0;}return table; })();
  function crc32(bytes) { let crc=0xffffffff; for(const byte of bytes)crc=crcTable[(crc^byte)&0xff]^(crc>>>8); return (crc^0xffffffff)>>>0; }
  function put16(view, offset, value) { view.setUint16(offset, value, true); }
  function put32(view, offset, value) { view.setUint32(offset, value, true); }
  function safeArchivePath(value) { const normalized=String(value).replace(/\\/g,'/').replace(/^\.\//,''); const parts=normalized.split('/'); if(!normalized||normalized.startsWith('/')||parts.some(part=>!part||part==='.'||part==='..'||part.startsWith('.')))throw new Error(`Unsupported file path: ${value}`); return normalized; }
  async function createZip(files) {
    const encoder=new TextEncoder(); const localParts=[]; const centralParts=[]; let offset=0; const now=new Date(); const dosTime=(now.getHours()<<11)|(now.getMinutes()<<5)|(Math.floor(now.getSeconds()/2)); const dosDate=((Math.max(1980,now.getFullYear())-1980)<<9)|((now.getMonth()+1)<<5)|now.getDate();
    for(const file of files){ const name=safeArchivePath(file.archivePath); const nameBytes=encoder.encode(name); const bytes=new Uint8Array(await file.file.arrayBuffer()); if(bytes.byteLength>0xffffffff||offset>0xffffffff)throw new Error('This website is too large to package.'); const checksum=crc32(bytes); const local=new Uint8Array(30+nameBytes.length); const lv=new DataView(local.buffer); put32(lv,0,0x04034b50);put16(lv,4,20);put16(lv,6,0x0800);put16(lv,8,0);put16(lv,10,dosTime);put16(lv,12,dosDate);put32(lv,14,checksum);put32(lv,18,bytes.length);put32(lv,22,bytes.length);put16(lv,26,nameBytes.length);put16(lv,28,0);local.set(nameBytes,30);localParts.push(local,bytes);
      const central=new Uint8Array(46+nameBytes.length);const cv=new DataView(central.buffer);put32(cv,0,0x02014b50);put16(cv,4,20);put16(cv,6,20);put16(cv,8,0x0800);put16(cv,10,0);put16(cv,12,dosTime);put16(cv,14,dosDate);put32(cv,16,checksum);put32(cv,20,bytes.length);put32(cv,24,bytes.length);put16(cv,28,nameBytes.length);put16(cv,30,0);put16(cv,32,0);put16(cv,34,0);put16(cv,36,0);put32(cv,38,0);put32(cv,42,offset);central.set(nameBytes,46);centralParts.push(central);offset+=local.length+bytes.length;
    }
    const centralSize=centralParts.reduce((sum,part)=>sum+part.length,0);if(files.length>65535||offset+centralSize>0xffffffff)throw new Error('This folder contains too many files to package.');const end=new Uint8Array(22);const ev=new DataView(end.buffer);put32(ev,0,0x06054b50);put16(ev,4,0);put16(ev,6,0);put16(ev,8,files.length);put16(ev,10,files.length);put32(ev,12,centralSize);put32(ev,16,offset);put16(ev,20,0);return new Blob([...localParts,...centralParts,end],{type:'application/zip'});
  }
  function updateDeployButton() { const ready=Boolean($('#deployWebsite')?.value&&state.upload); const button=$('#deployButton'); if(button){button.disabled=!ready;button.innerHTML=ready?'Deploy website <span>→</span>':'Choose a website and files <span>→</span>'; } }
  function clearUpload() { state.upload=null;state.uploadKind='';$('#singleFile').value='';$('#folderFiles').value='';$('#zipFile').value='';$('#uploadPreview').hidden=true;$('#selectedFile').textContent='';$('#selectedMeta').textContent='';$('#fileList').innerHTML='';setMessage('#deployMessage','');updateDeployButton(); }
  function setUpload(kind, files) {
    if(!files.length)return; let selected=[];
    if(kind==='html'){const file=files[0];if(!/\.html?$/i.test(file.name)){setMessage('#deployMessage','Choose an .html file.',true);return;}selected=[{file,archivePath:'index.html'}];}
    else if(kind==='folder'){const rootPrefix=(files[0].webkitRelativePath||'').split('/')[0];selected=files.map(file=>{const relative=file.webkitRelativePath||file.name;const path=relative.startsWith(`${rootPrefix}/`)?relative.slice(rootPrefix.length+1):relative;return{file,archivePath:path};}).filter(item=>item.archivePath);if(!selected.some(item=>item.archivePath.toLowerCase()==='index.html')){setMessage('#deployMessage','This folder needs an index.html file at its top level.',true);return;}}
    else {const file=files[0];if(!file.name.toLowerCase().endsWith('.zip')){setMessage('#deployMessage','Choose a .zip archive.',true);return;}if(file.size>MAX_UPLOAD_BYTES){setMessage('#deployMessage','This ZIP exceeds the 50 MB upload limit.',true);return;}state.upload={kind:'zip',file,files:[]};state.uploadKind='zip';renderUploadPreview(file.name,file.size,['Existing ZIP archive']);return;}
    const total=selected.reduce((sum,item)=>sum+item.file.size,0);if(total>MAX_UPLOAD_BYTES){setMessage('#deployMessage','The selected files exceed the 50 MB upload limit.',true);return;}
    try{selected.forEach(item=>safeArchivePath(item.archivePath));}catch(error){setMessage('#deployMessage',error.message,true);return;}
    state.upload={kind,files:selected,total};state.uploadKind=kind;const title=kind==='html'?files[0].name:`${files.length} files in ${rootPrefixName(files[0])}`;renderUploadPreview(title,total,selected.slice(0,4).map(item=>item.archivePath).concat(selected.length>4?[`and ${selected.length-4} more…`]:[]));setMessage('#deployMessage','');updateDeployButton();
  }
  function rootPrefixName(file){const path=file.webkitRelativePath||'';return path.split('/')[0]||'website folder';}
  function renderUploadPreview(name,size,items){$('#uploadPreview').hidden=false;$('#selectedFile').textContent=name;$('#selectedMeta').textContent=`${formatBytes(size)} · ${state.upload?.kind==='zip'?'ZIP archive':`${state.upload?.files?.length||0} files`}`;$('#fileList').innerHTML=items.map(item=>`<div>${escapeHtml(item)}</div>`).join('');updateDeployButton();}
  async function deployWebsite() {
    const websiteId=$('#deployWebsite').value;if(!websiteId)return setMessage('#deployMessage','Choose a website first.',true);if(!state.upload)return setMessage('#deployMessage','Choose an HTML page, a website folder, or ZIP first.',true);
    const button=$('#deployButton');button.disabled=true;
    try{let archive;if(state.upload.kind==='zip'){archive=state.upload.file;}else{setMessage('#deployMessage','Preparing your website files…');archive=await createZip(state.upload.files);if(archive.size>MAX_UPLOAD_BYTES)throw new Error('The packaged website exceeds the 50 MB upload limit.');}
      setMessage('#deployMessage','Uploading and publishing your website…');button.textContent='Publishing…';const form=new FormData();form.append('file',archive,state.upload.kind==='zip'?state.upload.file.name:'website.zip');const result=await api(`/api/websites/${encodeURIComponent(websiteId)}/deploy`,{method:'POST',body:form});clearUpload();await loadWebsites();setMessage('#deployMessage',result.message||'Your website is live.');showToast('Website deployed successfully.');
    }catch(error){setMessage('#deployMessage',error.message,true);}finally{button.disabled=false;updateDeployButton();}
  }
  async function loadVersions(websiteId) {
    const container=$('#versionList');if(!websiteId){container.textContent='Choose a website to see its deployment history.';return;}container.textContent='Loading your versions…';
    try{const data=await api(`/api/websites/${encodeURIComponent(websiteId)}/versions`);const versions=Array.isArray(data.versions)?data.versions:[];state.versions.set(String(websiteId),versions);container.innerHTML=versions.length?versions.map(version=>`<div class="version-row"><span class="version-badge">${Number(version.version_number)||'↗'}</span><div class="version-info"><strong>Version ${Number(version.version_number)||'?'}</strong>${version.is_current?'<span class="current-tag">LIVE</span>':''}<small>${escapeHtml(formatDate(version.created_at))} · ${escapeHtml(formatBytes(version.storage_bytes||0))}</small></div>${version.is_current?'':`<button class="small-button" data-action="restore" data-website-id="${Number(websiteId)}" data-version-id="${Number(version.id)}">Restore this version</button>`}</div>`).join(''):'<div class="empty-state">No deployments yet. Publish your first website to start a history.</div>';renderDashboard();}catch(error){container.textContent=error.message;}
  }
  function renderSettings() {
    const websiteId=$('#settingsWebsite').value;const site=state.websites.find(item=>String(item.id)===String(websiteId));const container=$('#settingsDetails');if(!site){container.textContent='Choose a website to manage its settings.';return;}
    container.innerHTML=`<div class="settings-detail"><div><span class="muted">Website address</span><strong>${escapeHtml(domainFor(site))}</strong></div><a class="small-button" href="https://${escapeHtml(domainFor(site))}/" target="_blank" rel="noopener noreferrer">Open website ↗</a></div><div class="settings-detail"><div><span class="muted">Visibility</span><strong>${escapeHtml(site.visibility)}</strong></div><button class="small-button" data-action="visibility" data-id="${Number(site.id)}">Make ${site.visibility==='private'?'public':'private'}</button></div><div class="settings-detail"><div><span class="muted">Subdomain</span><strong>${escapeHtml(site.subdomain)}</strong></div><button class="small-button" data-action="rename" data-id="${Number(site.id)}">Change address</button></div><div class="settings-detail"><div><span class="muted">Created</span><strong>${escapeHtml(formatDate(site.created_at))}</strong></div></div><div class="settings-danger"><strong>Delete website</strong><p class="muted">This permanently deletes this website and its deployment versions. This can’t be undone.</p><button class="danger-button" data-action="delete" data-id="${Number(site.id)}">Delete website</button></div>`;
  }
  async function handleAction(event) {
    const button=event.target.closest('[data-action]');if(!button)return;const action=button.dataset.action;const id=button.dataset.id;
    try{if(action==='copy'){await navigator.clipboard.writeText(`https://${button.dataset.domain}/`);showToast('Website link copied.');}
      else if(action==='settings'){ $('#settingsWebsite').value=id;location.hash='settings';switchPage('settings');renderSettings(); }
      else if(action==='deploy'){ $('#deployWebsite').value=id;updateDeployButton();location.hash='deploy';switchPage('deploy'); }
      else if(action==='versions'){ $('#versionWebsite').value=id;location.hash='versions';switchPage('versions');await loadVersions(id); }
      else if(action==='restore'){if(!confirm('Restore this version? It will become the live website.'))return;await api(`/api/websites/${encodeURIComponent(button.dataset.websiteId)}/restore/${encodeURIComponent(button.dataset.versionId)}`,{method:'POST'});await loadWebsites();await loadVersions(button.dataset.websiteId);showToast('Previous version restored.');}
      else if(action==='visibility'){const site=state.websites.find(item=>String(item.id)===String(id));const visibility=site.visibility==='private'?'public':'private';await api(`/api/websites/${encodeURIComponent(id)}/visibility`,{method:'PATCH',body:{visibility}});await loadWebsites();$('#settingsWebsite').value=id;renderSettings();showToast(`Website is now ${visibility}.`);}
      else if(action==='rename'){const site=state.websites.find(item=>String(item.id)===String(id));const next=prompt('Enter the new subdomain (letters, numbers and hyphens):',site.subdomain);if(next===null||!next.trim())return;await api(`/api/websites/${encodeURIComponent(id)}/rename`,{method:'PATCH',body:{subdomain:next.trim()}});await loadWebsites();$('#settingsWebsite').value=id;renderSettings();showToast('Website address updated.');}
      else if(action==='delete'){const site=state.websites.find(item=>String(item.id)===String(id));if(!confirm(`Permanently delete ${site.subdomain}.${DOMAIN} and all its versions? This cannot be undone.`))return;await api(`/api/websites/${encodeURIComponent(id)}`,{method:'DELETE'});await loadWebsites();$('#settingsWebsite').value='';renderSettings();showToast('Website deleted.');}
    }catch(error){showToast(error.message);}
  }
  async function logout(){try{await api('/api/auth/logout',{method:'POST'});}catch(error){showToast(error.message);}state.user=null;state.websites=[];state.versions.clear();state.otpRequested=false;$('#authForm').reset();showAuth('You have been signed out.');}
  document.addEventListener('DOMContentLoaded',()=>{
    $('#authForm').addEventListener('submit',handleAuthSubmit);$('#authBack').addEventListener('click',()=>{state.otpRequested=false;showAuth();});$('#createWebsiteForm').addEventListener('submit',createWebsite);$('#showCreateWebsite').addEventListener('click',()=>{$('#createWebsitePanel').hidden=false;$('#newSubdomain').focus();});$('#closeCreateWebsite').addEventListener('click',()=>{$('#createWebsitePanel').hidden=true;});$('#cancelCreateWebsite').addEventListener('click',()=>{$('#createWebsitePanel').hidden=true;});$('#deployButton').addEventListener('click',deployWebsite);
    $('#singleFile').addEventListener('change',event=>setUpload('html',[...event.target.files]));$('#folderFiles').addEventListener('change',event=>setUpload('folder',[...event.target.files]));$('#zipFile').addEventListener('change',event=>setUpload('zip',[...event.target.files]));$('#clearUpload').addEventListener('click',clearUpload);$('#deployWebsite').addEventListener('change',updateDeployButton);$('#versionWebsite').addEventListener('change',event=>loadVersions(event.target.value));$('#settingsWebsite').addEventListener('change',renderSettings);$('#websiteSearch').addEventListener('input',renderWebsiteList);$('#logoutButton').addEventListener('click',logout);$('#menuButton').addEventListener('click',()=>$('#sidebar').classList.toggle('open'));
    document.addEventListener('click',handleAction);document.addEventListener('click',event=>{const link=event.target.closest('[data-page],[data-go]');if(!link)return;const page=link.dataset.page||link.dataset.go;if(page){if(link.dataset.go)location.hash=page;switchPage(page);}});window.addEventListener('hashchange',()=>switchPage(location.hash.slice(1)));initializeApp();
  });
})();
