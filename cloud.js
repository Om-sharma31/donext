/* =========================================================
   DoNext Cloud: email-code login, profile, and sync
   ---------------------------------------------------------
   The app still works from localStorage (so it is fast and
   works offline). This file adds:

   1. Login with a one-time code sent by email (no passwords).
   2. A profile (display name, sign out, delete account).
   3. Sync: your data is copied to the cloud database and to
      your other devices.
   4. A tiny "active today" ping, so the owner can see how
      many people use the app (numbers only, no task text).

   It talks to Supabase with plain fetch() calls, no library.

   Sync rules (per data key, e.g. "tasks"):
     - first time on a device: merge local + cloud
     - after that: whichever side changed is copied over
     - if both changed since the last sync: the newer change wins
   ========================================================= */
'use strict';

(function () {
  const CFG = window.CLOUD_CONFIG;
  if (!CFG) return;

  const SESSION_KEY = 'cloud.session.v1';
  const META_KEY = 'cloud.meta.v1';
  const SYNC_KEYS = [
    'donext.tasks.v1', 'donext.settings.v1', 'donext.samples.v1',
    'donext.sessions.v1', 'donext.stats.v1', 'donext.game.v1',
  ];
  const LOCAL_ONLY_KEYS = ['donext.focus.v1'];
  const PUSH_DELAY_MS = 1500;
  const POLL_MS = 45000;

  /* ---------- Safe storage helpers ---------- */
  const rawGet = (k) => { try { return localStorage.getItem(k); } catch { return null; } };
  const rawSet = (k, v) => { try { localStorage.setItem(k, v); return true; } catch { return false; } };
  const rawDel = (k) => { try { localStorage.removeItem(k); } catch { /* ignore */ } };
  const parse = (s, fb) => { try { return s ? JSON.parse(s) : fb; } catch { return fb; } };

  /* ---------- Network ---------- */
  async function api(path, { method = 'GET', body, token, headers = {} } = {}) {
    const h = { apikey: CFG.key, ...headers };
    if (body !== undefined) h['Content-Type'] = 'application/json';
    if (token) h.Authorization = 'Bearer ' + token;
    let res;
    try {
      res = await fetch(CFG.url + path, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    } catch {
      const e = new Error('offline');
      e.offline = true;
      throw e;
    }
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch { data = text; } }
    return { ok: res.ok, status: res.status, data };
  }
  const errText = (r, fallback) =>
    (r && r.data && (r.data.msg || r.data.error_description || r.data.message)) || fallback;

  /* ---------- Session ---------- */
  let session = parse(rawGet(SESSION_KEY), null);
  if (session && !(session.access_token && session.refresh_token && session.user && session.user.id)) session = null;

  function setLocked(locked) {
    document.documentElement.classList.toggle('cloud-locked', locked);
    for (const node of document.querySelectorAll('.app, .fab')) node.inert = locked;
  }
  // While the login screen is showing, keyboard shortcuts of the app (like N) must not fire
  document.addEventListener('keydown', (e) => {
    if (document.documentElement.classList.contains('cloud-locked')) e.stopImmediatePropagation();
  }, true);
  function saveSession(s) {
    session = s;
    if (s) rawSet(SESSION_KEY, JSON.stringify(s)); else rawDel(SESSION_KEY);
  }
  function toSession(d) {
    return {
      access_token: d.access_token,
      refresh_token: d.refresh_token,
      expires_at: d.expires_at || Math.floor(Date.now() / 1000) + (d.expires_in || 3600),
      user: { id: d.user.id, email: d.user.email },
    };
  }

  let refreshing = null;
  async function freshToken() {
    if (!session) return null;
    if (session.expires_at - 60 > Date.now() / 1000) return session.access_token;
    if (!refreshing) {
      refreshing = (async () => {
        try {
          const r = await api('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: session.refresh_token } });
          if (r.ok && r.data && r.data.access_token) { saveSession(toSession(r.data)); return session.access_token; }
          if (r.status >= 400 && r.status < 500) sessionExpired();
        } catch { /* offline: keep working locally */ }
        return null;
      })().finally(() => { refreshing = null; });
    }
    return refreshing;
  }
  function sessionExpired() {
    saveSession(null);
    setLocked(true);
    showGate('Your session ended. Please sign in again.');
  }

  /* ---------- Sync metadata ---------- */
  let meta = Object.assign({ userId: null, synced: {}, dirty: {}, lastSyncAt: 0, name: '', isAdmin: false }, parse(rawGet(META_KEY), {}));
  const saveMeta = () => rawSet(META_KEY, JSON.stringify(meta));
  const writeRev = {};
  const localTime = {};

  /* Called by writeJSON() in app.js after every save */
  window.cloudDirty = function (key) {
    if (!session || !SYNC_KEYS.includes(key)) return;
    meta.dirty[key] = true;
    writeRev[key] = (writeRev[key] || 0) + 1;
    localTime[key] = Date.now();
    saveMeta();
    schedulePush();
  };

  /* ---------- Merge rules ---------- */
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const BASE_KEY = 'cloud.base.v1'; // copy of what was last in sync, so we can tell who changed what
  let bases = parse(rawGet(BASE_KEY), {});
  const saveBases = () => rawSet(BASE_KEY, JSON.stringify(bases));

  /* Three-way merge of the task list by task id.
     base = the list as it was at the last sync, local = this device now, remote = the cloud now.
     - changed on only one side: take that side (this includes deletions)
     - changed on both sides: this device's version wins
     - edited on one side but deleted on the other: keep the edit */
  function mergeTasks(base, local, remote) {
    const index = (arr) => new Map((Array.isArray(arr) ? arr : []).filter((t) => t && t.id).map((t) => [t.id, t]));
    const B = index(base), L = index(local), R = index(remote);
    const order = [...R.keys(), ...[...L.keys()].filter((id) => !R.has(id))];
    const out = [];
    for (const id of order) {
      const l = L.get(id), r = R.get(id), b = B.get(id);
      if (l && r) out.push(b && same(l, b) ? r : l);
      else if (l) { if (!(b && same(l, b))) out.push(l); }   // unchanged here but gone in the cloud = deleted elsewhere
      else if (r) { if (!(b && same(r, b))) out.push(r); }   // unchanged in the cloud but gone here = deleted here
    }
    return out;
  }

  /* Append-only data is simply combined. Returns undefined for keys that use "newest wins". */
  function mergeKey(key, base, local, remote) {
    if (key === 'donext.tasks.v1' && Array.isArray(local) && Array.isArray(remote)) return mergeTasks(base, local, remote);
    if ((key === 'donext.samples.v1' || key === 'donext.sessions.v1') && Array.isArray(local) && Array.isArray(remote)) {
      const seen = new Set(remote.map((x) => JSON.stringify(x)));
      const all = remote.concat(local.filter((x) => !seen.has(JSON.stringify(x))));
      return key === 'donext.samples.v1' ? all.slice(-200) : all;
    }
    if (key === 'donext.stats.v1' && local && remote && typeof local === 'object' && typeof remote === 'object') {
      const out = Object.assign({}, remote);
      for (const [k, v] of Object.entries(local)) {
        out[k] = typeof v === 'number' && typeof out[k] === 'number' ? Math.max(v, out[k]) : (k in out ? out[k] : v);
      }
      return out;
    }
    return undefined;
  }

  /* ---------- Sync ---------- */
  let syncing = null;
  let again = false;
  let pushTimer = null;
  let lastError = '';
  let conflictRetries = 0;

  function schedulePush() {
    clearTimeout(pushTimer);
    pushTimer = setTimeout(() => syncNow(), PUSH_DELAY_MS);
    updateStatus();
  }
  // Do not change the screen under someone who is in a dialog or in the middle of typing
  function canApplyNow() {
    if (document.querySelector('dialog[open]')) return false;
    const a = document.activeElement;
    return !(a && /^(INPUT|TEXTAREA)$/.test(a.tagName) && a.value && a.value.length > 0);
  }

  async function doSync() {
    const token = await freshToken();
    if (!token) return false;
    const uid = session.user.id;

    const r = await api('/rest/v1/user_state?select=key,value,updated_at', { token });
    if (!r.ok) throw new Error(errText(r, 'Could not read your data'));
    const remote = {};
    for (const row of r.data) remote[row.key] = { value: row.value, ts: Date.parse(row.updated_at), raw: row.updated_at };

    // Decide, for every key, what the final value is and whether it must be pushed and/or applied here
    const plan = {};
    for (const key of SYNC_KEYS) {
      const rem = remote[key];
      const raw = rawGet(key);
      const local = parse(raw, undefined);
      const hasLocal = raw != null && local !== undefined && local !== null;
      const st = meta.synced[key] || 0;
      const dirty = !!meta.dirty[key];

      if (!rem) { if (hasLocal) plan[key] = { value: local, push: true, apply: false }; continue; }
      if (!hasLocal) { plan[key] = { value: rem.value, push: false, apply: true, ts: rem.ts }; continue; }
      if (st && rem.ts <= st && !dirty) continue; // already in sync

      let merged = mergeKey(key, bases[key], local, rem.value);
      if (merged === undefined) { // newest change wins (game, settings)
        if (!st) merged = rem.value;
        else if (rem.ts > st && dirty) merged = (localTime[key] || Date.now()) >= rem.ts ? local : rem.value;
        else if (rem.ts > st) merged = rem.value;
        else merged = local;
      }
      plan[key] = { value: merged, push: !same(merged, rem.value), apply: !same(merged, local), ts: rem.ts };
    }

    const applyKeys = Object.keys(plan).filter((k) => plan[k].apply);
    if (applyKeys.length && !canApplyNow()) {
      setTimeout(() => syncNow(), 5000); // try again shortly
      return false;
    }

    // Save with a safety check: a key is only written if nobody changed it in the cloud since we read it.
    // If someone did (another device saved at the same moment), we skip it and run the whole sync again.
    let conflict = false;
    for (const [key, step] of Object.entries(plan)) {
      let pushedTs = 0;
      if (step.push) {
        const rev = writeRev[key] || 0;
        const rem = remote[key];
        const res = rem
          ? await api(`/rest/v1/user_state?user_id=eq.${uid}&key=eq.${encodeURIComponent(key)}&updated_at=eq.${encodeURIComponent(rem.raw)}`,
              { method: 'PATCH', token, headers: { Prefer: 'return=representation' }, body: { value: step.value } })
          : await api('/rest/v1/user_state',
              { method: 'POST', token, headers: { Prefer: 'return=representation' }, body: { user_id: uid, key, value: step.value } });
        if (res.status === 409 || (res.ok && Array.isArray(res.data) && res.data.length === 0)) { conflict = true; continue; }
        if (!res.ok) throw new Error(errText(res, 'Could not save your data'));
        const row = Array.isArray(res.data) ? res.data[0] : res.data;
        pushedTs = Date.parse(row.updated_at);
        if ((writeRev[key] || 0) === rev) delete meta.dirty[key];
      } else {
        delete meta.dirty[key];
      }
      if (step.apply) rawSet(key, JSON.stringify(step.value));
      meta.synced[key] = pushedTs || step.ts || meta.synced[key] || 0;
      bases[key] = step.value;
      step.done = true;
    }
    // Remember what is in sync for keys that needed nothing this round
    for (const key of SYNC_KEYS) {
      if (!plan[key] && remote[key] && !bases[key]) bases[key] = remote[key].value;
    }
    saveMeta();
    saveBases();
    if (conflict) {
      if (++conflictRetries <= 4) setTimeout(() => syncNow(), 200 + Math.random() * 600);
      else { conflictRetries = 0; lastError = 'Another device is saving. Will retry shortly.'; setTimeout(() => syncNow(), 8000); }
    } else {
      conflictRetries = 0;
      meta.lastSyncAt = Date.now();
      lastError = '';
      saveMeta();
    }

    const applied = applyKeys.filter((k) => plan[k].done);
    if (applied.length) {
      const onlyTasks = applied.every((k) => k === 'donext.tasks.v1');
      if (onlyTasks && typeof loadTasks === 'function' && typeof render === 'function') {
        tasks = loadTasks(); // update the open screen in place, no reload
        render();
      } else {
        reloading = true;
        showBusy('Syncing your data…');
        location.reload();
      }
    }
    return true;
  }

  async function syncNow() {
    clearTimeout(pushTimer);
    if (!session || !navigator.onLine) { updateStatus(); return false; }
    if (syncing) { again = true; return syncing; }
    syncing = (async () => {
      try { return await doSync(); }
      catch (e) { lastError = e.offline ? '' : (e.message || 'Sync failed'); return false; }
      finally { syncing = null; updateStatus(); }
    })();
    const result = await syncing;
    if (again) { again = false; syncNow(); }
    return result;
  }

  /* ---------- Small UI helpers ---------- */
  function h(tag, attrs, ...kids) { return el(tag, attrs || {}, ...kids); }

  let busyEl = null;
  let reloading = false;
  function showBusy(text) {
    if (busyEl) return;
    busyEl = h('div', { class: 'cloud-busy', role: 'status', text });
    document.body.append(busyEl);
  }

  /* ---------- Login screen ---------- */
  let gate = null;
  function showGate(notice) {
    setLocked(true);
    if (gate) gate.remove();
    let email = '';
    let cooldownTimer = null;

    const msg = h('p', { class: 'cloud-msg', role: 'alert', text: notice || '' });
    const card = h('div', { class: 'cloud-card' });
    gate = h('div', { class: 'cloud-gate' }, card);
    document.body.append(gate);

    const setMsg = (t, good) => { msg.textContent = t || ''; msg.classList.toggle('good', !!good); };

    function stepEmail() {
      clearInterval(cooldownTimer);
      const input = h('input', { type: 'email', id: 'cloudEmail', placeholder: 'you@example.com', autocomplete: 'email', inputmode: 'email', required: true, maxlength: '120', 'aria-label': 'Email address' });
      input.value = email;
      const btn = h('button', { type: 'submit', class: 'btn primary', text: 'Email me a code' });
      const form = h('form', { novalidate: true }, input, btn);
      card.replaceChildren(
        h('img', { src: 'icons/favicon.svg', alt: '', width: '44', height: '44' }),
        h('h1', { text: 'Welcome to DoNext' }),
        h('p', { class: 'cloud-sub', text: 'Sign in with your email. We will send you a short code, so there is no password to remember.' }),
        form, msg,
        h('p', { class: 'cloud-fine', text: 'Your tasks sync to all your devices. We only store your email and your task data.' }),
      );
      setTimeout(() => input.focus(), 50);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const val = input.value.trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) { setMsg('Please enter a valid email address.'); return; }
        if (!navigator.onLine) { setMsg('You need an internet connection to sign in the first time.'); return; }
        email = val;
        btn.disabled = true; btn.textContent = 'Sending…'; setMsg('');
        try {
          const r = await api('/auth/v1/otp', { method: 'POST', body: { email, create_user: true } });
          if (!r.ok) {
            setMsg(r.status === 429 ? 'Too many tries. Please wait a minute and try again.' : errText(r, 'Could not send the code. Please try again.'));
            btn.disabled = false; btn.textContent = 'Email me a code';
            return;
          }
          stepCode();
        } catch {
          setMsg('No connection. Check your internet and try again.');
          btn.disabled = false; btn.textContent = 'Email me a code';
        }
      });
    }

    function stepCode() {
      const input = h('input', { type: 'text', id: 'cloudCode', class: 'cloud-code', placeholder: '123456', autocomplete: 'one-time-code', inputmode: 'numeric', maxlength: '10', 'aria-label': 'Code from your email' });
      const btn = h('button', { type: 'submit', class: 'btn primary', text: 'Sign in' });
      const resend = h('button', { type: 'button', class: 'btn ghost small', text: 'Resend code' });
      const change = h('button', { type: 'button', class: 'btn ghost small', text: 'Use a different email' });
      const form = h('form', { novalidate: true }, input, btn);
      card.replaceChildren(
        h('img', { src: 'icons/favicon.svg', alt: '', width: '44', height: '44' }),
        h('h1', { text: 'Check your email' }),
        h('p', { class: 'cloud-sub', text: `We sent a code to ${email}. Enter it below. Check your spam folder if it does not arrive.` }),
        form, msg,
        h('div', { class: 'cloud-row' }, resend, change),
      );
      setMsg('');
      setTimeout(() => input.focus(), 50);

      let left = 45;
      const tick = () => {
        resend.disabled = left > 0;
        resend.textContent = left > 0 ? `Resend code (${left}s)` : 'Resend code';
        left -= 1;
      };
      tick();
      cooldownTimer = setInterval(() => { tick(); if (left < -1) clearInterval(cooldownTimer); }, 1000);

      resend.addEventListener('click', async () => {
        resend.disabled = true;
        try {
          const r = await api('/auth/v1/otp', { method: 'POST', body: { email, create_user: true } });
          setMsg(r.ok ? 'A new code is on its way.' : errText(r, 'Could not resend. Please wait a minute.'), r.ok);
        } catch { setMsg('No connection. Try again.'); }
        left = 45; tick();
      });
      change.addEventListener('click', () => { setMsg(''); stepEmail(); });

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const token = input.value.replace(/\D/g, '');
        if (token.length < 6) { setMsg('Enter the full code from the email.'); return; }
        btn.disabled = true; btn.textContent = 'Checking…'; setMsg('');
        try {
          const r = await api('/auth/v1/verify', { method: 'POST', body: { type: 'email', email, token } });
          if (!r.ok || !r.data || !r.data.access_token) {
            setMsg('That code is wrong or has expired. Try again, or resend a new one.');
            btn.disabled = false; btn.textContent = 'Sign in';
            input.select();
            return;
          }
          clearInterval(cooldownTimer);
          saveSession(toSession(r.data));
          gate.remove(); gate = null;
          setLocked(false);
          await onSignedIn(true);
        } catch {
          setMsg('No connection. Check your internet and try again.');
          btn.disabled = false; btn.textContent = 'Sign in';
        }
      });
    }

    stepEmail();
  }

  /* ---------- After sign-in ---------- */
  const isStandalone = () =>
    (window.matchMedia && matchMedia('(display-mode: standalone)').matches) || navigator.standalone === true;

  async function loadProfile() {
    const token = await freshToken();
    if (!token) return;
    try {
      const [p, a] = await Promise.all([
        api(`/rest/v1/profiles?select=display_name&id=eq.${session.user.id}`, { token }),
        api('/rest/v1/rpc/is_admin', { method: 'POST', token, body: {} }),
      ]);
      if (p.ok && Array.isArray(p.data) && p.data[0]) meta.name = p.data[0].display_name || '';
      if (a.ok) meta.isAdmin = a.data === true;
      saveMeta();
      renderChip();
    } catch { /* offline: keep cached values */ }
  }
  let lastTouch = 0;
  async function touch() {
    if (Date.now() - lastTouch < 30 * 60 * 1000) return;
    const token = await freshToken();
    if (!token || !navigator.onLine) return;
    try {
      const r = await api('/rest/v1/rpc/touch_activity', { method: 'POST', token, body: { p_installed: isStandalone() } });
      if (r.ok) lastTouch = Date.now();
    } catch { /* offline */ }
  }

  function wipeLocalData() {
    [...SYNC_KEYS, ...LOCAL_ONLY_KEYS, BASE_KEY].forEach(rawDel);
    bases = {};
    meta = { userId: null, synced: {}, dirty: {}, lastSyncAt: 0, name: '', isAdmin: false };
    saveMeta();
  }

  async function onSignedIn(justLoggedIn) {
    // A different person signing in on a shared device must never see the previous person's tasks
    if (meta.userId && meta.userId !== session.user.id) {
      wipeLocalData();
      meta.userId = session.user.id;
      saveMeta();
      location.reload();
      return;
    }
    meta.userId = session.user.id;
    saveMeta();
    buildChrome();
    renderChip();
    if (justLoggedIn) showBusy('Setting up your account…');
    await syncNow();
    if (reloading) return;
    if (busyEl) { busyEl.remove(); busyEl = null; }
    loadProfile();
    touch();
    checkAnnouncement();
  }

  /* ---------- Profile chip, menu item, dialog ---------- */
  const shortName = () => meta.name || (session ? session.user.email.split('@')[0] : '');
  const initial = () => (shortName() || '?').trim().charAt(0).toUpperCase() || '?';
  function hue(str) { let n = 0; for (const c of str) n = (n * 31 + c.charCodeAt(0)) % 360; return n; }

  let chip = null, chipAvatar = null, chipName = null, menuItem = null, dialog = null;
  function buildChrome() {
    if (chip) return;
    chipAvatar = h('span', { class: 'avatar', 'aria-hidden': 'true' });
    chipName = h('span', { class: 'profile-name' });
    chip = h('button', { type: 'button', class: 'profile-chip', 'aria-label': 'Profile and sync' }, chipAvatar, chipName);
    const hint = document.querySelector('.sidebar-hint');
    if (hint) hint.before(chip);
    chip.addEventListener('click', openProfile);

    const menu = document.getElementById('menu');
    if (menu) {
      menuItem = h('button', { role: 'menuitem', 'data-menu': 'profile', text: 'Profile & sync' });
      menu.prepend(menuItem, h('hr'));
      menuItem.addEventListener('click', openProfile);
    }
  }
  function renderChip() {
    if (!chip || !session) return;
    chipName.textContent = shortName();
    chipAvatar.textContent = initial();
    chipAvatar.style.background = `hsl(${hue(session.user.email)} 55% 45%)`;
    if (menuItem) menuItem.textContent = `Profile & sync · ${shortName()}`;
  }
  function statusText() {
    if (!session) return '';
    const pending = Object.keys(meta.dirty).length;
    if (!navigator.onLine) return pending ? 'Offline. Changes will sync when you are back online.' : 'Offline. Everything is saved on this device.';
    if (lastError) return `Sync problem: ${lastError}`;
    if (syncing) return 'Syncing…';
    if (pending) return 'Saving changes…';
    if (!meta.lastSyncAt) return 'Not synced yet.';
    const mins = Math.round((Date.now() - meta.lastSyncAt) / 60000);
    return mins < 1 ? 'All changes synced just now.' : `All changes synced ${mins} min ago.`;
  }
  let statusEl = null;
  function updateStatus() {
    if (statusEl) statusEl.textContent = statusText();
    if (chip) chip.dataset.sync = !navigator.onLine || lastError || Object.keys(meta.dirty).length ? 'pending' : 'ok';
  }

  /* ---------- Notifications (Web Push) ---------- */
  const pushSupported = () =>
    !!CFG.vapidPublicKey && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  function b64uToBytes(str) {
    const pad = '='.repeat((4 - (str.length % 4)) % 4);
    const bin = atob((str + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  }
  const sameBytes = (a, b) => {
    const x = new Uint8Array(a), y = new Uint8Array(b);
    return x.length === y.length && x.every((v, i) => v === y[i]);
  };
  function swReady() {
    return Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, rej) => setTimeout(() => rej(new Error('The app is not ready for notifications yet. Reload the page and try again.')), 5000)),
    ]);
  }
  async function getSub() {
    const reg = await swReady();
    return { reg, sub: await reg.pushManager.getSubscription() };
  }
  async function saveSub(sub, morning, lead) {
    const token = await freshToken();
    if (!token || !navigator.onLine) throw new Error('Connect to the internet to change notification settings.');
    const j = sub.toJSON();
    const r = await api('/rest/v1/rpc/save_push_subscription', {
      method: 'POST', token,
      body: {
        p_endpoint: j.endpoint, p_p256dh: j.keys.p256dh, p_auth: j.keys.auth,
        p_tz: (Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata'),
        p_morning_hour: morning === '' || morning == null ? null : Number(morning),
        p_lead: Number(lead),
      },
    });
    if (!r.ok) throw new Error(errText(r, 'Could not save notification settings.'));
  }
  async function enablePush(morning, lead) {
    if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notifications were not allowed.');
    const { reg, sub: existing } = await getSub();
    const key = b64uToBytes(CFG.vapidPublicKey);
    let sub = existing;
    if (sub && !(sub.options && sub.options.applicationServerKey && sameBytes(sub.options.applicationServerKey, key))) {
      await sub.unsubscribe(); // made for a different server key: start fresh
      sub = null;
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    await saveSub(sub, morning, lead);
  }
  async function disablePush() {
    if (!pushSupported()) return;
    let sub = null;
    try { sub = (await getSub()).sub; } catch { return; }
    if (!sub) return;
    const endpoint = sub.endpoint;
    try { await sub.unsubscribe(); } catch { /* ignore */ }
    const token = await freshToken();
    if (token && navigator.onLine) {
      try { await api('/rest/v1/push_subscriptions?endpoint=eq.' + encodeURIComponent(endpoint), { method: 'DELETE', token }); } catch { /* ignore */ }
    }
  }

  const MORNING_OPTIONS = [['', 'Off'], ['6', '6:00 AM'], ['7', '7:00 AM'], ['8', '8:00 AM'], ['9', '9:00 AM'], ['10', '10:00 AM'], ['11', '11:00 AM'], ['12', '12:00 PM']];
  const LEAD_OPTIONS = [['0', 'Off'], ['15', '15 minutes before'], ['30', '30 minutes before'], ['60', '1 hour before'], ['120', '2 hours before']];
  function select(id, options, value) {
    const sel = h('select', { id });
    for (const [v, label] of options) { const o = h('option', { value: v, text: label }); if (String(value) === v) o.selected = true; sel.append(o); }
    return sel;
  }

  async function renderNotifBox(box) {
    if (!pushSupported()) {
      box.replaceChildren(h('p', { class: 'cloud-sub', text: 'Notifications are not available in this browser. On iPhone or iPad, add the app to your Home Screen first, then open it from there.' }));
      return;
    }
    if (Notification.permission === 'denied') {
      box.replaceChildren(h('p', { class: 'cloud-sub', text: 'Notifications are blocked for this site. Allow them in your browser settings, then open this screen again.' }));
      return;
    }
    box.replaceChildren(h('p', { class: 'cloud-sub', text: 'Checking…' }));
    let sub = null;
    try { sub = (await getSub()).sub; } catch { /* not ready */ }
    const on = Notification.permission === 'granted' && !!sub;
    let morning = '8', lead = '30';
    if (on && navigator.onLine) {
      const token = await freshToken();
      if (token) {
        try {
          const r = await api(`/rest/v1/push_subscriptions?select=morning_hour,lead_minutes&endpoint=eq.${encodeURIComponent(sub.endpoint)}`, { token });
          if (r.ok && r.data && r.data[0]) {
            morning = r.data[0].morning_hour == null ? '' : String(r.data[0].morning_hour);
            lead = String(r.data[0].lead_minutes);
          }
        } catch { /* use defaults */ }
      }
    }
    const note = h('p', { class: 'cloud-fine' });
    const morningSel = select('notifMorning', MORNING_OPTIONS, morning);
    const leadSel = select('notifLead', LEAD_OPTIONS, lead);
    const toggle = h('button', { type: 'button', class: on ? 'btn ghost small' : 'btn primary small', text: on ? 'Turn off notifications' : 'Turn on notifications' });
    toggle.addEventListener('click', async () => {
      toggle.disabled = true; note.textContent = '';
      try {
        if (on) await disablePush(); else await enablePush(morningSel.value, leadSel.value);
        await renderNotifBox(box);
      } catch (e) { note.textContent = e.message || 'Something went wrong.'; toggle.disabled = false; }
    });
    const onChange = async () => {
      if (!on) return;
      try { await saveSub(sub, morningSel.value, leadSel.value); note.textContent = 'Saved.'; }
      catch (e) { note.textContent = e.message || 'Could not save.'; }
    };
    morningSel.addEventListener('change', onChange);
    leadSel.addEventListener('change', onChange);
    box.replaceChildren(
      h('p', { class: 'cloud-sub', text: on ? 'Notifications are on for this device.' : 'Get a reminder even when the app is closed.' }),
      h('label', { class: 'cloud-label', for: 'notifMorning', text: 'Morning summary (tasks due today or overdue)' }), morningSel,
      h('label', { class: 'cloud-label', for: 'notifLead', text: 'Remind me before tasks that have a time' }), leadSel,
      h('div', { class: 'cloud-row' }, toggle), note,
    );
  }

  /* ---------- Announcement banner ---------- */
  const ANN_KEY = 'cloud.ann.seen';
  let lastAnn = 0, banner = null;
  function showBanner(a) {
    if (banner) banner.remove();
    const close = h('button', { type: 'button', class: 'cloud-banner-x', 'aria-label': 'Dismiss', text: '×' });
    banner = h('div', { class: 'cloud-banner', role: 'status' }, h('div', {}, h('strong', { text: a.title }), h('p', { text: a.body })), close);
    close.addEventListener('click', () => { rawSet(ANN_KEY, String(a.id)); banner.remove(); banner = null; });
    const main = document.querySelector('.main');
    if (main) main.prepend(banner);
  }
  async function checkAnnouncement() {
    if (!session || !navigator.onLine || Date.now() - lastAnn < 10 * 60 * 1000) return;
    const token = await freshToken();
    if (!token) return;
    try {
      const r = await api('/rest/v1/announcements?select=id,title,body,created_at&order=created_at.desc&limit=1', { token });
      lastAnn = Date.now();
      const a = r.ok && Array.isArray(r.data) ? r.data[0] : null;
      if (!a || String(a.id) === rawGet(ANN_KEY)) return;
      if (Date.now() - Date.parse(a.created_at) > 14 * 86400000) return; // old news
      showBanner(a);
    } catch { /* offline */ }
  }

  function openProfile() {
    if (!session) return;
    if (!dialog) {
      dialog = h('dialog', { class: 'small-dialog', 'aria-labelledby': 'profTitle' });
      document.body.append(dialog);
      dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    }
    const avatar = h('span', { class: 'avatar big', 'aria-hidden': 'true', text: initial() });
    avatar.style.background = `hsl(${hue(session.user.email)} 55% 45%)`;
    const nameInput = h('input', { type: 'text', id: 'profName', maxlength: '40', placeholder: 'Your name', autocomplete: 'name' });
    nameInput.value = meta.name || '';
    const saveName = h('button', { type: 'submit', class: 'btn primary small', text: 'Save' });
    const nameMsg = h('span', { class: 'cloud-fine' });
    const nameForm = h('form', { class: 'cloud-row', novalidate: true }, nameInput, saveName);
    nameForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = nameInput.value.trim().slice(0, 40);
      const token = await freshToken();
      if (!token) { nameMsg.textContent = 'Connect to the internet to change your name.'; return; }
      try {
        const r = await api(`/rest/v1/profiles?id=eq.${session.user.id}`, { method: 'PATCH', token, body: { display_name: name } });
        if (r.ok) { meta.name = name; saveMeta(); renderChip(); nameMsg.textContent = 'Saved.'; avatar.textContent = initial(); }
        else nameMsg.textContent = 'Could not save your name.';
      } catch { nameMsg.textContent = 'No connection.'; }
    });

    statusEl = h('p', { class: 'cloud-sub', text: statusText() });
    const syncBtn = h('button', { type: 'button', class: 'btn ghost small', text: 'Sync now' });
    syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true; statusEl.textContent = 'Syncing…';
      await syncNow();
      syncBtn.disabled = false; updateStatus();
    });

    const outBtn = h('button', { type: 'button', class: 'btn ghost', text: 'Sign out' });
    outBtn.addEventListener('click', signOut);
    const delBtn = h('button', { type: 'button', class: 'btn ghost danger', text: 'Delete my account and data' });
    delBtn.addEventListener('click', deleteAccount);
    const closeBtn = h('button', { type: 'button', class: 'btn ghost', text: 'Close' });
    closeBtn.addEventListener('click', () => dialog.close());

    const notifBox = h('div', { class: 'cloud-notif' });
    renderNotifBox(notifBox);
    const adminLink = meta.isAdmin ? h('a', { class: 'btn ghost small', href: 'admin.html', text: 'Admin dashboard' }) : null;

    dialog.replaceChildren(h('div', { class: 'cloud-profile' },
      h('div', { class: 'cloud-who' }, avatar, h('div', {}, h('h2', { id: 'profTitle', text: shortName() }), h('p', { class: 'cloud-fine', text: session.user.email }))),
      h('label', { class: 'cloud-label', for: 'profName', text: 'Display name' }),
      nameForm, nameMsg,
      h('h3', { text: 'Sync' }), statusEl,
      h('div', { class: 'cloud-row' }, syncBtn, adminLink),
      h('h3', { text: 'Notifications' }), notifBox,
      h('hr'),
      h('div', { class: 'cloud-row spread' }, outBtn, closeBtn),
      delBtn,
    ));
    dialog.showModal();
  }

  async function signOut() {
    if (navigator.onLine) await syncNow();
    if (Object.keys(meta.dirty).length && !confirm('Some changes have not synced yet. If you sign out now they will be lost from this device. Sign out anyway?')) return;
    await disablePush(); // stop this device receiving the signed-out person's reminders
    const token = session && session.access_token;
    try { if (token && navigator.onLine) await api('/auth/v1/logout?scope=local', { method: 'POST', token }); } catch { /* ignore */ }
    saveSession(null);
    wipeLocalData();
    location.reload();
  }

  async function deleteAccount() {
    if (!confirm('Delete your account and all your synced tasks from the cloud? This cannot be undone.')) return;
    const token = await freshToken();
    if (!token) { alert('Connect to the internet to delete your account.'); return; }
    await disablePush();
    try {
      const r = await api('/rest/v1/rpc/delete_my_account', { method: 'POST', token, body: {} });
      if (!r.ok) { alert('Could not delete the account. Please try again.'); return; }
    } catch { alert('No connection. Please try again.'); return; }
    saveSession(null);
    wipeLocalData();
    location.reload();
  }

  /* ---------- Start up ---------- */
  document.addEventListener('visibilitychange', () => {
    if (!session) return;
    if (document.visibilityState === 'visible') { syncNow(); touch(); checkAnnouncement(); }
    else syncNow();
  });
  window.addEventListener('online', () => { syncNow(); touch(); updateStatus(); });
  window.addEventListener('offline', updateStatus);
  window.addEventListener('appinstalled', async () => {
    const token = await freshToken();
    if (token) api('/rest/v1/rpc/touch_activity', { method: 'POST', token, body: { p_installed: true } }).catch(() => {});
  });
  setInterval(() => { if (session && document.visibilityState === 'visible') syncNow(); }, POLL_MS);
  setInterval(updateStatus, 30000);

  if (session) { setLocked(false); onSignedIn(false); }
  else showGate();
})();
