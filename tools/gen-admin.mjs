#!/usr/bin/env node
// One-time setup of the admin dashboard's credentials and keys.
//
//   node tools/gen-admin.mjs            # first time
//   node tools/gen-admin.mjs --force    # rotate everything (old password and old data stop working)
//
// Creates:
//   docs/admin.json            public KDF settings (salt, iterations)   - committed
//   web/keys.js                public key the app seals usage events with - committed
//   secrets/*                  k_app, k_data, insights private key       - NEVER committed
// and prints a random username and password ONCE. The password is not stored anywhere.
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { ITER, INFO, master, subkey } from './lib/crypto.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const force = process.argv.includes('--force');
if (existsSync(join(ROOT, 'docs', 'admin.json')) && !force) {
  console.error('docs/admin.json already exists. Re-running would lock you out of the published data; use --force to rotate on purpose.');
  process.exit(1);
}

const pick = (alphabet, n) => Array.from({ length: n }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
const USER_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789';
const PASS_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%^&*-_=+?';
const user = `lt-${pick(USER_CHARS, 12)}`;
const pass = pick(PASS_CHARS, 28);

const salt = crypto.randomBytes(16);
const m = master(user, pass, salt);
const kApp = subkey(m, INFO.app);
const kData = subkey(m, INFO.data);

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 3072,
  publicKeyEncoding: { type: 'spki', format: 'der' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

await mkdir(join(ROOT, 'secrets'), { recursive: true });
await mkdir(join(ROOT, 'docs'), { recursive: true });
await writeFile(join(ROOT, 'secrets', 'k_app.hex'), kApp.toString('hex') + '\n');
await writeFile(join(ROOT, 'secrets', 'k_data.hex'), kData.toString('hex') + '\n');
await writeFile(join(ROOT, 'secrets', 'insights-private.pem'), privateKey);
await writeFile(join(ROOT, 'docs', 'admin.json'), JSON.stringify({ v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, salt: salt.toString('base64') }, null, 2) + '\n');
await writeFile(join(ROOT, 'web', 'keys.js'), `// Public key: the app seals its anonymous usage events with it; only the private key held by GitHub Actions can open them.\nwindow.LUNCHTUBE_KEYS = { ingestPublicKey: '${publicKey.toString('base64')}' };\n`);

const run = (script) => {
  const r = spawnSync(process.execPath, [join(ROOT, 'tools', script)], { stdio: 'inherit', cwd: ROOT });
  if (r.status !== 0) process.exit(r.status || 1);
};
run('build-dashboard.mjs');
run('process-events.mjs'); // first (empty) insights file, so the dashboard opens with the channel list

console.log(`
================ ADMIN LOGIN (shown once - save it in your password manager) ================
  username : ${user}
  password : ${pass}
==============================================================================================
Files in ./secrets are needed to rebuild the dashboard and to set the GitHub secrets (see README).`);
