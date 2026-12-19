#!/usr/bin/env node
// Lunch Tube Tamil - daily video collector.
//
// For every channel in ../channels.json it reads the public YouTube RSS feed
// (latest ~15 uploads: id, title, thumbnail, description), looks up each new
// video's length, keeps the ones between minMinutes and maxMinutes, and merges
// them into ../web/data/videos.json. No API key and no npm packages needed
// (Node 18+). Run it once a day; the list keeps growing because videos that
// were already collected are kept.
//
//   node fetcher/fetch-videos.mjs            # normal run
//   node fetcher/fetch-videos.mjs --verbose  # per-video log
//   node fetcher/fetch-videos.mjs --backfill=1000   # also scan each channel's whole upload history
//                                                    (newest first, up to N videos per channel)

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(ROOT, 'channels.json');
const OUT = join(ROOT, 'web', 'data', 'videos.json');
const PUBLISHED = join(ROOT, 'docs', 'library', 'videos.json'); // what the app downloads (GitHub Pages)
const STATE = join(ROOT, 'fetcher', 'state.json'); // which channels already had their full history scanned
const AUTO_DEEP = 2500; // new channels get this many past uploads scanned automatically
const BLOCKED = join(ROOT, 'fetcher', 'blocked.json'); // id -> 1: videos YouTube does not play in the home country; never listed, never re-checked
const SEEN = join(ROOT, 'fetcher', 'seen.json'); // id -> seconds, for videos that were too short/long
const VERBOSE = process.argv.includes('--verbose');
const argVal = (name) => {
  const a = process.argv.find((x) => x === name || x.startsWith(name + '='));
  return a ? a.split('=')[1] ?? true : null;
};
// Country availability (see geoInfo): every run checks only videos that were never checked (= the new ones).
// Every video is re-verified once a month: by the scheduled run (--recheck-monthly), or on request (--recheck).
const GEO_CAP = Number(argVal('--geo')) || Infinity; // optional cap on checks per run
const RECHECK_NOW = process.argv.includes('--recheck');
const RECHECK_MONTHLY = process.argv.includes('--recheck-monthly');
const MONTH = new Date().toISOString().slice(0, 7); // '2026-12'
const MONTH_NO = Number(MONTH.slice(2, 4) + MONTH.slice(5, 7)); // 2612: stored per video as k
const PROGRESS_EVERY = 200;
const GEO_MINUTES = Number(argVal('--geo-minutes')) || 25; // the country check stops starting new videos after this long; what is left continues next run
const OFFLINE = process.argv.includes('--offline'); // no network: just re-apply the filters to the saved list
const GEO_ENABLED = !OFFLINE || argVal('--geo') !== null || RECHECK_NOW;
const BACKFILL = (() => {
  const a = process.argv.find((x) => x.startsWith('--backfill'));
  return a ? Number(a.split('=')[1]) || 600 : 0;
})();

const HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36',
  'accept-language': 'en-US,en;q=0.9',
  cookie: 'CONSENT=YES+1; SOCS=CAI',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getText(url, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(20000) }); // a stalled connection must never hang the run
      if (r.ok) return await r.text();
      last = new Error(`HTTP ${r.status} for ${url}`);
      if (r.status === 404) break; // retrying will not help
    } catch (e) {
      last = e;
    }
    await sleep(1500 * (i + 1)); // back off (also covers HTTP 429)
  }
  throw last;
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return fallback;
  }
}

const decode = (s) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&');

const tag = (xml, name) => {
  const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`));
  return m ? decode(m[1]).trim() : '';
};

function parseFeed(xml) {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => {
    const e = m[1];
    return {
      id: tag(e, 'yt:videoId'),
      title: tag(e, 'title'),
      published: tag(e, 'published'),
      caption: tag(e, 'media:description'),
    };
  });
}

async function lengthSeconds(id) {
  const html = await getText(`https://www.youtube.com/watch?v=${id}`);
  const m = html.match(/"lengthSeconds":"(\d+)"/);
  if (!m) return null;
  // live streams / premieres report 0 or have no usable length
  return Number(m[1]);
}

function cleanCaption(text) {
  const firstBlock = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^https?:\/\//i.test(l))
    .join(' ');
  return firstBlock.length > 200 ? firstBlock.slice(0, 197).trimEnd() + '…' : firstBlock;
}

