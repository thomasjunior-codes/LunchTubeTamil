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

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = join(ROOT, 'channels.json');
const OUT = join(ROOT, 'web', 'data', 'videos.json');
const PUBLISHED = join(ROOT, 'docs', 'library', 'videos.json'); // what the app downloads (GitHub Pages)
const SEEN = join(ROOT, 'fetcher', 'seen.json'); // id -> seconds, for videos that were too short/long
const VERBOSE = process.argv.includes('--verbose');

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
      const r = await fetch(url, { headers: HEADERS });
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
  return firstBlock.length > 280 ? firstBlock.slice(0, 277).trimEnd() + '…' : firstBlock;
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
  const seen = await readJson(SEEN, {});
  const byId = new Map(old.videos.map((v) => [v.id, v]));
  const added = [];
  let okChannels = 0;

  const queue = [...cfg.channels];
  const worker = async () => {
    for (let ch; (ch = queue.shift()); ) await doChannel(ch);
  };
  const doChannel = async (ch) => {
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
      if (!v.id || byId.has(v.id) || seen[v.id] != null || !titleOk(ch, v.title)) continue;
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

  if (okChannels === 0) throw new Error('No channel feed could be read; keeping the old list.');

  // keep only channels that are still configured, drop very old uploads, cap the size
  const live = new Set(cfg.channels.map((c) => c.id));
  const cutoff = Date.now() - (cfg.retentionDays ?? 365) * 86400000;
  let videos = [...byId.values()]
    .filter((v) => live.has(v.channelId) && Date.parse(v.published) >= cutoff && titleOk(chById.get(v.channelId), v.title))
    .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
    .slice(0, cfg.maxVideos ?? 3000);

  const out = {
    updatedAt: new Date().toISOString(),
    minMinutes: cfg.minMinutes ?? 15,
    count: videos.length,
    channels: cfg.channels.map((c) => ({ id: c.id, name: c.name })),
    videos,
  };
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, JSON.stringify(out) + '\n');
  await mkdir(dirname(PUBLISHED), { recursive: true });
  await writeFile(PUBLISHED, JSON.stringify(out) + '\n');

  // forget "seen" entries for videos that dropped out of any feed long ago
  const seenKeys = Object.keys(seen);
  if (seenKeys.length > 20000) for (const k of seenKeys.slice(0, seenKeys.length - 20000)) delete seen[k];
  await writeFile(SEEN, JSON.stringify(seen) + '\n');

  console.log(`\nDone: ${added.length} new, ${videos.length} total -> web/data/videos.json`);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
