(() => {
  'use strict';

  const CFG = window.LUNCHTUBE_CONFIG || {};
  const PRIVACY_URL = 'https://sudumann.github.io/Downloads/privacy/lunchtubetamil.html';
  const $ = (id) => document.getElementById(id);
  const native = window.LunchTube; // Android bridge (undefined in a normal browser)

  const LENGTHS = [
    { key: 'all', label: 'Any length', test: () => true },
    { key: 'short', label: '15–30 min', test: (m) => m < 30 },
    { key: 'mid', label: '30–60 min', test: (m) => m >= 30 && m < 60 },
    { key: 'long', label: '60+ min', test: (m) => m >= 60 },
  ];

  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
  };

  let data = { videos: [], channels: [], updatedAt: null };
  let filters = store.get('lt.filters', { len: 'all', channel: 'all' });
  let deck = [];
  let current = null;
  let seen = new Set(store.get('lt.seen', []));

  // ---------- data ----------
  const minutes = (v) => Math.round(v.durationSec / 60);
  const fmtDur = (s) => {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m} min`;
  };

  const valid = (d) => d && Array.isArray(d.videos) && d.videos.length;
  const newer = (a, b) => !valid(a) ? b : !valid(b) ? a : (Date.parse(a.updatedAt) >= Date.parse(b.updatedAt) ? a : b);

  async function getJson(url, ms = 7000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), ms);
    try {
      const r = await fetch(url, { signal: ctl.signal, cache: 'no-cache' });
      if (!r.ok) throw new Error(r.status);
      return await r.json();
    } finally { clearTimeout(t); }
  }

  let source = 'bundled'; // where the list in use came from: live (downloaded now) | saved (last download) | bundled (inside the app)
  let lastCheck = Date.now();

  async function load() {
    let best = null;
    const saved = store.get('lt.data', null);
    best = newer(best, saved);
    try { best = newer(best, await getJson('data/videos.json')); } catch { /* bundled copy missing */ }
    if (valid(best)) { source = best === saved ? 'saved' : 'bundled'; use(best); }
    await checkRemote();
    if (!valid(data)) { $('count').textContent = 'No videos yet. Connect to the internet and reopen the app.'; }
  }

  // download the daily list from the GitHub Pages site (HTTPS) and use it if it is newer
  async function checkRemote() {
    if (!CFG.dataUrl) return;
    lastCheck = Date.now();
    try {
      const remote = await getJson(CFG.dataUrl, 25000);
      if (!valid(remote)) throw new Error('empty list');
      if (!valid(data) || Date.parse(remote.updatedAt) > Date.parse(data.updatedAt)) {
        store.set('lt.data', remote);
        use(remote);
      }
      source = 'live';
    } catch { /* offline or site unreachable: keep the copy we have */ }
    paintUpdated();
  }

  function paintUpdated() {
    const d = data.updatedAt ? new Date(data.updatedAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '';
    const tag = { live: 'live', saved: 'saved copy', bundled: 'offline copy' }[source];
    $('updated').textContent = d ? `list updated ${d} · ${tag}` : '';
  }

  // coming back to the app after a while: look for a newer list
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Date.now() - lastCheck > 30 * 60 * 1000) checkRemote();
  });

  function use(d) {
    data = d;
    buildCountry();
    buildFilters();
    rebuildDeck();
    paintUpdated();
  }

  // ---------- country: hide videos YouTube blocks where you are ----------
  // Each video may carry x = '' (everywhere) | 'IN,MY' (blocked there) | '+IN,LK' (only there).
  function guessCountry() {
    const saved = store.get('lt.country', null);
    if (saved) return saved;
    const tz = (Intl.DateTimeFormat().resolvedOptions().timeZone || '');
    if (/^Asia\/(Kolkata|Calcutta)$/.test(tz)) return 'IN';
    const lang = (navigator.languages || [navigator.language]).map((l) => /-([A-Za-z]{2})$/.exec(l || '')).find(Boolean);
    return lang ? lang[1].toUpperCase() : 'IN';
  }
  let country = guessCountry();

  function playableHere(v) {
    const x = v.x;
    if (!x) return true;
    if (x === '*') return false;
    if (x[0] === '+') return x.slice(1).split(',').includes(country);
    return !x.split(',').includes(country);
  }

  const regionName = (code) => {
    if (code === 'XX') return 'Somewhere else';
    try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) || code; } catch { return code; }
  };

  function buildCountry() {
    const codes = [...new Set([...(data.geo || []), country])].filter((c) => c !== 'XX');
    const sel = $('ctrySel');
    sel.innerHTML = '';
    codes.sort((a, b) => regionName(a).localeCompare(regionName(b))).forEach((c) => {
      const o = document.createElement('option');
      o.value = c; o.textContent = regionName(c);
      sel.appendChild(o);
    });
    const other = document.createElement('option');
    other.value = 'XX'; other.textContent = 'Somewhere else';
    sel.appendChild(other);
    sel.value = codes.includes(country) || country === 'XX' ? country : 'XX';
    sel.onchange = () => { country = sel.value; store.set('lt.country', country); buildFilters(); rebuildDeck(); };
    $('ctryRow').hidden = !(data.geo && data.geo.length);
  }

  // ---------- filters / deck ----------
  function filtered() {
    const len = LENGTHS.find((l) => l.key === filters.len) || LENGTHS[0];
    return data.videos.filter((v) => playableHere(v) && len.test(minutes(v)) && (filters.channel === 'all' || v.channelId === filters.channel));
  }

  function buildFilters() {
    const chips = $('lenChips');
    chips.innerHTML = '';
    for (const l of LENGTHS) {
      const b = document.createElement('button');
      b.className = 'chip' + (filters.len === l.key ? ' on' : '');
      b.textContent = l.label;
      b.onclick = () => { filters.len = l.key; saveFilters(); buildFilters(); rebuildDeck(); };
      chips.appendChild(b);
    }
    const sel = $('chanSel');
    const counts = {};
    data.videos.forEach((v) => { if (playableHere(v)) counts[v.channelId] = (counts[v.channelId] || 0) + 1; });
    sel.innerHTML = '<option value="all">All channels</option>';
    for (const c of data.channels.filter((c) => counts[c.id])) {
      const o = document.createElement('option');
      o.value = c.id; o.textContent = `${c.name} (${counts[c.id]})`;
      sel.appendChild(o);
    }
    if (!counts[filters.channel]) filters.channel = 'all';
    sel.value = filters.channel;
    sel.onchange = () => { filters.channel = sel.value; saveFilters(); rebuildDeck(); };
  }

  const saveFilters = () => store.set('lt.filters', filters);

  function shuffle(a) {
    for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
    return a;
  }

  // TV: a preview on the home screen (history so ◀ goes back to the last video)
  const tvp = { hist: [], pos: -1 };

  function rebuildDeck(reset = true) {
    const pool = filtered();
    let fresh = pool.filter((v) => !seen.has(v.id));
    if (!fresh.length && pool.length) { pool.forEach((v) => seen.delete(v.id)); saveSeen(); fresh = pool; }
    deck = shuffle(fresh.slice());
    if (reset) { tvp.hist = []; tvp.pos = -1; }
    const hidden = data.videos.filter((v) => !playableHere(v)).length;
    $('btnRandom').disabled = $('btnBrowse').disabled = !pool.length;
    $('empty').hidden = !!pool.length || !data.videos.length;
    $('count').textContent = pool.length
      ? `${pool.length} video${pool.length === 1 ? '' : 's'} ready · every one is ${CFG.minMinutes || 15}+ minutes` + (hidden ? ` · ${hidden} hidden (blocked in ${regionName(country)})` : '')
      : data.videos.length ? '' : 'Loading videos…';
    if (reset) document.dispatchEvent(new Event('lt:update')); // TV mode repaints its pickers
  }

  const saveSeen = () => store.set('lt.seen', [...seen].slice(-1500));

  function nextVideo() {
    if (!deck.length) rebuildDeck(false);
    const v = deck.shift() || null;
    return v;
  }

  // ---------- actions ----------
  const track = (e, m, id) => { if (window.LunchTubeTelemetry) window.LunchTubeTelemetry.track(e, m, id); };

  function openVideo(v, mode) {
    seen.add(v.id); saveSeen();
    track('open', mode, v.id);
    if (native && native.openVideo) native.openVideo(v.id);
    else window.open(`https://www.youtube.com/watch?v=${v.id}`, '_blank', 'noopener');
  }

  function toast(msg) {
    const t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast.t);
    toast.t = setTimeout(() => { t.hidden = true; }, 2200);
  }

  function show(id) {
    document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
    window.scrollTo(0, 0);
    document.dispatchEvent(new CustomEvent('lt:screen', { detail: id }));
  }

  function showCard(v) {
    current = v;
    $('thumb').src = v.thumb;
    $('thumb').alt = v.title;
    $('dur').textContent = fmtDur(v.durationSec);
    $('vTitle').textContent = v.title;
    $('vChan').textContent = v.channel;
    $('vCap').textContent = v.caption || '';
    $('thumbLink').href = `https://www.youtube.com/watch?v=${v.id}`;
    track('show', 'browse', v.id);
  }

  $('btnRandom').onclick = () => {
    const v = nextVideo();
    if (!v) return;
    toast(`▶ ${v.title.slice(0, 60)}`);
    openVideo(v, 'random');
  };

  $('btnBrowse').onclick = () => {
    const v = nextVideo();
    if (!v) return;
    showCard(v);
    show('browse');
  };

  $('btnNext').onclick = () => {
    if (current) { seen.add(current.id); saveSeen(); track('skip', 'browse', current.id); }
    const v = nextVideo();
    if (v) showCard(v);
  };

  const watch = (e) => { if (e) e.preventDefault(); if (current) openVideo(current, 'browse'); };
  $('btnWatch').onclick = watch;
  $('thumbLink').onclick = watch;
  $('btnHome').onclick = () => show('home');

  $('privacy').onclick = (e) => {
    e.preventDefault();
    if (native && native.openPrivacyPolicy) native.openPrivacyPolicy();
    else window.open(PRIVACY_URL, '_blank', 'noopener');
  };

  // anonymous usage stats switch (only shown when stats are set up in this build)
  const T = window.LunchTubeTelemetry;
  if (T && T.available()) {
    const link = $('stats');
    const paint = () => { link.textContent = T.isOn() ? 'Anonymous usage stats: On (tap to turn off)' : 'Anonymous usage stats: Off (tap to turn on)'; };
    link.hidden = false; paint();
    link.onclick = (e) => { e.preventDefault(); T.setOn(!T.isOn()); paint(); };
  }

  // used by tv.js: dir +1 = next video, -1 = previous; returns the video now showing (or null)
  function tvPaint() {
    const v = tvp.hist[tvp.pos];
    if (!v) return null;
    $('tvThumb').src = v.thumb;
    $('tvThumb').alt = v.title;
    $('tvDur').textContent = fmtDur(v.durationSec);
    $('tvTitle').textContent = v.title;
    $('tvChan').textContent = v.channel;
    $('tvPos').textContent = tvp.pos + 1 > 1 ? `video ${tvp.pos + 1}` : '';
    return v;
  }

  window.__lt = {
    current: () => tvp.hist[tvp.pos] || null,
    step(dir) {
      if (dir < 0) {
        if (tvp.pos > 0) { tvp.pos--; return tvPaint(); }
        return this.current();
      }
      if (tvp.pos < tvp.hist.length - 1) { tvp.pos++; return tvPaint(); }
      const cur = this.current();
      const v = nextVideo();
      if (!v) return cur;
      if (cur) { seen.add(cur.id); saveSeen(); track('skip', 'browse', cur.id); }
      tvp.hist.push(v);
      if (tvp.hist.length > 60) tvp.hist.shift();
      tvp.pos = tvp.hist.length - 1;
      track('show', 'browse', v.id);
      return tvPaint();
    },
    watch() { const v = this.current(); if (v) openVideo(v, 'browse'); },
    // Explore page: every video that passes the filters, unseen ones first, each group shuffled
    exploreList() {
      const pool = filtered();
      return shuffle(pool.filter((v) => !seen.has(v.id))).concat(shuffle(pool.filter((v) => seen.has(v.id))));
    },
    open(id) { const v = data.videos.find((x) => x.id === id); if (v) openVideo(v, 'browse'); },
    show,
  };

  window.__toast = toast; // the Android side shows messages here (e.g. no YouTube app found)

  // Android back button: true = handled here, false = let the app step aside
  window.__androidBack = () => {
    if ($('browse').classList.contains('active')) { show('home'); return true; }
    return false;
  };

  load();
})();