// ---------- which countries can watch a video ----------
// The watch page lists every country a video is available in. We store only the exceptions:
//   x: ''           playable everywhere
//   x: 'IN,AE'      blocked in these countries
//   x: '+IN,LK'     playable ONLY in these countries
//   x: '*'          removed / private (dropped from the library)
async function geoInfo(id) {
  const html = await getText(`https://www.youtube.com/watch?v=${id}`);
  const m = html.match(/var ytInitialPlayerResponse = (\{.*?\});(?:var |<\/script>)/s);
  if (!m) return null;
  let j;
  try { j = JSON.parse(m[1]); } catch { return null; }
  const mf = j.microformat?.playerMicroformatRenderer;
  if (!mf) return j.playabilityStatus?.status === 'ERROR' ? { gone: true } : null;
  return { ac: Array.isArray(mf.availableCountries) ? mf.availableCountries : null };
}

// ---------- full upload history (the RSS feed only has the latest 15) ----------
const hms = (s) => s.split(':').reduce((t, p) => t * 60 + Number(p), 0);
const AGO = { second: 1, minute: 60, hour: 3600, day: 86400, week: 604800, month: 2629800, year: 31557600 };
function agoToIso(text) {
  const m = /(\d+)\s+(second|minute|hour|day|week|month|year)s?\s+ago/i.exec(text || '');
  return m ? new Date(Date.now() - Number(m[1]) * AGO[m[2].toLowerCase()] * 1000).toISOString() : null;
}
const findFirst = (o, pred) => {
  if (!o || typeof o !== 'object') return null;
  if (pred(o)) return o;
  for (const k in o) { const r = findFirst(o[k], pred); if (r) return r; }
  return null;
};

// YouTube serves videos either as videoRenderer or as lockupViewModel; read both.
function parseItems(items) {
  const videos = [];
  let token = null;
  for (const it of items || []) {
    const t = it.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
    if (t) token = t;
    const c = it.richItemRenderer?.content || it;
    if (c.videoRenderer?.lengthText?.simpleText) {
      const v = c.videoRenderer;
      videos.push({ id: v.videoId, title: (v.title?.runs || []).map((r) => r.text).join(''), len: v.lengthText.simpleText, ago: v.publishedTimeText?.simpleText || '', caption: (v.descriptionSnippet?.runs || []).map((r) => r.text).join('') });
    } else if (c.lockupViewModel?.contentId && /VIDEO/.test(c.lockupViewModel.contentType || '')) {
      const l = c.lockupViewModel;
      const badge = findFirst(l.contentImage, (o) => /^\d+(:\d{2}){1,2}$/.test(o.thumbnailBadgeViewModel?.text || ''));
      const ago = findFirst(l.metadata, (o) => /ago$/.test(o.text?.content || ''));
      if (!badge) continue; // live stream / premiere without a length
      videos.push({ id: l.contentId, title: l.metadata?.lockupMetadataViewModel?.title?.content || '', len: badge.thumbnailBadgeViewModel.text, ago: ago?.text?.content || '', caption: '' });
    }
  }
  return { videos, token };
}

async function* uploadPages(channelId, maxVideos) {
  const html = await getText(`https://www.youtube.com/channel/${channelId}/videos`);
  const key = (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1];
  const ver = (html.match(/"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/) || [])[1];
  const data = JSON.parse((html.match(/var ytInitialData = (\{.*?\});<\/script>/s) || [])[1] || 'null');
  const grid = findFirst(data, (o) => o.richGridRenderer)?.richGridRenderer;
  let page = parseItems(grid?.contents);
  let seen = 0;
  while (true) {
    seen += page.videos.length;
    yield page.videos;
    if (!page.token || seen >= maxVideos || !key) return;
    await sleep(350);
    let items;
    for (let i = 0; i < 3 && !items; i++) {
      try {
        const r = await fetch(`https://www.youtube.com/youtubei/v1/browse?key=${key}&prettyPrint=false`, {
          method: 'POST',
          headers: { ...HEADERS, 'content-type': 'application/json' },
          body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: ver, hl: 'en', gl: 'IN' } }, continuation: page.token }),
          signal: AbortSignal.timeout(20000),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        items = (j.onResponseReceivedActions || []).flatMap((a) => a.appendContinuationItemsAction?.continuationItems || []);
      } catch { await sleep(1500 * (i + 1)); }
    }
    if (!items) return;
    page = parseItems(items);
  }
}

const rx = (src) => (src ? new RegExp(src, 'i') : null);

