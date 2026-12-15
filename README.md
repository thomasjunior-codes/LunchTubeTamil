# Lunch Tube Tamil

A SUDUMANN app that ends the "what do I watch while eating?" scroll. It collects long Tamil movie-scene videos (15+ minutes) from popular YouTube channels every day, then gives you two choices:

1. **Surprise me**: opens a random video straight in YouTube.
2. **Show me one first**: shows the thumbnail, title, channel and caption. If you like it, tap **Watch on YouTube**; if not, tap **Another one**.

Videos you were already shown are not repeated until the whole list has been used. You can filter by length (15–30, 30–60, 60+ min) and by channel.

## Layout

| Folder | What it is |
|---|---|
| `channels.json` | The channel list and filters (min/max length, title rules). Edit this to add or remove channels. |
| `fetcher/fetch-videos.mjs` | The daily collector. Node 18+, no packages, no API key. |
| `web/` | The app itself (HTML/CSS/JS) plus `data/videos.json`, the collected list. |
| `android/` | Gradle project that wraps `web/` in a WebView (`com.sudumann.lunchtubetamil`). |
| `release/` | Built `LunchTubeTamil-1.1.0.apk` / `.aab` and the privacy policy page. |
| `docs/` | The GitHub Pages site: the **encrypted** admin dashboard and the public video library the app downloads. |
| `dashboard/app.html` | Source of the dashboard UI (it is published only in encrypted form). |
| `tools/` | `gen-admin.mjs` (credentials + keys), `build-dashboard.mjs`, `process-events.mjs` (usage insights). |
| `.github/workflows/` | `daily-fetch.yml` refreshes the library daily; `insights.yml` rebuilds the encrypted insights every 3 hours. |

## How the daily update works

`fetch-videos.mjs` reads each channel's public RSS feed (latest ~15 uploads: id, title, thumbnail, description), looks up each new video's length, and keeps the ones between `minMinutes` and `maxMinutes` whose title passes the filters. It merges them into `web/data/videos.json`, so the list grows a little every day. Videos older than `retentionDays` are dropped.

```powershell
node fetcher/fetch-videos.mjs
```

