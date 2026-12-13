// Where the app fetches the daily-updated video list from. The GitHub Action in
// .github/workflows/daily-fetch.yml refreshes it every day and publishes it on GitHub Pages
// (HTTPS only). If it cannot be reached the app falls back to the last copy it saved,
// then to the list bundled inside the APK.
window.LUNCHTUBE_CONFIG = {
  dataUrl: 'https://thomasjunior-codes.github.io/LunchTubeTamil/library/videos.json',
  minMinutes: 15,
  version: 2,
  // anonymous usage stats go (encrypted) to this repository; the write-only token is added at build time
  ingest: { repo: 'thomasjunior-codes/LunchTubeTamil' },
};