async function main() {
  const cfg = await readJson(CONFIG, null);
  if (!cfg) throw new Error('Cannot read channels.json');
  const minSec = (cfg.minMinutes ?? 15) * 60;
  const maxSec = (cfg.maxMinutes ?? 120) * 60;
  const exclude = rx(cfg.titleExclude);
  const titleOk = (ch, title) => !(exclude && exclude.test(title)) && (!ch.titleInclude || rx(ch.titleInclude).test(title));
  const chById = new Map(cfg.channels.map((c) => [c.id, c]));

  const old = await readJson(OUT, { videos: [] });
  const oldJson = JSON.stringify({ ...old, updatedAt: '' }); // snapshot before anything below changes the (shared) video objects
  const seen = await readJson(SEEN, {});
  const blocked = await readJson(BLOCKED, {});
  const HOME = cfg.homeCountry || 'IN'; // videos that do not play here are removed from the library for good
  const blockedHome = (x) => x === '*' || (!!x && (x[0] === '+' ? !x.slice(1).split(',').includes(HOME) : x.split(',').includes(HOME)));
  const state = await readJson(STATE, { backfilled: {} });
  const universe = new Set(state.countries || []); // every country code YouTube lists (the biggest list seen)
  const byId = new Map(old.videos.map((v) => [v.id, v]));
  const added = [];
  let okChannels = 0;

  async function backfillChannel(ch, limit) {
    const st = { scanned: 0, window: 0, titleDropped: 0, added: 0 };
    const dropped = [];
    try {
      for await (const vids of uploadPages(ch.id, limit)) {
        for (const v of vids) {
          st.scanned++;
          const secs = hms(v.len);
          if (secs < minSec || secs > maxSec) continue;
          st.window++;
          if (!titleOk(ch, v.title)) { st.titleDropped++; if (dropped.length < 3) dropped.push(v.title.slice(0, 70)); continue; }
          if (byId.has(v.id) || blocked[v.id]) continue;
          byId.set(v.id, { id: v.id, title: v.title, channel: ch.name, channelId: ch.id, published: agoToIso(v.ago) || new Date().toISOString(), durationSec: secs, thumb: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`, caption: cleanCaption(v.caption) });
          added.push(byId.get(v.id));
          st.added++;
        }
      }
      state.backfilled[ch.id] = new Date().toISOString(); // full history scanned: later runs only need the newest uploads
    } catch (e) { console.warn(`! ${ch.name}: backfill stopped (${e.message})`); }
    console.log(`[backfill] ${ch.name}: scanned ${st.scanned}, ${st.window} in length window, ${st.titleDropped} dropped by title, ${st.added} added`);
    if (VERBOSE && dropped.length) console.log('   dropped e.g.:', dropped.join(' | '));
  }

  const only = process.env.LT_ONLY ? new RegExp(process.env.LT_ONLY, 'i') : null; // e.g. LT_ONLY="sun nxt" to test one channel
  const queue = OFFLINE ? [] : cfg.channels.filter((c) => !only || only.test(c.name));
  const worker = async () => {
    for (let ch; (ch = queue.shift()); ) await doChannel(ch);
  };
  const doChannel = async (ch) => {
    // --backfill=N rescans everything; a channel never scanned before (e.g. just added to channels.json) is scanned automatically
    const deep = BACKFILL || (!OFFLINE && !state.backfilled[ch.id] ? AUTO_DEEP : 0);
    if (deep) await backfillChannel(ch, deep);
    let entries;
    try {
      entries = parseFeed(await getText(`https://www.youtube.com/feeds/videos.xml?channel_id=${ch.id}`));
      okChannels++;
    } catch (e) {
      console.warn(`! ${ch.name}: feed failed (${e.message})`);
      return;
    }
    let kept = 0;
    for (const v of entries) {
      if (!v.id || byId.has(v.id) || blocked[v.id] || seen[v.id] != null || !titleOk(ch, v.title)) continue;
      let secs;
      try {
        secs = await lengthSeconds(v.id);
      } catch (e) {
        console.warn(`! ${ch.name}: length lookup failed for ${v.id}`);
        continue; // try again tomorrow
      }
      await sleep(250);
      if (secs == null) continue;
      if (secs < minSec || secs > maxSec) {
        seen[v.id] = secs;
        continue;
      }
      const video = {
        id: v.id,
        title: v.title,
        channel: ch.name,
        channelId: ch.id,
        published: v.published,
        durationSec: secs,
        thumb: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
        caption: cleanCaption(v.caption),
      };
      byId.set(v.id, video);
      added.push(video);
      kept++;
      if (VERBOSE) console.log(`  + ${Math.round(secs / 60)}m  ${v.title}`);
    }
    console.log(`${ch.name}: ${entries.length} in feed, ${kept} new`);
  };
  await Promise.all([worker(), worker(), worker(), worker()]);

  if (!OFFLINE && okChannels === 0) throw new Error('No channel feed could be read; keeping the old list.');

  // country availability: videos never checked (new ones) every run; every video once a month
  const recheckDue = RECHECK_NOW || (RECHECK_MONTHLY && state.geoMonth !== MONTH);
  if (GEO_ENABLED) {
    const needs = (v) => v.x === undefined || (recheckDue && v.k !== MONTH_NO);
    const todo = [...byId.values()].filter(needs).sort((a, b) => Date.parse(b.published) - Date.parse(a.published)).slice(0, GEO_CAP);
    const total = todo.length;
    if (total) console.log(`Country check: ${total} video(s) to check${recheckDue ? ' (monthly re-verification)' : ''}`);
    const checkedInfo = [];
    const t0 = Date.now();
    let tried = 0;
    let stopReason = '';
    const pool = async () => {
      for (let v; !stopReason && (v = todo.shift()); ) {
        try {
          const g = await geoInfo(v.id);
          if (g) checkedInfo.push([v, g]);
        } catch { /* try again next run */ }
        tried++;
        if (tried % PROGRESS_EVERY === 0) console.log(`  country check: ${tried}/${total} videos, ${Math.round((Date.now() - t0) / 60000)} min`);
        // YouTube is not answering (it often throttles servers): give up for this run instead of burning hours
        if (tried === 40 && !checkedInfo.length) stopReason = 'YouTube gave no answers for the first 40 videos (probably blocking this machine)';
        if (Date.now() - t0 > GEO_MINUTES * 60000) stopReason = stopReason || `${GEO_MINUTES} minute limit reached`;
        await sleep(150);
      }
    };
    await Promise.all([pool(), pool(), pool(), pool()]);
    for (const [, g] of checkedInfo) if (g.ac && g.ac.length > universe.size) g.ac.forEach((c) => universe.add(c));
    let checked = 0;
    for (const [v, g] of checkedInfo) {
      checked++;
      v.k = MONTH_NO;
      if (g.gone) { v.x = '*'; continue; }
      if (!g.ac) { v.x = ''; continue; }
      const blocked = [...universe].filter((c) => !g.ac.includes(c)).sort();
      v.x = !blocked.length ? '' : blocked.length <= 120 ? blocked.join(',') : '+' + g.ac.slice().sort().join(',');
    }
    const left = [...byId.values()].filter(needs).length;
    if (total) console.log(`Country check: ${checked} of ${total} checked, ${left} still to do${stopReason ? ` (stopped: ${stopReason}; the rest continues next run)` : ''}`);
    if (recheckDue && !left) state.geoMonth = MONTH; // this month's re-verification is complete
  }

  // remove videos that do not play in the home country (and remember them so they never come back)
  let removed = 0;
  for (const v of [...byId.values()]) {
    if (v.x !== undefined && blockedHome(v.x)) { blocked[v.id] = 1; byId.delete(v.id); removed++; }
  }
  if (removed) console.log(`Removed ${removed} video(s) that do not play in ${HOME}`);

  // keep only channels that are still configured, drop very old uploads, cap the size
  const live = new Set(cfg.channels.map((c) => c.id));
  const cutoff = Date.now() - (cfg.retentionDays ?? 365) * 86400000;
  let videos = [...byId.values()]
    .filter((v) => v.x !== '*' && live.has(v.channelId) && Date.parse(v.published) >= cutoff && titleOk(chById.get(v.channelId), v.title))
    .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
    .slice(0, cfg.maxVideos ?? 3000);

  const out = {
    updatedAt: new Date().toISOString(),
    minMinutes: cfg.minMinutes ?? 15,
    count: videos.length,
    geo: [...new Set(videos.flatMap((v) => (v.x ? v.x.replace('+', '').split(',') : [])))].sort(), // countries that appear in any restriction
    channels: cfg.channels.map((c) => ({ id: c.id, name: c.name })),
    videos,
  };
  // nothing new, nothing removed, nothing re-checked differently: leave the files (and their "updated" date) alone
  if (JSON.stringify({ ...out, updatedAt: '' }) === oldJson) {
    console.log('No library changes.');
  } else {
    await mkdir(dirname(OUT), { recursive: true });
    await writeFile(OUT, JSON.stringify(out) + '\n');
    await mkdir(dirname(PUBLISHED), { recursive: true });
    await writeFile(PUBLISHED, JSON.stringify(out) + '\n');
  }

  // forget "seen" entries for videos that dropped out of any feed long ago
  const seenKeys = Object.keys(seen);
  if (seenKeys.length > 20000) for (const k of seenKeys.slice(0, seenKeys.length - 20000)) delete seen[k];
  await writeFile(SEEN, JSON.stringify(seen) + '\n');
  await writeFile(BLOCKED, JSON.stringify(blocked) + '\n');
  if (universe.size) state.countries = [...universe].sort();
  await writeFile(STATE, JSON.stringify(state, null, 1) + '\n');

  console.log(`\nDone: ${added.length} new, ${videos.length} total -> web/data/videos.json`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