The first run takes a few minutes (it checks every video's length); later runs only check new uploads.

**When it runs on GitHub** (workflow *Update video library*): on every push to `main`, every day at 06:00 IST, and on demand (Actions → Run workflow). It adds the newest uploads, prunes anything the title filters now reject, commits the refreshed list as `lunchtube-bot` and redeploys the site, so `git pull` before your next push. A channel added to `channels.json` is scanned through its whole upload history automatically on its first run (`fetcher/state.json` remembers which channels are done). To rescan everything, run the workflow manually with `backfill` = 2500.

**Android TV / Google TV** (v1.2.0+): the same APK runs on TVs and shows in the TV launcher. The app detects a TV by itself and switches to a remote-friendly layout. "Surprise me" is highlighted at the start: OK plays a random video. Press ▼ to "Show me one first": the video appears on the same screen, ◀ ▶ flip through videos (◀ goes back), OK watches it. Filters and the channel/country lists are below, and Back closes a list or leaves the app. Play/Pause, Fast-forward and Rewind keys also work. Press ▲ on "Surprise me" to open **Explore**: a YouTube-home style grid of the filtered Tamil scenes, 4 columns by 3 rows on screen (OK watches, Back returns home; it loads more as you scroll). The TV needs the YouTube app installed. To preview in a desktop browser, open `web/index.html?tv=1` (arrow keys, Enter, Escape).

**Country availability** (some videos say "not available in your country"): every new video is checked once, as it is added, and the app hides videos blocked in the country chosen in its footer. Videos already checked are not checked again on pushes or daily runs; the scheduled run re-verifies the whole library once a month (the first run each month), printing a progress line every 200 videos. To re-verify everything right now, run the workflow manually with `recheck` ticked. The first run after this was introduced checks the existing unchecked backlog once.

The app downloads the list from `dataUrl` in `web/config.js` (GitHub Pages, HTTPS only) when it opens, keeps the last copy it got, and falls back to the list bundled in the APK when offline.

## Publishing on GitHub (one-time)

1. Create a **public** repo (`thomasjunior-codes/LunchTubeTamil`, already set as this folder's `origin`) and push this project. If the owner or name differs, update `dataUrl` and `ingest.repo` in `web/config.js` and rebuild.
2. Settings → Pages → Source: **GitHub Actions**.
3. Run the **Daily video fetch** workflow once (Actions tab → Run workflow). The site then lives at `https://<owner>.github.io/<repo>/`: the dashboard at `/` and the library at `/library/videos.json`.
4. Repo → Watch → set notifications to **Ignore** (each usage batch is an issue and would otherwise e-mail you).

## Admin dashboard (encrypted)

`docs/index.html` is only a login box. The dashboard code (`app.enc.json`) and its data (`insights.enc.json`) are AES-256-GCM encrypted; your browser decrypts them after you enter the username and password. The key is derived with PBKDF2-SHA256 (600,000 rounds) and split with HKDF; the password is never stored or sent anywhere. It shows every channel being watched (videos, average length, latest upload, opens) plus daily opens, mode split, length mix, top videos and recent activity.

Credentials were generated once by `node tools/gen-admin.mjs` (random username and 28-character password, printed once). Rotating them (`--force`) invalidates the old ones. After editing `dashboard/app.html`, run `node tools/build-dashboard.mjs` and commit `docs/app.enc.json`.

Honest limits: GitHub Pages has no server-side login, so the encrypted files are public and the password's strength is the only lock. The generated password is far beyond brute-force range, but if it is lost nothing can recover the data.

## Usage insights (encrypted end to end)

The app sends anonymous events (time, opened/shown/skipped, mode, video id, random install id), sealed on the phone with AES-256-GCM and an RSA-3072 public key (`web/keys.js`), as a GitHub issue titled `e1` whose body is ciphertext. `insights.yml` decrypts them with the private key held as a GitHub secret, updates the encrypted dashboard data and closes the issues. Setup:

1. Add repository secrets (Settings → Secrets and variables → Actions): `DATA_KEY` = contents of `secrets/k_data.hex`, `INSIGHTS_PRIVATE_KEY` = contents of `secrets/insights-private.pem`. Then store the `secrets/` folder somewhere safe (it is git-ignored) and keep it off shared drives.
2. Create a **fine-grained personal access token** limited to this one repo with only **Issues: Read and write**, and put it in `android/ingest.properties` as `ingestToken=...` (git-ignored). Rebuild the APK; without it stats stay off. Tokens expire (max 1 year), so rebuild when it does.
3. Only issues created by the repo owner are accepted (change with the `INGEST_USER` repo variable).

Because the token ships inside the APK it can be extracted, so it is scoped to issue creation on this one repo; the worst case is junk or forged events. Users can turn stats off from the app footer. Update Play Console's Data safety form (app interactions, collected, encrypted in transit, not shared) and keep the privacy policy page in sync.

## Try the web version

```powershell
cd web
npx http-server -p 8080
```

## Build the APK

Needs JDK 17+ and the Android SDK (API 36).

```powershell
cd android
.\gradlew.bat assembleRelease bundleRelease
```

Output: `android/app/build/outputs/apk/release/app-release.apk` and `.../bundle/release/app-release.aab`. Every build bundles the current `web/` folder, so run the fetcher first if you want a fresh list inside the APK.

Release signing reads `android/keystore.properties` and `android/lunchtube-release.jks`. Both stay out of git. **Back them up**: Google Play needs the same upload key for every future update.

Before each Play upload, bump `versionCode` and `versionName` in `android/app/build.gradle`.

## Notes

- The channels were picked because they regularly post 15+ minute scene compilations. Many channels re-upload film clips; prefer channels you are comfortable with and edit `channels.json` as you like.
- Privacy policy for Play: copy `release/privacy/lunchtubetamil.html` to the `Sudumann/Downloads` repo under `privacy/` so it is served at `https://sudumann.github.io/Downloads/privacy/lunchtubetamil.html` (the URL the app links to).
