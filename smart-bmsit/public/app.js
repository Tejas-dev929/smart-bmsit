/* SMART BMSIT - single-page mobile app (vanilla JS, no build step) */
(() => {
  'use strict';

  /* ------------------------------------------------------------ helpers */
  const $ = (sel, el = document) => el.querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const ICONS = { Plumbing: '🚰', Electrical: '💡', Carpentry: '🪑', Cleaning: '🧹', Network: '📶', Other: '🛠️' };
  const SUGGESTIONS = {
    Plumbing: ['No water in the toilet', 'Tap is leaking', 'Water tank is overflowing', 'Drain is blocked', 'No hot water'],
    Electrical: ['Light is not working', 'Fan is not working', 'Power socket is broken', 'Frequent power cuts', 'Switch is sparking'],
    Carpentry: ['Bench or desk is broken', 'Door will not lock', 'Window is damaged', 'Cupboard is broken'],
    Cleaning: ['Washroom is dirty', 'Garbage is not cleared', 'Water logging outside'],
    Network: ['Wi-Fi is not working', 'Internet is very slow', 'LAN port is not working'],
    Other: ['Something is damaged', 'Safety hazard']
  };
  const LF_ICONS = { Phone: '📱', Wallet: '👛', 'ID card': '💳', Keys: '🔑', Books: '📚', Bag: '🎒', Bottle: '🧴', Other: '📦' };
  const freshLfDraft = () => ({ kind: 'lost', category: '', title: '', description: '', building: '', place: '', contact: null, photo: null });
  const STATUS_LABEL = { open: 'Open', in_progress: 'In progress', resolved: 'Resolved' };
  const ROLE_LABEL = { student: 'Student', worker: 'Staff', admin: 'Admin' };

  const state = {
    token: localStorage.getItem('cf_token') || null,
    user: safeJson(localStorage.getItem('cf_user')),
    config: null,
    issues: [], notifs: [], unread: 0, summary: null, workers: [],
    parking: { slots: [], free: 0, total: 0, live: false, last_seen: null },
    lf: [], lfTab: 'all', lfDraft: freshLfDraft(),
    loaded: false,
    loginRole: 'student', regRole: 'student',
    workerTab: 'new', adminTab: 'issues', adminFilter: '',
    draft: { category: '', description: '', building: '', place: '', photo: null },
    lastNotifId: null,
    installEvt: null,
    signature: ''
  };

  function safeJson(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }

  function ago(iso) {
    const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
    if (s < 60) return 'just now';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} min ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} hr ago`;
    const d = Math.floor(h / 24);
    if (d < 7) return `${d} ${d === 1 ? 'day' : 'days'} ago`;
    return new Date(iso).toLocaleDateString();
  }
  const fmt = (iso) => new Date(iso).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const where = (i) => `${i.building}${i.place ? ' - ' + i.place : ''}`;
  const titleOf = (i) => {
    const t = i.description.split('\n')[0].trim();
    return t.length > 80 ? t.slice(0, 79) + '…' : t;
  };

  function toast(text, kind = '', ms = 3500) {
    const el = document.createElement('div');
    el.className = `toast ${kind}`;
    el.textContent = text;
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), ms);
  }

  function alertToast(n) {
    const el = document.createElement('div');
    el.className = 'toast alert';
    el.innerHTML = `<b>🔔 ${esc(n.title)}</b>${esc(n.message)}`;
    el.onclick = () => { el.remove(); go(n.link || (n.issue_id ? `/issue/${n.issue_id}` : '/alerts')); };
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), 8000);
    if (navigator.vibrate) navigator.vibrate([150, 80, 150]);
  }

  /* ------------------------------------------------------------ api */
  async function api(path, opts = {}) {
    let res;
    try {
      res = await fetch(path, {
        method: opts.method || (opts.body ? 'POST' : 'GET'),
        headers: { 'Content-Type': 'application/json', ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
        body: opts.body ? JSON.stringify(opts.body) : undefined
      });
    } catch {
      throw new Error('Cannot reach the server. Check your internet connection.');
    }
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (res.status === 401 && state.token && !path.startsWith('/api/login')) {
      logout(true);
      throw new Error(data.error || 'Please log in again');
    }
    if (!res.ok) throw new Error(data.error || 'Something went wrong');
    return data;
  }

  /* tiny IndexedDB store so the service worker can read the token for background pushes */
  function kvSet(key, val) {
    return new Promise((resolve) => {
      try {
        const open = indexedDB.open('smartbmsit', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('kv');
        open.onsuccess = () => {
          const tx = open.result.transaction('kv', 'readwrite');
          if (val === null) tx.objectStore('kv').delete(key); else tx.objectStore('kv').put(val, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        };
        open.onerror = () => resolve();
      } catch { resolve(); }
    });
  }

  /* ------------------------------------------------------------ session */
  function setSession(data) {
    state.token = data.token;
    state.user = data.user;
    localStorage.setItem('cf_token', data.token);
    localStorage.setItem('cf_user', JSON.stringify(data.user));
    kvSet('token', data.token);
    state.loaded = false; state.issues = []; state.notifs = []; state.unread = 0;
    state.lastNotifId = null; state.signature = '';
    startPolling();
    enablePush(false).catch(() => {});
    go('/');
  }

  async function logout(expired) {
    stopPolling();
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = reg && (await reg.pushManager.getSubscription());
      if (sub) await sub.unsubscribe();
    } catch { /* ignore */ }
    state.token = null; state.user = null;
    localStorage.removeItem('cf_token'); localStorage.removeItem('cf_user');
    kvSet('token', null);
    state.issues = []; state.notifs = []; state.unread = 0; state.summary = null; state.workers = [];
    state.lf = []; state.parking = { slots: [], free: 0, total: 0, live: false, last_seen: null }; state.lfDraft = freshLfDraft();
    location.hash = '#/login';
    render();
    if (expired === true) toast('Please log in again', 'err');
  }

  /* ------------------------------------------------------------ routing */
  function route() {
    const parts = (location.hash.replace(/^#/, '') || '/').split('/').filter(Boolean);
    return { name: parts[0] || 'home', id: parts[1] };
  }
  function go(path) {
    const target = `#${path}`;
    if (location.hash === target) render(); else location.hash = target;
  }
  window.addEventListener('hashchange', () => { render(); refreshData(); window.scrollTo(0, 0); });

  /* ------------------------------------------------------------ data loading & polling */
  async function refreshData(force) {
    if (!state.user) return;
    try {
      const jobs = [
        api('/api/notifications'), api('/api/issues'),
        api('/api/parking').catch(() => null), api('/api/lostfound').catch(() => null)
      ];
      if (state.user.role === 'admin') jobs.push(api('/api/admin/summary'), api('/api/admin/workers'));
      const [n, i, p, l, s, w] = await Promise.all(jobs);

      const maxId = n.notifications.reduce((m, x) => Math.max(m, x.id), 0);
      if (state.lastNotifId === null) {
        state.lastNotifId = maxId;
      } else if (maxId > state.lastNotifId) {
        const fresh = n.notifications.filter((x) => x.id > state.lastNotifId && !x.is_read);
        state.lastNotifId = maxId;
        fresh.slice(0, 3).reverse().forEach(alertToast);
      }
      state.notifs = n.notifications; state.unread = n.unread; state.issues = i.issues;
      if (p) state.parking = p.parking;
      if (l) state.lf = l.items;
      if (s) { state.summary = s; state.workers = w.workers; }
      state.loaded = true;

      const sig = JSON.stringify([
        state.issues.map((x) => [x.id, x.status, x.worker && x.worker.id]), state.unread, state.notifs.length, state.summary, state.workers,
        state.parking.slots.map((x) => [x.code, x.occupied]), state.parking.live, state.lf.map((x) => [x.id, x.status])
      ]);
      const r = route().name;
      if (force || sig !== state.signature) {
        state.signature = sig;
        if (r !== 'report' && r !== 'profile' && r !== 'lostnew') render();
      }
    } catch (e) {
      if (!state.loaded) { state.loaded = true; render(); }
    }
  }

  let pollTimer = null;
  function startPolling() {
    stopPolling();
    refreshData(true);
    pollTimer = setInterval(() => { if (document.visibilityState === 'visible') refreshData(); }, 8000);
  }
  function stopPolling() { if (pollTimer) clearInterval(pollTimer); pollTimer = null; }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshData(); });
  window.addEventListener('online', () => { $('#offline').hidden = true; refreshData(); });
  window.addEventListener('offline', () => { $('#offline').hidden = false; });

  /* ------------------------------------------------------------ push notifications */
  const b64uToU8 = (b64) => {
    const pad = '='.repeat((4 - (b64.length % 4)) % 4);
    const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  };

  async function enablePush(interactive) {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      if (interactive) toast('This browser does not support alerts when the app is closed. Please use Chrome on Android.', 'err', 5000);
      return false;
    }
    let perm = Notification.permission;
    if (perm === 'default' && interactive) perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      if (interactive) toast('Notifications are blocked. Allow them in your phone settings for SMART BMSIT.', 'err', 5000);
      return false;
    }
    if (!state.config) return false;
    const reg = await navigator.serviceWorker.ready;
    const key = state.config.vapidPublicKey;
    let sub = await reg.pushManager.getSubscription();
    if (sub && localStorage.getItem('cf_vapid') !== key) { await sub.unsubscribe(); sub = null; }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToU8(key) });
    localStorage.setItem('cf_vapid', key);
    await api('/api/push/subscribe', { body: { endpoint: sub.endpoint } });
    if (interactive) toast('Alerts are on. You will be notified even when the app is closed.', 'ok');
    return true;
  }

  /* ------------------------------------------------------------ view building blocks */
  function topbar({ title, sub, back }) {
    return `<header class="topbar">
      ${back ? '<button class="iconbtn" data-act="back" aria-label="Back">←</button>' : ''}
      <h1>${esc(title)}${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</h1>
    </header>`;
  }

  function nav(active) {
    const role = state.user.role;
    const park = ['parking', '🅿️', 'Parking', '/parking'];
    const lost = ['lost', '🔍', 'Lost/Found', '/lost'];
    const items = role === 'student'
      ? [['home', '🏠', 'Home', '/'], ['report', '➕', 'Report', '/report'], park, lost, ['alerts', '🔔', 'Alerts', '/alerts'], ['profile', '👤', 'Profile', '/profile']]
      : role === 'worker'
        ? [['home', '🛠️', 'Jobs', '/'], park, lost, ['alerts', '🔔', 'Alerts', '/alerts'], ['profile', '👤', 'Profile', '/profile']]
        : [['home', '📊', 'Dashboard', '/'], park, lost, ['alerts', '🔔', 'Alerts', '/alerts'], ['profile', '👤', 'Profile', '/profile']];
    return `<nav class="bottomnav ${items.length > 5 ? 'six' : ''}">${items.map(([key, ico, label, to]) => `
      <button class="navbtn ${active === key ? 'active' : ''}" data-act="goto" data-to="${to}">
        <span class="ico">${ico}</span>${label}${key === 'alerts' && state.unread ? `<span class="badge">${state.unread}</span>` : ''}
      </button>`).join('')}</nav>`;
  }

  const spinner = '<div class="empty"><div class="spinner" style="margin:30px auto"></div></div>';

  function issueCard(i, o = {}) {
    const who = o.showStudent ? `<div class="meta">👤 ${esc(i.student.name)} (${esc(i.student.usn)})</div>` : '';
    const wk = i.worker && o.showWorker !== false ? `<div class="meta">🔧 ${esc(i.worker.name)}</div>` : '';
    let actions = '';
    if (o.accept) actions = `<button class="btn success block mt" data-act="accept" data-id="${i.id}">✅ Accept this job</button>`;
    if (o.finish) actions = `<button class="btn block mt" data-act="finish" data-id="${i.id}">🏁 Mark work finished</button>`;
    return `<div class="card tap" data-act="open" data-id="${i.id}">
      <div class="issue-head">
        <div class="cat-icon">${ICONS[i.category] || '🛠️'}</div>
        <div class="grow">
          <div class="issue-title">${esc(titleOf(i))}</div>
          <div class="meta">📍 ${esc(where(i))}</div>${who}${wk}
          <div class="meta">${esc(i.category)} · ${ago(i.created_at)}</div>
        </div>
        <span class="pill ${i.status}">${STATUS_LABEL[i.status]}</span>
      </div>
      ${i.photo_url ? `<img class="thumb" loading="lazy" src="${esc(i.photo_url)}" alt="Photo of the problem">` : ''}
      ${actions}
    </div>`;
  }

  function pushBanner() {
    if (!('Notification' in window) || Notification.permission !== 'default') return '';
    return `<div class="banner"><p class="grow">${state.user.role === 'worker'
      ? 'Turn on alerts to get notified the moment a new job comes in.'
      : 'Turn on alerts to know when your issue is accepted and fixed.'}</p>
      <button class="btn sm amber" data-act="enable-push">Turn on</button></div>`;
  }

  /* ------------------------------------------------------------ auth views */
  function viewAuth(mode) {
    const isLogin = mode === 'login';
    const role = isLogin ? state.loginRole : state.regRole;
    const tabs = isLogin ? ['student', 'worker', 'admin'] : ['student', 'worker'];
    const trades = (state.config ? state.config.trades : ['Plumbing', 'Electrical', 'Carpentry', 'Cleaning', 'Network', 'Other']);

    let fields;
    if (isLogin) {
      const f = {
        student: ['USN', 'e.g. 1AB22CS001', 'text', 'characters'],
        worker: ['Mobile number', '10-digit mobile number', 'tel', 'off'],
        admin: ['Admin ID', 'admin', 'text', 'off']
      }[role];
      fields = `<div class="field"><label for="f-id">${f[0]}</label>
          <input id="f-id" name="id" type="${f[2]}" ${role === 'worker' ? 'inputmode="numeric" maxlength="10"' : ''} autocapitalize="${f[3]}" autocomplete="username" placeholder="${f[1]}" required></div>
        ${pwField('Password', 'current-password')}`;
    } else if (role === 'student') {
      fields = `<div class="field"><label for="f-usn">USN</label><input id="f-usn" name="usn" autocapitalize="characters" placeholder="e.g. 1AB22CS001" required></div>
        <div class="field"><label for="f-name">Full name</label><input id="f-name" name="name" autocomplete="name" required></div>
        <div class="field"><label for="f-phone">Mobile number <span class="muted">(optional)</span></label><input id="f-phone" name="phone" type="tel" inputmode="numeric" maxlength="10"></div>
        ${pwField('Create password', 'new-password', 'At least 6 characters')}`;
    } else {
      fields = `<div class="field"><label for="f-name">Full name</label><input id="f-name" name="name" autocomplete="name" required></div>
        <div class="field"><label for="f-phone">Mobile number</label><input id="f-phone" name="phone" type="tel" inputmode="numeric" maxlength="10" placeholder="You will log in with this number" required></div>
        <div class="field"><label for="f-trade">Your trade</label><select id="f-trade" name="trade" required>
          <option value="">Choose...</option>${trades.map((t) => `<option>${esc(t)}</option>`).join('')}</select>
          <div class="hint">You will be notified about issues in this category.</div></div>
        ${pwField('Create password', 'new-password', 'At least 6 characters')}`;
    }

    return `<div class="screen">
      <div class="auth-hero"><img src="/icons/icon-192.png" alt=""><h1>SMART BMSIT</h1><p>Report it. Track it. Get it fixed.</p></div>
      <div class="auth-card">
        <div class="seg" role="tablist">${tabs.map((t) => `<button type="button" class="${role === t ? 'active' : ''}" data-act="${isLogin ? 'login-role' : 'reg-role'}" data-role="${t}">${ROLE_LABEL[t]}</button>`).join('')}</div>
        <div id="auth-err"></div>
        <form data-form="${mode}" novalidate>
          ${fields}
          <button class="btn block" type="submit">${isLogin ? 'Log in' : 'Create account'}</button>
        </form>
      </div>
      <div class="auth-foot">
        ${isLogin
          ? (role === 'admin' ? 'Admin accounts are created by the college.' : `New here? <button class="link" data-act="goto" data-to="/register">Register</button>`)
          : `Already registered? <button class="link" data-act="goto" data-to="/login">Log in</button>`}
        ${state.installEvt ? '<div class="mt"><button class="btn sm ghost" data-act="install">📲 Install the app</button></div>' : ''}
      </div>
    </div>`;
  }

  function pwField(label, auto, hint) {
    return `<div class="field"><label for="f-pw">${label}</label>
      <div class="pwwrap"><input id="f-pw" name="password" type="password" autocomplete="${auto}" required>
      <button type="button" data-act="toggle-pw">Show</button></div>${hint ? `<div class="hint">${hint}</div>` : ''}</div>`;
  }

  /* ------------------------------------------------------------ student views */
  function viewStudentHome() {
    const mine = state.issues;
    const c = (s) => mine.filter((i) => i.status === s).length;
    const body = !state.loaded ? spinner : `
      ${pushBanner()}
      <div class="stats">
        <div class="stat open"><b>${c('open')}</b><span>Open</span></div>
        <div class="stat in_progress"><b>${c('in_progress')}</b><span>In progress</span></div>
        <div class="stat resolved"><b>${c('resolved')}</b><span>Resolved</span></div>
      </div>
      ${parkGlance()}
      <div class="section-title" style="margin-top:4px">My reports</div>
      ${mine.length ? mine.map((i) => issueCard(i)).join('') : `
        <div class="empty"><div class="big">🧰</div><h3>No reports yet</h3>
        <p>See something broken on campus? Report it and the right person will be alerted instantly.</p>
        <button class="btn" data-act="goto" data-to="/report">Report an issue</button></div>`}`;
    return `<div class="screen">${topbar({ title: `Hi, ${state.user.name.split(' ')[0]} 👋`, sub: `USN ${state.user.login_id}` })}
      <main class="content">${body}</main>
      ${state.loaded && mine.length ? '<button class="fab" data-act="goto" data-to="/report">＋ Report issue</button>' : ''}
      ${nav('home')}</div>`;
  }

  function viewReport() {
    const d = state.draft;
    const cfg = state.config || { categories: Object.keys(ICONS), buildings: [] };
    return `<div class="screen">${topbar({ title: 'Report an issue', sub: 'Tell us what is wrong and where' })}
      <main class="content"><form data-form="report" novalidate>
        <div class="field"><label>What kind of problem?</label>
          <div class="catgrid">${cfg.categories.map((c) => `
            <button type="button" class="catbtn ${d.category === c ? 'active' : ''}" data-act="pick-cat" data-v="${esc(c)}"><span class="ico">${ICONS[c] || '🛠️'}</span>${esc(c)}</button>`).join('')}</div></div>
        <div class="field"><label for="r-desc">Describe the problem</label>
          ${d.category ? `<div class="chips">${(SUGGESTIONS[d.category] || []).map((s) => `<button type="button" class="chip" data-act="pick-sugg" data-v="${esc(s)}">${esc(s)}</button>`).join('')}</div>` : ''}
          <textarea id="r-desc" data-bind="description" placeholder="e.g. Water is not coming in the toilet">${esc(d.description)}</textarea></div>
        <div class="field"><label for="r-building">Building / area</label>
          <select id="r-building" data-bind="building"><option value="">Choose...</option>
            ${cfg.buildings.map((b) => `<option ${d.building === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select></div>
        <div class="field"><label for="r-place">Exact place <span class="muted">(floor, room, landmark)</span></label>
          <input id="r-place" data-bind="place" value="${esc(d.place)}" maxlength="120" placeholder="e.g. 2nd floor, near room 204"></div>
        <div class="field"><label>Photo <span class="muted">(optional, helps the worker)</span></label>
          ${d.photo
            ? `<div class="photo-box"><img src="${d.photo}" alt="Selected photo"><button type="button" data-act="remove-photo">Remove</button></div>`
            : `<label class="photo-pick" for="r-photo">📷 Take or choose a photo</label>`}
          <input id="r-photo" type="file" accept="image/*" hidden></div>
        <div id="report-err"></div>
        <button class="btn block" type="submit">Send report</button>
      </form></main>${nav('report')}</div>`;
  }

  /* ------------------------------------------------------------ worker views */
  function viewWorkerHome() {
    const me = state.user.id;
    const groups = {
      new: state.issues.filter((i) => i.status === 'open'),
      mine: state.issues.filter((i) => i.status === 'in_progress' && i.worker && i.worker.id === me),
      done: state.issues.filter((i) => i.status === 'resolved' && i.worker && i.worker.id === me)
    };
    const tab = state.workerTab;
    const list = groups[tab];
    const empty = {
      new: ['😌', 'No new jobs', 'New issues in your trade will show up here with an alert.'],
      mine: ['📋', 'No active jobs', 'Accept a job from the New tab to start working.'],
      done: ['🏆', 'Nothing finished yet', 'Jobs you complete will be listed here.']
    }[tab];
    const body = !state.loaded ? spinner : `${pushBanner()}
      <div class="seg">${[['new', 'New'], ['mine', 'My jobs'], ['done', 'Done']].map(([k, l]) =>
        `<button class="${tab === k ? 'active' : ''}" data-act="worker-tab" data-v="${k}">${l} (${groups[k].length})</button>`).join('')}</div>
      ${list.length
        ? list.map((i) => issueCard(i, { showStudent: false, accept: tab === 'new', finish: tab === 'mine' })).join('')
        : `<div class="empty"><div class="big">${empty[0]}</div><h3>${empty[1]}</h3><p>${empty[2]}</p></div>`}`;
    return `<div class="screen">${topbar({ title: 'My jobs', sub: `${state.user.trade} · ${state.user.name}` })}
      <main class="content">${body}</main>${nav('home')}</div>`;
  }

  /* ------------------------------------------------------------ admin views */
  function viewAdminHome() {
    const s = state.summary;
    const max = s ? Math.max(1, ...s.by_category.map((x) => x.count)) : 1;
    let body = !state.loaded || !s ? spinner : `
      <div class="stats four">
        <div class="stat open"><b>${s.open}</b><span>Open</span></div>
        <div class="stat in_progress"><b>${s.in_progress}</b><span>In progress</span></div>
        <div class="stat resolved"><b>${s.resolved}</b><span>Resolved</span></div>
        <div class="stat"><b>${s.avg_resolution_hours == null ? '-' : s.avg_resolution_hours + ' h'}</b><span>Avg. time to fix</span></div>
      </div>
      <div class="stats">
        <div class="stat tap" data-act="goto" data-to="/parking"><b>${s.parking_free}/${s.parking_total}</b><span>Parking free</span></div>
        <div class="stat tap" data-act="goto" data-to="/lost"><b>${s.lost_open}</b><span>Lost items</span></div>
        <div class="stat tap" data-act="goto" data-to="/lost"><b>${s.found_open}</b><span>Found items</span></div>
      </div>
      ${s.by_category.length ? `<div class="card"><div class="section-title" style="margin:0 0 6px">Issues by category</div>
        ${s.by_category.map((x) => `<div class="bar-row"><span>${ICONS[x.category] || ''} ${esc(x.category)}</span><div class="bar"><i style="width:${Math.round((x.count / max) * 100)}%"></i></div><b>${x.count}</b></div>`).join('')}</div>` : ''}
      <div class="seg">${[['issues', 'Issues'], ['workers', `Staff (${state.workers.length})`]].map(([k, l]) =>
        `<button class="${state.adminTab === k ? 'active' : ''}" data-act="admin-tab" data-v="${k}">${l}</button>`).join('')}</div>`;
    if (state.loaded && s) {
      if (state.adminTab === 'issues') {
        const list = state.issues.filter((i) => !state.adminFilter || i.status === state.adminFilter);
        body += `<div class="chips">${[['', 'All'], ['open', 'Open'], ['in_progress', 'In progress'], ['resolved', 'Resolved']].map(([k, l]) =>
          `<button class="chip ${state.adminFilter === k ? 'active' : ''}" data-act="admin-filter" data-v="${k}">${l}</button>`).join('')}</div>
          ${list.length ? list.map((i) => issueCard(i, { showStudent: true })).join('') : '<div class="empty"><div class="big">🎉</div><h3>Nothing here</h3></div>'}`;
      } else {
        body += state.workers.length ? state.workers.map((w) => `
          <div class="card"><div class="row"><div class="cat-icon">${ICONS[w.trade] || '🛠️'}</div>
            <div class="grow"><div class="issue-title">${esc(w.name)}</div><div class="meta">${esc(w.trade)} · ${esc(w.phone || '')}</div>
            <div class="meta">${w.active} active · ${w.done} finished</div></div>
            <a class="btn sm ghost" href="tel:${esc(w.phone || '')}">📞</a></div></div>`).join('')
          : '<div class="empty"><div class="big">👷</div><h3>No staff registered yet</h3><p>Staff can register from the app login screen.</p></div>';
      }
    }
    return `<div class="screen">${topbar({ title: 'Dashboard', sub: 'SMART BMSIT admin' })}<main class="content">${body}</main>${nav('home')}</div>`;
  }

  /* ------------------------------------------------------------ issue detail */
  function viewIssue(id) {
    const i = state.issues.find((x) => String(x.id) === String(id));
    if (!i) return `<div class="screen">${topbar({ title: `Issue #${id}`, back: true })}<main class="content no-nav">${spinner}</main></div>`;
    const u = state.user;
    const mine = i.worker && i.worker.id === u.id;
    const steps = [`<li class="done"><span class="dot"></span><b>Reported</b><span class="muted small">${fmt(i.created_at)}${u.role === 'student' ? '' : ' by ' + esc(i.student.name)}</span></li>`];
    if (i.accepted_at && i.worker) {
      steps.push(`<li class="done"><span class="dot"></span><b>${esc(i.worker.name)} accepted</b><span class="muted small">${fmt(i.accepted_at)} · ${esc(i.worker.trade || '')}</span></li>`);
    } else {
      steps.push(`<li class="now"><span class="dot"></span><b>Waiting for a ${esc(i.category)} worker</b><span class="muted small">Workers have been alerted</span></li>`);
    }
    if (i.completed_at) {
      steps.push(`<li class="done"><span class="dot"></span><b>Work finished</b><span class="muted small">${fmt(i.completed_at)}</span>${i.completion_note ? `<div class="meta">“${esc(i.completion_note)}”</div>` : ''}</li>`);
    } else {
      steps.push(`<li><span class="dot"></span><b class="muted">Work finished</b></li>`);
    }

    let actions = '';
    if (u.role === 'worker') {
      if (i.status === 'open') actions = `<button class="btn success block mt" data-act="accept" data-id="${i.id}">✅ Accept this job</button>`;
      if (i.status === 'in_progress' && mine) actions = `<button class="btn block mt" data-act="finish" data-id="${i.id}">🏁 Mark work finished</button>`;
      if (i.student.phone) actions += `<a class="btn outline block mt-s" href="tel:${esc(i.student.phone)}">📞 Call student</a>`;
    }
    if (u.role === 'admin' && i.status !== 'resolved') {
      const ws = [...state.workers].sort((a, b) => (b.trade === i.category) - (a.trade === i.category));
      actions = ws.length ? `<div class="card mt"><div class="field" style="margin:0 0 10px"><label for="assign-worker">Assign to a worker</label>
        <select id="assign-worker">${ws.map((w) => `<option value="${w.id}" ${i.worker && i.worker.id === w.id ? 'selected' : ''}>${esc(w.name)} · ${esc(w.trade)} (${w.active} active)</option>`).join('')}</select></div>
        <button class="btn block" data-act="assign" data-id="${i.id}">Assign job</button></div>` : '';
    }
    if (u.role === 'student' && i.worker && i.worker.phone && i.status === 'in_progress') {
      actions = `<a class="btn ghost block mt" href="tel:${esc(i.worker.phone)}">📞 Call ${esc(i.worker.name)}</a>`;
    }

    return `<div class="screen">${topbar({ title: `Issue #${i.id}`, sub: i.category, back: true })}
      <main class="content no-nav">
        <div class="card">
          <div class="row between"><div class="cat-icon">${ICONS[i.category] || '🛠️'}</div><span class="pill ${i.status}">${STATUS_LABEL[i.status]}</span></div>
          <p style="margin:12px 0 6px;font-size:16.5px;font-weight:600;white-space:pre-wrap;word-break:break-word">${esc(i.description)}</p>
          <div class="meta">📍 ${esc(where(i))}</div>
          ${u.role !== 'student' ? `<div class="meta">👤 ${esc(i.student.name)} (${esc(i.student.usn)})</div>` : ''}
          ${i.photo_url ? `<img class="thumb" style="max-height:260px;cursor:zoom-in" data-act="view-photo" data-src="${esc(i.photo_url)}" src="${esc(i.photo_url)}" alt="Photo of the problem">` : ''}
        </div>
        <div class="card"><div class="section-title" style="margin:0 0 12px">Progress</div><ul class="timeline">${steps.join('')}</ul></div>
        ${actions}
      </main></div>`;
  }

  /* ------------------------------------------------------------ parking */
  function parkGlance() {
    const p = state.parking;
    if (!p.total) return '';
    return `<div class="card tap row park-glance ${p.free === 0 ? 'full' : ''}" data-act="goto" data-to="/parking">
      <div class="cat-icon">🅿️</div>
      <div class="grow"><div class="issue-title">${p.free === 0 ? 'Parking is full' : `${p.free} of ${p.total} parking spots free`}</div>
      <div class="meta">${p.live ? 'Live from the sensors' : 'Tap to see which spots are free'}</div></div></div>`;
  }

  function slotTile(s, admin) {
    const inner = `<b>${esc(s.code)}</b><span>${s.occupied ? 'Taken' : 'Free'}</span><small>Changed ${ago(s.changed_at)}</small>`;
    if (!admin) return `<div class="slot ${s.occupied ? 'busy' : 'free'}">${inner}</div>`;
    if (state.parkRemove) {
      return `<button type="button" class="slot removable" data-act="remove-slot" data-code="${esc(s.code)}"><b>${esc(s.code)}</b><span>Tap to remove</span><small>${s.occupied ? 'Currently taken' : 'Currently free'}</small></button>`;
    }
    return `<button type="button" class="slot ${s.occupied ? 'busy' : 'free'}" data-act="toggle-slot" data-code="${esc(s.code)}">${inner}</button>`;
  }

  function adminSlotPanel(p) {
    const zones = [...new Set(p.slots.map((x) => x.zone))];
    return `<div class="card admin-panel">
        <div class="row"><div class="cat-icon">🛠️</div>
          <div class="grow"><div class="issue-title">Add parking slots</div>
          <div class="meta">${p.total} slot${p.total === 1 ? '' : 's'} right now. Add as many as you need, any time.</div></div></div>
        <div class="slot-form">
          <div class="field"><label for="slot-count">How many slots to add</label>
            <input id="slot-count" type="number" inputmode="numeric" min="1" max="1000" value="${esc(String(state.slotCount || 1))}" placeholder="e.g. 5"></div>
          <div class="chips">${[1, 2, 5, 10, 20].map((n) => `<button type="button" class="chip" data-act="slot-quick" data-v="${n}">+${n}</button>`).join('')}</div>
          <div class="field"><label for="slot-zone">Area name (optional)</label>
            <input id="slot-zone" type="text" maxlength="40" list="zone-list" value="${esc(state.slotZone || '')}" placeholder="Main gate parking">
            <datalist id="zone-list">${zones.map((z) => `<option value="${esc(z)}">`).join('')}</datalist></div>
          <button class="btn block" data-act="add-slots">➕ Add slots</button>
          ${p.total ? `<button class="btn ${state.parkRemove ? 'amber' : 'outline'} block mt-s" data-act="toggle-remove-mode">${state.parkRemove ? '✓ Done removing' : '🗑️ Remove slots'}</button>` : ''}
        </div>
      </div>`;
  }

  function viewParking() {
    const p = state.parking;
    const admin = state.user.role === 'admin';
    const zones = [...new Set(p.slots.map((x) => x.zone))];
    let body;
    if (!state.loaded) body = spinner;
    else {
      const panel = admin ? adminSlotPanel(p) : '';
      if (!p.total) {
        body = `<div class="empty"><div class="big">🅿️</div><h3>No parking spots set up</h3><p>${admin ? 'Add your first slots below.' : 'The admin has not added any spots yet.'}</p></div>${panel}`;
      } else {
        body = `<div class="park-hero ${p.free === 0 ? 'full' : ''}">
          <div class="park-count"><b>${p.free}</b><span>${p.free === 0 ? 'No spots free' : `of ${p.total} spots free`}</span></div>
          <div class="park-live ${p.live ? 'on' : ''}">${p.live ? 'Sensors live' : p.last_seen ? 'Sensors offline' : 'No sensors connected'}</div>
        </div>
        ${zones.map((z) => `<div class="section-title" style="margin-top:4px">${esc(z)}</div>
          <div class="park-grid">${p.slots.filter((x) => x.zone === z).map((x) => slotTile(x, admin)).join('')}</div>`).join('')}
        ${admin ? `<p class="muted small" style="margin:14px 0">${state.parkRemove ? 'Tap a spot to remove it permanently.' : 'Tap a spot to switch it between free and taken, for example when a sensor is offline.'}</p>${panel}` : ''}`;
      }
    }
    return `<div class="screen">${topbar({ title: 'Parking', sub: 'Live availability' })}<main class="content">${body}</main>${nav('parking')}</div>`;
  }

  /* ------------------------------------------------------------ lost & found */
  const lfWhere = (i) => `${i.building}${i.place ? ' - ' + i.place : ''}`;
  const lfPill = (i) => (i.status === 'returned' ? '<span class="pill resolved">Returned</span>' : `<span class="pill ${i.kind}">${i.kind === 'lost' ? 'Lost' : 'Found'}</span>`);

  function lfCard(i) {
    return `<div class="card tap" data-act="lf-open" data-id="${i.id}">
      <div class="issue-head">
        <div class="cat-icon">${LF_ICONS[i.category] || '📦'}</div>
        <div class="grow">
          <div class="issue-title">${esc(i.title)}</div>
          <div class="meta">📍 ${esc(lfWhere(i))}</div>
          <div class="meta">${esc(i.category)} · ${ago(i.created_at)}${i.mine ? ' · yours' : ''}</div>
        </div>
        ${lfPill(i)}
      </div>
      ${i.photo_url ? `<img class="thumb" loading="lazy" src="${esc(i.photo_url)}" alt="Photo of ${esc(i.title)}">` : ''}
    </div>`;
  }

  function viewLostFound() {
    const tab = state.lfTab;
    const open = state.lf.filter((i) => i.status === 'open');
    const groups = {
      all: open,
      lost: open.filter((i) => i.kind === 'lost'),
      found: open.filter((i) => i.kind === 'found'),
      mine: state.lf.filter((i) => i.mine)
    };
    const empty = {
      all: ['🔍', 'Nothing posted yet', 'Lost something or found something? Post it so the owner can reach you.'],
      lost: ['🙌', 'No lost items right now', 'When someone reports a lost item it will show up here.'],
      found: ['📭', 'No found items right now', 'Found something? Post it so the owner can claim it.'],
      mine: ['📝', 'You have not posted anything', 'Your lost and found posts will be listed here.']
    }[tab];
    const list = groups[tab];
    const body = !state.loaded ? spinner : `
      <div class="seg">${[['all', 'All'], ['lost', 'Lost'], ['found', 'Found'], ['mine', 'Mine']].map(([k, l]) =>
        `<button class="${tab === k ? 'active' : ''}" data-act="lf-tab" data-v="${k}">${l} (${groups[k].length})</button>`).join('')}</div>
      ${list.length ? list.map(lfCard).join('') : `<div class="empty"><div class="big">${empty[0]}</div><h3>${empty[1]}</h3><p>${empty[2]}</p></div>`}`;
    return `<div class="screen">${topbar({ title: 'Lost & Found', sub: 'Post what you lost or found' })}
      <main class="content">${body}</main>
      ${state.loaded ? '<button class="fab" data-act="goto" data-to="/lostnew">＋ Post item</button>' : ''}${nav('lost')}</div>`;
  }

  function viewLostNew() {
    const d = state.lfDraft;
    const cfg = state.config || {};
    const cats = cfg.lfCategories || Object.keys(LF_ICONS);
    const buildings = cfg.buildings || [];
    const lost = d.kind === 'lost';
    return `<div class="screen">${topbar({ title: 'Post an item', sub: lost ? 'Tell us what you lost' : 'Tell us what you found', back: true })}
      <main class="content no-nav"><form data-form="lostnew" novalidate>
        <div class="seg">
          <button type="button" class="${lost ? 'active' : ''}" data-act="lf-kind" data-v="lost">I lost something</button>
          <button type="button" class="${!lost ? 'active' : ''}" data-act="lf-kind" data-v="found">I found something</button>
        </div>
        <div class="field"><label>What kind of item?</label>
          <div class="catgrid">${cats.map((c) => `
            <button type="button" class="catbtn ${d.category === c ? 'active' : ''}" data-act="lf-cat" data-v="${esc(c)}"><span class="ico">${LF_ICONS[c] || '📦'}</span>${esc(c)}</button>`).join('')}</div></div>
        <div class="field"><label for="lf-title">Item name</label>
          <input id="lf-title" data-bind-lf="title" value="${esc(d.title)}" maxlength="80" placeholder="e.g. Black wallet with college ID"></div>
        <div class="field"><label for="lf-desc">Details <span class="muted">(colour, brand, marks)</span></label>
          <textarea id="lf-desc" data-bind-lf="description" placeholder="Anything that helps the owner recognise it">${esc(d.description)}</textarea></div>
        <div class="field"><label for="lf-building">${lost ? 'Where did you lose it?' : 'Where did you find it?'}</label>
          <select id="lf-building" data-bind-lf="building"><option value="">Choose...</option>
            ${buildings.map((b) => `<option ${d.building === b ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select></div>
        <div class="field"><label for="lf-place">Exact place <span class="muted">(optional)</span></label>
          <input id="lf-place" data-bind-lf="place" value="${esc(d.place)}" maxlength="120" placeholder="e.g. 2nd floor, near the stairs"></div>
        <div class="field"><label>Photo <span class="muted">(optional)</span></label>
          ${d.photo
            ? `<div class="photo-box"><img src="${d.photo}" alt="Selected photo"><button type="button" data-act="remove-lf-photo">Remove</button></div>`
            : `<label class="photo-pick" for="lf-photo">📷 Take or choose a photo</label>`}
          <input id="lf-photo" type="file" accept="image/*" hidden></div>
        <div class="field"><label for="lf-contact">Mobile number <span class="muted">(optional)</span></label>
          <input id="lf-contact" data-bind-lf="contact" type="tel" inputmode="numeric" maxlength="20" value="${esc(d.contact || '')}" placeholder="Shown to people who open this post">
          <div class="hint">Leave it empty to be contacted through app alerts only.</div></div>
        <div id="lf-err"></div>
        <button class="btn block" type="submit">${lost ? 'Post lost item' : 'Post found item'}</button>
      </form></main></div>`;
  }

  function viewLostItem(id) {
    const i = state.lf.find((x) => String(x.id) === String(id));
    if (!i) return `<div class="screen">${topbar({ title: 'Item', back: true })}<main class="content no-nav">${spinner}</main></div>`;
    const admin = state.user.role === 'admin';
    const first = (i.poster.name || '').split(' ')[0] || 'them';
    let actions = '';
    if (i.status === 'open' && !i.mine) {
      actions += `<button class="btn success block mt" data-act="lf-respond" data-id="${i.id}">${i.kind === 'found' ? '🙋 This is mine' : '🙌 I found this'}</button>`;
    }
    if (i.contact && !i.mine) actions += `<a class="btn ghost block mt-s" href="tel:${esc(i.contact)}">📞 Call ${esc(first)}</a>`;
    if (i.status === 'open' && (i.mine || admin)) {
      actions += `<button class="btn outline block mt-s" data-act="lf-resolve" data-id="${i.id}">${i.mine ? 'Mark as returned' : 'Mark as returned (admin)'}</button>`;
    }
    return `<div class="screen">${topbar({ title: i.kind === 'lost' ? 'Lost item' : 'Found item', sub: i.category, back: true })}
      <main class="content no-nav">
        <div class="card">
          <div class="row between"><div class="cat-icon">${LF_ICONS[i.category] || '📦'}</div>${lfPill(i)}</div>
          <p style="margin:12px 0 6px;font-size:17px;font-weight:700;word-break:break-word">${esc(i.title)}</p>
          ${i.description ? `<p style="margin:0 0 8px;white-space:pre-wrap;word-break:break-word;color:var(--ink-soft)">${esc(i.description)}</p>` : ''}
          <div class="meta">📍 ${esc(lfWhere(i))}</div>
          <div class="meta">👤 Posted by ${esc(i.poster.name)} (${esc(ROLE_LABEL[i.poster.role] || '')}) · ${fmt(i.created_at)}</div>
          ${i.contact ? `<div class="meta">📞 ${esc(i.contact)}</div>` : ''}
          ${i.status === 'returned' ? `<div class="meta">✅ Marked as returned${i.resolved_at ? ' on ' + fmt(i.resolved_at) : ''}</div>` : ''}
          ${i.photo_url ? `<img class="thumb" style="max-height:260px;cursor:zoom-in" data-act="view-photo" data-src="${esc(i.photo_url)}" src="${esc(i.photo_url)}" alt="Photo of ${esc(i.title)}">` : ''}
        </div>
        ${actions}
      </main></div>`;
  }

  function openRespondSheet(id) {
    const i = state.lf.find((x) => String(x.id) === String(id));
    if (!i) return;
    const found = i.kind === 'found';
    openSheet(`<h3>${found ? 'Is this yours?' : 'Did you find it?'}</h3>
      <p class="meta" style="margin:0 0 14px">${esc(i.title)}<br>📍 ${esc(lfWhere(i))}</p>
      <div class="field"><label for="resp-msg">Message <span class="muted">(optional)</span></label>
        <textarea id="resp-msg" placeholder="${found ? 'Describe something only the owner would know' : 'Where you are keeping it'}"></textarea></div>
      <div class="field"><label for="resp-phone">Your mobile number <span class="muted">(so they can reach you)</span></label>
        <input id="resp-phone" type="tel" inputmode="numeric" maxlength="20" value="${esc(state.user.phone || '')}"></div>
      <button class="btn success block" data-act="confirm-respond" data-id="${id}">Send to ${esc((i.poster.name || '').split(' ')[0] || 'the poster')}</button>
      <button class="btn outline block mt-s" data-act="close-modal">Cancel</button>`);
  }

  function openResolveSheet(id) {
    const i = state.lf.find((x) => String(x.id) === String(id));
    openSheet(`<h3>Item returned?</h3>
      <p class="meta" style="margin:0 0 14px">${esc(i ? i.title : '')}<br>It will be removed from the open lists.</p>
      <button class="btn success block" data-act="confirm-resolve" data-id="${id}">Yes, mark as returned</button>
      <button class="btn outline block mt-s" data-act="close-modal">Cancel</button>`);
  }

  /* ------------------------------------------------------------ alerts & profile */
  function viewAlerts() {
    const list = state.notifs;
    return `<div class="screen">${topbar({ title: 'Alerts', sub: state.unread ? `${state.unread} unread` : 'You are all caught up' })}
      <main class="content">
        ${state.unread ? '<div class="row" style="justify-content:flex-end;margin-bottom:10px"><button class="btn sm ghost" data-act="mark-read">Mark all as read</button></div>' : ''}
        ${!state.loaded ? spinner : list.length ? list.map((n) => `
          <div class="card tap notif ${n.is_read ? '' : 'unread'}" data-act="open-notif" data-id="${n.id}" data-issue="${n.issue_id || ''}" data-link="${esc(n.link || '')}">
            ${n.is_read ? '' : '<span class="dotmark"></span>'}
            <div class="grow"><b>${esc(n.title)}</b><div class="meta" style="color:var(--ink)">${esc(n.message)}</div><div class="meta small">${ago(n.created_at)}</div></div>
          </div>`).join('')
          : '<div class="empty"><div class="big">🔕</div><h3>No alerts yet</h3><p>Updates about your issues will appear here.</p></div>'}
      </main>${nav('alerts')}</div>`;
  }

  function viewProfile() {
    const u = state.user;
    const perm = 'Notification' in window ? Notification.permission : 'unsupported';
    return `<div class="screen">${topbar({ title: 'Profile' })}
      <main class="content">
        <div class="card"><div class="row"><div class="cat-icon" style="border-radius:50%">👤</div>
          <div class="grow"><div class="issue-title">${esc(u.name)}</div>
          <div class="meta">${ROLE_LABEL[u.role]}${u.trade ? ' · ' + esc(u.trade) : ''}</div>
          <div class="meta">${u.role === 'student' ? 'USN' : u.role === 'worker' ? 'Mobile' : 'ID'}: ${esc(u.login_id)}</div></div></div></div>

        <div class="card"><div class="issue-title">Alerts</div>
          <div class="meta">${perm === 'granted' ? 'Alerts are on for this phone.' : perm === 'denied' ? 'Alerts are blocked. Allow notifications for SMART BMSIT in your phone settings.' : perm === 'unsupported' ? 'This browser does not support alerts.' : 'Get notified even when the app is closed.'}</div>
          ${perm === 'default' || perm === 'granted' ? `<button class="btn ghost block mt-s" data-act="enable-push">${perm === 'granted' ? 'Re-enable alerts on this phone' : 'Turn on alerts'}</button>` : ''}
          ${state.installEvt ? '<button class="btn ghost block mt-s" data-act="install">📲 Install app on this phone</button>' : ''}</div>

        <div class="card"><div class="issue-title" style="margin-bottom:10px">Change password</div>
          <form data-form="password" novalidate>
            <div id="pw-err"></div>
            <div class="field"><label for="p-old">Current password</label><input id="p-old" name="old" type="password" autocomplete="current-password" required></div>
            <div class="field"><label for="p-new">New password</label><input id="p-new" name="new" type="password" autocomplete="new-password" required></div>
            <button class="btn block" type="submit">Update password</button></form></div>

        <button class="btn danger block" data-act="logout">Log out</button>
        <p class="muted small" style="text-align:center;margin-top:18px">SMART BMSIT · Campus Issue Reporting</p>
        <p class="profile-made">Made by Tejas P S</p>
      </main>${nav('profile')}</div>`;
  }

  /* ------------------------------------------------------------ render */
  function render() {
    const app = $('#app');
    const r = route();
    if (!state.user) {
      app.innerHTML = viewAuth(r.name === 'register' ? 'register' : 'login');
      return;
    }
    let html;
    switch (r.name) {
      case 'issue': html = viewIssue(r.id); break;
      case 'alerts': html = viewAlerts(); break;
      case 'profile': html = viewProfile(); break;
      case 'parking': html = viewParking(); break;
      case 'lost': html = viewLostFound(); break;
      case 'lostnew':
        if (state.lfDraft.contact === null) state.lfDraft.contact = state.user.phone || '';
        html = viewLostNew(); break;
      case 'lostitem': html = viewLostItem(r.id); break;
      case 'report': html = state.user.role === 'student' ? viewReport() : null; break;
      default:
        html = state.user.role === 'student' ? viewStudentHome() : state.user.role === 'worker' ? viewWorkerHome() : viewAdminHome();
    }
    if (html === null) { go('/'); return; }
    app.innerHTML = html;
    if (r.name === 'lostitem' && !state.lf.find((x) => String(x.id) === String(r.id))) {
      api(`/api/lostfound/${r.id}`).then((d) => { state.lf.push(d.item); render(); }).catch((e) => { toast(e.message, 'err'); go('/lost'); });
    }
    if (r.name === 'issue' && !state.issues.find((x) => String(x.id) === String(r.id))) {
      api(`/api/issues/${r.id}`).then((d) => { state.issues.push(d.issue); render(); }).catch((e) => { toast(e.message, 'err'); go('/'); });
    }
  }

  /* ------------------------------------------------------------ sheets (modals) */
  function openSheet(html) {
    $('#modal-root').innerHTML = `<div class="modal-backdrop" data-act="close-sheet"><div class="sheet" role="dialog" aria-modal="true"><div class="grab"></div>${html}</div></div>`;
  }
  const closeModal = () => { $('#modal-root').innerHTML = ''; };

  function openFinishSheet(id) {
    const i = state.issues.find((x) => String(x.id) === String(id));
    openSheet(`<h3>Work finished?</h3>
      <p class="meta" style="margin:0 0 14px">${esc(i ? titleOf(i) : '')}<br>📍 ${esc(i ? where(i) : '')}</p>
      <div class="field"><label for="finish-note">What did you do? <span class="muted">(optional)</span></label>
        <textarea id="finish-note" placeholder="e.g. Replaced the broken valve, water is flowing"></textarea></div>
      <button class="btn success block" data-act="confirm-finish" data-id="${id}">Yes, mark as finished</button>
      <button class="btn outline block mt-s" data-act="close-modal">Cancel</button>`);
  }

  /* ------------------------------------------------------------ photo processing */
  function viaImg(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = () => reject(new Error('Could not read this image'));
      img.src = url;
    });
  }
  async function fileToDataUrl(file) {
    let bmp;
    try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch { bmp = await viaImg(file); }
    const w0 = bmp.width || bmp.naturalWidth; const h0 = bmp.height || bmp.naturalHeight;
    const scale = Math.min(1, 1280 / Math.max(w0, h0));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w0 * scale); canvas.height = Math.round(h0 * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.78);
  }

  /* ------------------------------------------------------------ events */
  const showErr = (id, msg) => { const el = $(`#${id}`); if (el) el.innerHTML = msg ? `<div class="form-error">${esc(msg)}</div>` : ''; };

  document.addEventListener('click', async (ev) => {
    const t = ev.target.closest('[data-act]');
    if (!t) return;
    const act = t.dataset.act;
    const id = t.dataset.id;
    if (act === 'close-sheet' && ev.target !== t) return;

    try {
      switch (act) {
        case 'goto': go(t.dataset.to); break;
        case 'back': if (history.length > 1) history.back(); else go('/'); break;
        case 'login-role': state.loginRole = t.dataset.role; render(); break;
        case 'reg-role': state.regRole = t.dataset.role; render(); break;
        case 'toggle-pw': {
          const input = $('#f-pw'); const show = input.type === 'password';
          input.type = show ? 'text' : 'password'; t.textContent = show ? 'Hide' : 'Show'; break;
        }
        case 'open': go(`/issue/${id}`); break;
        case 'worker-tab': state.workerTab = t.dataset.v; render(); break;
        case 'admin-tab': state.adminTab = t.dataset.v; render(); break;
        case 'admin-filter': state.adminFilter = t.dataset.v; render(); break;
        case 'pick-cat': state.draft.category = t.dataset.v; render(); break;
        case 'pick-sugg': state.draft.description = t.dataset.v; render(); break;
        case 'remove-photo': state.draft.photo = null; render(); break;
        case 'view-photo':
          $('#modal-root').innerHTML = `<div class="lightbox" data-act="close-modal"><img src="${esc(t.dataset.src)}" alt=""></div>`; break;
        case 'close-sheet': case 'close-modal': closeModal(); break;
        case 'install':
          if (state.installEvt) { state.installEvt.prompt(); await state.installEvt.userChoice; state.installEvt = null; render(); }
          break;
        case 'enable-push': await enablePush(true); render(); break;
        case 'logout': logout(); break;
        case 'mark-read': await api('/api/notifications/read', { body: {} }); await refreshData(true); break;
        case 'open-notif': {
          if (t.classList.contains('unread')) api('/api/notifications/read', { body: { ids: [Number(id)] } }).then(() => refreshData(true)).catch(() => {});
          go(t.dataset.link || (t.dataset.issue ? `/issue/${t.dataset.issue}` : '/alerts')); break;
        }
        case 'accept': {
          t.disabled = true;
          try {
            const d = await api(`/api/issues/${id}/accept`, { method: 'POST', body: {} });
            toast('Job accepted. The student has been notified.', 'ok');
            state.workerTab = 'mine';
            await refreshData(true);
            if (route().name === 'issue') go(`/issue/${d.issue.id}`);
          } catch (e) { toast(e.message, 'err'); t.disabled = false; await refreshData(true); }
          break;
        }
        case 'finish': openFinishSheet(id); break;
        case 'confirm-finish': {
          t.disabled = true;
          try {
            await api(`/api/issues/${id}/complete`, { body: { note: ($('#finish-note').value || '').trim() } });
            closeModal();
            toast('Marked as finished. The student has been notified.', 'ok');
            state.workerTab = 'done';
            await refreshData(true);
          } catch (e) { toast(e.message, 'err'); t.disabled = false; }
          break;
        }
        case 'assign': {
          t.disabled = true;
          try {
            await api(`/api/issues/${id}/assign`, { body: { worker_id: Number($('#assign-worker').value) } });
            toast('Job assigned. The worker has been notified.', 'ok');
            await refreshData(true);
          } catch (e) { toast(e.message, 'err'); }
          t.disabled = false;
          break;
        }
        case 'toggle-slot': {
          t.disabled = true;
          try {
            const d = await api(`/api/parking/${encodeURIComponent(t.dataset.code)}/toggle`, { method: 'POST', body: {} });
            state.parking = d.parking; render();
          } catch (e) { toast(e.message, 'err'); t.disabled = false; }
          break;
        }
        case 'slot-quick': { const el = $('#slot-count'); if (el) { el.value = t.dataset.v; state.slotCount = Number(t.dataset.v); } break; }
        case 'toggle-remove-mode': state.parkRemove = !state.parkRemove; render(); break;
        case 'add-slots': {
          const count = Math.floor(Number($('#slot-count').value));
          const zone = $('#slot-zone').value.trim();
          if (!count || count < 1) { toast('Enter how many slots to add', 'err'); break; }
          t.disabled = true;
          try {
            const d = await api('/api/parking/slots', { method: 'POST', body: { count, zone } });
            state.parking = d.parking; state.slotCount = 1; state.slotZone = zone;
            toast(`${d.added} parking slot${d.added === 1 ? '' : 's'} added. Total is now ${d.parking.total}.`, 'ok');
            render();
          } catch (e) { toast(e.message, 'err'); t.disabled = false; }
          break;
        }
        case 'remove-slot': {
          if (!window.confirm(`Remove slot ${t.dataset.code}? This cannot be undone.`)) break;
          t.disabled = true;
          try {
            const d = await api(`/api/parking/${encodeURIComponent(t.dataset.code)}/remove`, { method: 'POST', body: {} });
            state.parking = d.parking; if (!d.parking.total) state.parkRemove = false;
            toast(`Slot ${t.dataset.code} removed`, 'ok'); render();
          } catch (e) { toast(e.message, 'err'); t.disabled = false; }
          break;
        }
        case 'lf-tab': state.lfTab = t.dataset.v; render(); break;
        case 'lf-open': go(`/lostitem/${id}`); break;
        case 'lf-kind': state.lfDraft.kind = t.dataset.v; render(); break;
        case 'lf-cat': state.lfDraft.category = t.dataset.v; render(); break;
        case 'remove-lf-photo': state.lfDraft.photo = null; render(); break;
        case 'lf-respond': openRespondSheet(id); break;
        case 'lf-resolve': openResolveSheet(id); break;
        case 'confirm-respond': {
          t.disabled = true;
          try {
            await api(`/api/lostfound/${id}/respond`, { body: { message: ($('#resp-msg').value || '').trim(), contact: ($('#resp-phone').value || '').trim() } });
            closeModal();
            toast('Sent. They have been alerted and can contact you.', 'ok', 4500);
          } catch (e) { toast(e.message, 'err'); t.disabled = false; }
          break;
        }
        case 'confirm-resolve': {
          t.disabled = true;
          try {
            await api(`/api/lostfound/${id}/resolve`, { body: {} });
            closeModal();
            toast('Marked as returned.', 'ok');
            await refreshData(true);
          } catch (e) { toast(e.message, 'err'); t.disabled = false; }
          break;
        }
        default: break;
      }
    } catch (e) { toast(e.message || 'Something went wrong', 'err'); }
  });

  document.addEventListener('submit', async (ev) => {
    const form = ev.target.closest('form[data-form]');
    if (!form) return;
    ev.preventDefault();
    const kind = form.dataset.form;
    const f = Object.fromEntries(new FormData(form).entries());
    const btn = form.querySelector('button[type="submit"]');
    const label = btn.textContent;
    btn.disabled = true; btn.textContent = 'Please wait…';
    try {
      if (kind === 'login') {
        showErr('auth-err', '');
        setSession(await api('/api/login', { body: { role: state.loginRole, id: f.id, password: f.password } }));
      } else if (kind === 'register') {
        showErr('auth-err', '');
        setSession(await api('/api/register', { body: { role: state.regRole, ...f } }));
        toast('Welcome to SMART BMSIT!', 'ok');
      } else if (kind === 'report') {
        const d = state.draft;
        if (!d.category) throw new Error('Choose the kind of problem');
        if (d.description.trim().length < 5) throw new Error('Please describe the problem');
        if (!d.building) throw new Error('Choose the building or area');
        const res = await api('/api/issues', { body: { ...d } });
        state.draft = { category: '', description: '', building: '', place: '', photo: null };
        const n = res.notified_workers;
        toast(n ? `Reported! ${n} ${d.category.toLowerCase()} ${n === 1 ? 'worker has' : 'workers have'} been alerted.` : 'Reported! The admin has been alerted.', 'ok', 4500);
        await refreshData(true);
        go('/');
        return;
      } else if (kind === 'lostnew') {
        const d = state.lfDraft;
        if (!d.category) throw new Error('Choose what kind of item it is');
        if (d.title.trim().length < 3) throw new Error('Give the item a short name');
        if (!d.building) throw new Error(`Choose where you ${d.kind === 'lost' ? 'lost' : 'found'} it`);
        const res = await api('/api/lostfound', { body: { ...d } });
        state.lfDraft = freshLfDraft();
        state.lfTab = 'all';
        toast(res.matches
          ? `Posted! ${res.matches} possible ${res.matches === 1 ? 'match was' : 'matches were'} found and alerted.`
          : 'Posted! You will be alerted when someone responds.', 'ok', 4500);
        await refreshData(true);
        go('/lost');
        return;
      } else if (kind === 'password') {
        showErr('pw-err', '');
        await api('/api/me/password', { body: f });
        form.reset();
        toast('Password updated', 'ok');
      }
    } catch (e) {
      showErr({ login: 'auth-err', register: 'auth-err', report: 'report-err', lostnew: 'lf-err', password: 'pw-err' }[kind], e.message);
    }
    if (document.body.contains(btn)) { btn.disabled = false; btn.textContent = label; }
  });

  document.addEventListener('input', (ev) => {
    const key = ev.target.dataset && ev.target.dataset.bind;
    if (key) state.draft[key] = ev.target.value;
    const lk = ev.target.dataset && ev.target.dataset.bindLf;
    if (lk) state.lfDraft[lk] = ev.target.value;
  });
  document.addEventListener('change', async (ev) => {
    const key = ev.target.dataset && ev.target.dataset.bind;
    if (key) state.draft[key] = ev.target.value;
    const lk = ev.target.dataset && ev.target.dataset.bindLf;
    if (lk) state.lfDraft[lk] = ev.target.value;
    if (ev.target.id === 'r-photo' && ev.target.files && ev.target.files[0]) {
      try { state.draft.photo = await fileToDataUrl(ev.target.files[0]); render(); }
      catch (e) { toast(e.message || 'Could not use this photo', 'err'); }
    }
    if (ev.target.id === 'lf-photo' && ev.target.files && ev.target.files[0]) {
      try { state.lfDraft.photo = await fileToDataUrl(ev.target.files[0]); render(); }
      catch (e) { toast(e.message || 'Could not use this photo', 'err'); }
    }
  });

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.installEvt = e;
    if (!state.user || route().name === 'profile') render();
  });
  window.addEventListener('appinstalled', () => { state.installEvt = null; toast('SMART BMSIT installed!', 'ok'); render(); });

  /* ------------------------------------------------------------ boot */
  async function boot() {
    $('#offline').hidden = navigator.onLine;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data && e.data.type === 'goto') { location.hash = `#${e.data.hash.replace(/^#/, '')}`; }
      });
    }
    try { state.config = await api('/api/config'); } catch { /* offline: defaults are used */ }
    if (state.user && state.token) {
      kvSet('token', state.token);
      startPolling();
      enablePush(false).catch(() => {});
    } else if (!location.hash || location.hash === '#/') {
      location.hash = '#/login';
    }
    render();
  }
  boot();
})();
