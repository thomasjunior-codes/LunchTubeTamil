// TV remote support (Android TV / Google TV). Only active when <html class="tv"> is set
// (index.html does that when the Android app reports a TV, or when the page is opened with ?tv=1).
//
// Remote:  arrows move a clear highlight   OK picks
//   Surprise me (highlighted at start): OK = random video in YouTube
//   Show me one first: highlight it and the video shows right there; ◀ ▶ = previous / next video, OK = watch
//   Play = go / watch   Fast-forward / Rewind = next / previous video
(() => {
  'use strict';
  const root = document.documentElement;
  if (!root.classList.contains('tv')) return;

  const $ = (id) => document.getElementById(id);
  const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
  let picker = null; // { opener } while the list picker is open

  const lt = () => window.__lt;
  const onPreview = () => document.activeElement === $('btnBrowse'); // "Show me one first" is highlighted

  // ---------- focus ----------
  function focusEl(el) {
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function candidates() {
    const scope = picker ? $('picker') : document;
    return [...scope.querySelectorAll(FOCUSABLE)].filter((el) => {
      if (el.closest('[hidden]') || (!picker && el.closest('#picker'))) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    });
  }

  function preferred(list) {
    if (picker) return $('pList').querySelector('.on') || list[0];
    const want = $('btnRandom'); // always start on "Surprise me"
    return list.includes(want) ? want : list[0];
  }

  // nearest element in the pressed direction (rows and columns first, then distance)
  function move(dir) {
    const list = candidates();
    const cur = document.activeElement;
    if (!cur || !list.includes(cur)) return focusEl(preferred(list));
    const a = cur.getBoundingClientRect();
    const horiz = dir === 'left' || dir === 'right';
    let best = null, bestScore = Infinity;
    for (const el of list) {
      if (el === cur) continue;
      const b = el.getBoundingClientRect();
      const acx = a.left + a.width / 2, acy = a.top + a.height / 2;
      const bcx = b.left + b.width / 2, bcy = b.top + b.height / 2;
      if (dir === 'right' && bcx <= acx + 1) continue;
      if (dir === 'left' && bcx >= acx - 1) continue;
      if (dir === 'down' && bcy <= acy + 1) continue;
      if (dir === 'up' && bcy >= acy - 1) continue;
      const gap = dir === 'right' ? b.left - a.right : dir === 'left' ? a.left - b.right
        : dir === 'down' ? b.top - a.bottom : a.top - b.bottom;
      const [a0, a1, b0, b1, ca, cb] = horiz ? [a.top, a.bottom, b.top, b.bottom, acy, bcy] : [a.left, a.right, b.left, b.right, acx, bcx];
      const overlap = Math.min(a1, b1) - Math.max(a0, b0) > 0;
      if (horiz && !overlap) continue; // left/right stay in the same row; they never jump to another one
      const crossGap = overlap ? 0 : Math.max(b0 - a1, a0 - b1);
      const score = Math.max(0, gap) + (overlap ? Math.abs(cb - ca) * 0.3 : 200 + crossGap * 3 + Math.abs(cb - ca));
      if (score < bestScore) { bestScore = score; best = el; }
    }
    if (best) focusEl(best);
  }

  // ---------- list picker (replaces the <select> menus, which are awkward with a remote) ----------
  function openPicker(sel, title, opener) {
    const list = $('pList');
    list.innerHTML = '';
    $('pTitle').textContent = title;
    for (const o of sel.options) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'opt' + (o.value === sel.value ? ' on' : '');
      b.textContent = o.textContent;
      b.onclick = () => {
        const changed = sel.value !== o.value;
        sel.value = o.value;
        closePicker();
        if (changed) sel.dispatchEvent(new Event('change'));
      };
      list.appendChild(b);
    }
    picker = { opener };
    $('picker').hidden = false;
    focusEl(list.querySelector('.on') || list.firstElementChild);
  }

  function closePicker() {
    if (!picker) return false;
    const opener = picker.opener;
    picker = null;
    $('picker').hidden = true;
    focusEl(opener);
    return true;
  }

  const repaint = [];
  function pickerFor(selId, title) {
    const sel = $(selId);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pick';
    sel.insertAdjacentElement('afterend', btn);
    btn.onclick = () => openPicker(sel, title, btn);
    const paint = () => {
      const o = sel.options[sel.selectedIndex];
      btn.textContent = o ? o.textContent : '—';
      btn.disabled = !sel.options.length;
    };
    repaint.push(paint);
    paint();
  }
  pickerFor('chanSel', 'Choose a channel');
  pickerFor('ctrySel', 'Your country (videos blocked there are hidden)');

  // ---------- hint line + on-page preview ----------
  function paintHint() {
    const h = $('hint');
    h.hidden = false;
    const a = document.activeElement;
    h.textContent = a === $('btnBrowse') ? '◀ ▶  change video  ·  OK  watch on YouTube'
      : a === $('btnRandom') ? 'OK  play a random video  ·  ▼  look at videos first'
      : 'Use ▲ ▼ ◀ ▶ to move  ·  OK to choose';
  }

  // the right-hand panel follows the highlight: Surprise me = placeholder, Show me one first = the video
  function paintPreview() {
    const a = document.activeElement;
    if (a === $('btnBrowse')) {
      const v = lt().current() || lt().step(1);
      $('tvIdle').hidden = !!v;
      $('tvCard').hidden = !v;
    } else if (a === $('btnRandom')) {
      $('tvIdle').hidden = false;
      $('tvCard').hidden = true;
    }
  }

  document.addEventListener('focusin', () => { paintHint(); paintPreview(); });

  // ---------- events from app.js ----------
  document.addEventListener('lt:update', () => {
    repaint.forEach((p) => p());
    const cur = document.activeElement;
    if (!picker && (!cur || cur === document.body || cur.disabled)) focusEl(preferred(candidates()));
    paintHint();
    paintPreview(); // the list changed (new filter): show a fresh video if the preview is up
  });

  // on a TV the thumbnail screen is never used: the preview lives on the home screen
  $('btnBrowse').onclick = () => lt().watch();
  $('btnBrowse').querySelector('small').textContent = 'Flip through videos with ◀ ▶, OK to watch';

  // make sure something is highlighted from the start, even if the TV's WebView took a moment to get focus
  let tries = 0;
  const starter = setInterval(() => {
    const a = document.activeElement;
    if ((a && a !== document.body && !a.disabled) || ++tries > 25) return clearInterval(starter);
    if (!picker) focusEl(preferred(candidates()));
  }, 300);

  // ---------- remote keys ----------
  const DIRS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
  document.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (DIRS[e.key]) {
      e.preventDefault();
      // on "Show me one first", left/right flip through the videos
      if (!picker && onPreview() && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        lt().step(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }
      move(DIRS[e.key]);
      return;
    }
    // (the Android Back button comes through MainActivity -> __androidBack; Escape/Backspace are for keyboards)
    if (e.key === 'Escape' || e.key === 'Backspace') { e.preventDefault(); if (window.__androidBack) window.__androidBack(); }
  }, true);

  // Play/Pause, Fast-forward and Rewind arrive from MainActivity
  window.__tvKey = (k) => {
    if (picker) return;
    if (k === 'play') (onPreview() ? lt().watch() : $('btnRandom').click());
    if (k === 'next' && onPreview()) lt().step(1);
    if (k === 'prev' && onPreview()) lt().step(-1);
  };

  // Back: close the list first, then the usual
  const appBack = window.__androidBack;
  window.__androidBack = () => closePicker() || (appBack ? appBack() : false);

  paintHint();
})();
