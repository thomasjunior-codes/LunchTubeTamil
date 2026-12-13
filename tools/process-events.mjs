#!/usr/bin/env node
// Collects the app's encrypted usage events and rebuilds docs/insights.enc.json.
//
//   1. The app seals each batch of events with the public key in web/keys.js and
//      posts it as a GitHub issue titled "e1" (the body is ciphertext).
//   2. This script (run by .github/workflows/insights.yml) reads those issues,
//      decrypts them with INSIGHTS_PRIVATE_KEY, folds them into the running state
//      and writes the dashboard data, encrypted with DATA_KEY, to docs/insights.enc.json.
//   3. With --close it then closes the issues that were processed.
//
// Locally (no GITHUB_TOKEN) it just rebuilds the file from the library and channel
// list, using the keys in ./secrets/.
//
// Environment: DATA_KEY (hex), INSIGHTS_PRIVATE_KEY (PEM), GITHUB_TOKEN,
// GITHUB_REPOSITORY (owner/name), INGEST_USER (login that is allowed to post events;
// default: the repository owner).

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { open, seal, openEvents } from './lib/crypto.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'docs', 'insights.enc.json');
const PENDING = join(ROOT, 'tools', '.pending-close.json');
const OFFSET_MIN = 330; // days roll over at midnight IST
const KEEP_DAYS = 400;
const EVENTS = new Set(['open', 'show', 'skip']);
const MODES = new Set(['random', 'browse']);

const readText = async (p) => { try { return await readFile(p, 'utf8'); } catch { return null; } };
const readJson = async (p, d) => { const t = await readText(p); try { return t ? JSON.parse(t) : d; } catch { return d; } };

const dataKeyHex = process.env.DATA_KEY || (await readText(join(ROOT, 'secrets', 'k_data.hex')))?.trim();
if (!dataKeyHex) throw new Error('DATA_KEY is missing (set the secret, or run tools/gen-admin.mjs first).');
const dataKey = Buffer.from(dataKeyHex, 'hex');
const privatePem = process.env.INSIGHTS_PRIVATE_KEY || (await readText(join(ROOT, 'secrets', 'insights-private.pem')));

const dayOf = (sec) => new Date((sec * 1000) + OFFSET_MIN * 60000).toISOString().slice(0, 10);
const hash = (iid) => createHash('sha256').update(iid).digest('hex').slice(0, 12);

// ---------- GitHub ----------
const token = process.env.GITHUB_TOKEN;
const repo = process.env.GITHUB_REPOSITORY;
const ingestUser = process.env.INGEST_USER || (repo ? repo.split('/')[0] : '');
async function gh(path, init = {}) {
  const r = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'lunchtube-insights',
      ...(init.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`GitHub ${r.status} for ${path}`);
  return r.status === 204 ? null : r.json();
}

