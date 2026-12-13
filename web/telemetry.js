// Anonymous usage stats for the admin dashboard.
//
// What is sent: a random install id (made on this device, not linked to you or your
// phone), and for each action the time, what happened (opened / thumbnail shown /
// skipped), which mode, and the YouTube video id. Nothing else.
//
// How it is sent: each batch is encrypted on the device (AES-256-GCM, with the key
// wrapped by the RSA public key in keys.js) and posted over HTTPS to this project's
// GitHub repository as an issue whose body is only ciphertext. Only the private key
// kept in GitHub Actions can read it. Users can switch it off from the footer link.
(() => {
  'use strict';
  const CFG = window.LUNCHTUBE_CONFIG || {};
  const KEYS = window.LUNCHTUBE_KEYS || {};
  const LOCAL = window.LUNCHTUBE_LOCAL || {}; // ingestToken: injected into the APK at build time only
  const repo = (CFG.ingest || {}).repo;
  const token = LOCAL.ingestToken;
  const K = { q: 'lt.q', iid: 'lt.iid', on: 'lt.stats', pause: 'lt.statsPause' };
  const MAX_Q = 300, BATCH = 100;

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage blocked or full */ } },
  };

  const b64 = (buf) => { let s = ''; new Uint8Array(buf).forEach((b) => { s += String.fromCharCode(b); }); return btoa(s); };
  const b64d = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
  const b64u = (str) => btoa(unescape(encodeURIComponent(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  const available = () => !!(repo && token && KEYS.ingestPublicKey && window.crypto && crypto.subtle);
  const enabled = () => available() && store.get(K.on, true) !== false;

  function installId() {
    let id = store.get(K.iid, null);
    if (!/^[0-9a-f]{32}$/.test(id || '')) {
      id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
      store.set(K.iid, id);
    }
    return id;
  }

  // AES-256-GCM for the data, RSA-OAEP(SHA-256) to wrap the AES key: only the private key can open it
  async function seal(obj) {
    const pub = await crypto.subtle.importKey('spki', b64d(KEYS.ingestPublicKey), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    const aes = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, new TextEncoder().encode(JSON.stringify(obj)));
    const wrapped = await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, pub, await crypto.subtle.exportKey('raw', aes));
    return b64u(JSON.stringify({ v: 1, k: b64(wrapped), iv: b64(iv), ct: b64(ct) }));
  }

  let sending = false;
  async function flush() {
    if (sending || !enabled()) return;
    if (Date.now() < store.get(K.pause, 0)) return;
    let q = store.get(K.q, []);
    if (!q.length) return;
    sending = true;
    try {
      for (let round = 0; round < 3 && q.length; round++) {
        const batch = q.slice(0, BATCH);
        const body = await seal({ iid: installId(), ver: CFG.version || 1, events: batch });
        const r = await fetch(`https://api.github.com/repos/${repo}/issues`, {
          method: 'POST',
          keepalive: true,
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'e1', body }),
        });
        if (r.status === 401 || r.status === 403 || r.status === 404) { store.set(K.pause, Date.now() + 6 * 3600 * 1000); break; } // bad/expired token or rate limit: try later
        if (!r.ok) break;
        q = store.get(K.q, []).slice(batch.length); // drop what was sent, keep anything added meanwhile
        store.set(K.q, q);
      }
    } catch { /* offline: keep the queue and retry later */ }
    sending = false;
  }

  function track(e, m, v) {
    if (!enabled()) return;
    const q = store.get(K.q, []);
    q.push({ t: Math.floor(Date.now() / 1000), e, m, v });
    store.set(K.q, q.slice(-MAX_Q));
    if (e === 'open' || q.length >= 10) flush();
  }

  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') flush(); });
  setTimeout(flush, 2500);

  window.LunchTubeTelemetry = {
    track, flush, seal, available, installId,
    isOn: () => store.get(K.on, true) !== false,
    setOn(on) { store.set(K.on, !!on); if (!on) store.set(K.q, []); },
  };
})();