if (process.argv.includes('--close')) {
  const ids = await readJson(PENDING, []);
  for (const n of ids) {
    await gh(`/repos/${repo}/issues/${n}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: 'completed' }), headers: { 'content-type': 'application/json' } });
  }
  console.log(`Closed ${ids.length} processed issue(s).`);
  await writeFile(PENDING, '[]');
  process.exit(0);
}

// ---------- previous state ----------
let state = { v: 1, days: {}, meta: {}, installs: {}, recent: [], batches: 0 };
let prevView = null;
const prev = await readJson(OUT, null);
if (prev) {
  try { const old = JSON.parse(open(dataKey, prev).toString('utf8')); state = old.state || state; prevView = old.view; }
  catch { throw new Error('Cannot decrypt the existing docs/insights.enc.json with DATA_KEY - refusing to overwrite it.'); }
}

const library = await readJson(join(ROOT, 'web', 'data', 'videos.json'), { videos: [] });
const cfg = await readJson(join(ROOT, 'channels.json'), { channels: [] });
const vById = new Map(library.videos.map((v) => [v.id, v]));

// ---------- new events ----------
const toClose = [];
let accepted = 0, rejected = 0;
if (process.env.LT_TEST_EVENTS && privatePem) {
  // test hook: a JSON array of sealed bodies instead of GitHub issues
  for (const body of await readJson(process.env.LT_TEST_EVENTS, [])) {
    try { accepted += fold(openEvents(privatePem, body)); } catch { rejected++; }
  }
} else if (token && repo && privatePem) {
  for (let page = 1; page <= 10; page++) {
    const list = await gh(`/repos/${repo}/issues?state=open&per_page=100&page=${page}&creator=${encodeURIComponent(ingestUser)}`);
    if (!list.length) break;
    for (const issue of list) {
      if (issue.pull_request || issue.title !== 'e1') continue;
      toClose.push(issue.number);
      try {
        const batch = openEvents(privatePem, issue.body || '');
        accepted += fold(batch);
      } catch { rejected++; }
    }
    if (list.length < 100) break;
  }
} else if (token || repo) {
  console.log('Skipping GitHub issues (INSIGHTS_PRIVATE_KEY, GITHUB_TOKEN or GITHUB_REPOSITORY missing).');
}

function fold(batch) {
  if (!batch || !/^[0-9a-f]{32}$/.test(batch.iid || '') || !Array.isArray(batch.events) || batch.events.length > 200) throw new Error('bad batch');
  const now = Date.now() / 1000;
  const h = hash(batch.iid);
  let n = 0;
  for (const e of batch.events) {
    if (!e || !EVENTS.has(e.e) || !MODES.has(e.m) || !/^[A-Za-z0-9_-]{11}$/.test(e.v || '')) continue;
    if (!(e.t > now - 30 * 86400 && e.t < now + 86400)) continue;
    const day = dayOf(e.t);
    const d = (state.days[day] ||= { open: 0, show: 0, skip: 0, random: 0, browse: 0, inst: [], vid: {} });
    d[e.e]++;
    if (e.e === 'open') d[e.m]++;
    if (!d.inst.includes(h)) d.inst.push(h);
    const row = (d.vid[e.v] ||= [0, 0, 0]);
    row[e.e === 'open' ? 0 : e.e === 'show' ? 1 : 2]++;
    state.installs[h] ||= day;
    const v = vById.get(e.v);
    if (v) state.meta[e.v] = { t: v.title.slice(0, 120), c: v.channelId, d: Math.round(v.durationSec / 60) };
    state.recent.push({ t: Math.round(e.t), e: e.e, m: e.m, v: e.v, h });
    n++;
  }
  state.batches++;
  return n;
}

state.recent.sort((a, b) => b.t - a.t);
state.recent = state.recent.slice(0, 120);
const cutoffDay = dayOf(Date.now() / 1000 - KEEP_DAYS * 86400);
for (const k of Object.keys(state.days)) if (k < cutoffDay) delete state.days[k];

// ---------- dashboard view ----------
const today = dayOf(Date.now() / 1000);
const dayList = (n) => Array.from({ length: n }, (_, i) => dayOf(Date.now() / 1000 - (n - 1 - i) * 86400));
const sumDays = (keys, f) => keys.reduce((s, k) => s + (state.days[k] ? f(state.days[k]) : 0), 0);
const allKeys = Object.keys(state.days);
const last7 = dayList(7), last30 = dayList(30);

const perVideo = {};
for (const k of allKeys) for (const [id, r] of Object.entries(state.days[k].vid)) {
  const x = (perVideo[id] ||= { open: 0, show: 0, skip: 0, open30: 0 });
  x.open += r[0]; x.show += r[1]; x.skip += r[2];
  if (last30.includes(k)) x.open30 += r[0];
}
const info = (id) => {
  const v = vById.get(id), m = state.meta[id];
  return { id, title: v?.title ?? m?.t ?? id, channelId: v?.channelId ?? m?.c ?? '', channel: v?.channel ?? '', thumb: v?.thumb ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, min: v ? Math.round(v.durationSec / 60) : m?.d ?? 0 };
};

const chStats = new Map(cfg.channels.map((c) => [c.id, { id: c.id, name: c.name, url: `https://www.youtube.com/channel/${c.id}`, videos: 0, minutes: 0, newest: '', open: 0, open30: 0, show: 0, skip: 0 }]));
for (const v of library.videos) {
  const c = chStats.get(v.channelId); if (!c) continue;
  c.videos++; c.minutes += v.durationSec / 60; if (v.published > c.newest) c.newest = v.published;
}
for (const [id, x] of Object.entries(perVideo)) {
  const c = chStats.get(info(id).channelId); if (!c) continue;
  c.open += x.open; c.open30 += x.open30; c.show += x.show; c.skip += x.skip;
}
const bucket = (m) => (m < 30 ? 0 : m < 60 ? 1 : 2);
const buckets = [{ label: '15–30 min', videos: 0, opens: 0 }, { label: '30–60 min', videos: 0, opens: 0 }, { label: '60+ min', videos: 0, opens: 0 }];
for (const v of library.videos) buckets[bucket(Math.round(v.durationSec / 60))].videos++;
for (const [id, x] of Object.entries(perVideo)) { const m = info(id).min; if (m) buckets[bucket(m)].opens += x.open; }

const total = (f) => sumDays(allKeys, f);
const active7 = new Set(last7.flatMap((k) => state.days[k]?.inst ?? [])).size;
const view = {
  generatedAt: new Date().toISOString(),
  today,
  library: { count: library.videos.length, updatedAt: library.updatedAt || null, minMinutes: library.minMinutes || 15 },
  totals: {
    open: total((d) => d.open), show: total((d) => d.show), skip: total((d) => d.skip),
    random: total((d) => d.random), browse: total((d) => d.browse),
    open7: sumDays(last7, (d) => d.open), open30: sumDays(last30, (d) => d.open),
    installs: Object.keys(state.installs).length, active7, batches: state.batches,
  },
  daily: dayList(60).map((k) => ({ d: k, open: state.days[k]?.open ?? 0, random: state.days[k]?.random ?? 0, browse: state.days[k]?.browse ?? 0, show: state.days[k]?.show ?? 0, skip: state.days[k]?.skip ?? 0, installs: state.days[k]?.inst.length ?? 0 })),
  channels: [...chStats.values()].map((c) => ({ ...c, minutes: Math.round(c.minutes), avgMin: c.videos ? Math.round(c.minutes / c.videos) : 0 })).sort((a, b) => b.open - a.open || b.videos - a.videos),
  topVideos: Object.entries(perVideo).sort((a, b) => b[1].open - a[1].open || b[1].show - a[1].show).slice(0, 15).map(([id, x]) => ({ ...info(id), ...x })),
  buckets,
  recent: state.recent.slice(0, 40).map((r) => ({ t: r.t, e: r.e, m: r.m, who: r.h.slice(0, 4), ...info(r.v) })),
};

const same = (a, b) => a && JSON.stringify({ ...a, generatedAt: '' }) === JSON.stringify({ ...b, generatedAt: '' });
await writeFile(PENDING, JSON.stringify(toClose));
if (same(prevView, view)) {
  console.log(`No changes (${toClose.length} issue(s) to close); insights file left as is.`);
  process.exit(0);
}
await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, JSON.stringify(seal(dataKey, Buffer.from(JSON.stringify({ view, state })))) + '\n');
await writeFile(PENDING, JSON.stringify(toClose));
console.log(`Insights rebuilt: ${accepted} new event(s) accepted, ${rejected} batch(es) rejected, ${toClose.length} issue(s) to close.`);
