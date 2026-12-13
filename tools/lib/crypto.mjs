// Shared crypto helpers for the admin tools (Node 18+, no packages).
//
// Scheme (the browser side in docs/index.html mirrors it exactly):
//   master = PBKDF2-HMAC-SHA256(utf8(username + "\0" + password), salt, ITER) -> 32 bytes
//   k_app  = HKDF-SHA256(master, salt "lunchtube-v1", info "lunchtube/app/v1")   encrypts the dashboard code
//   k_data = HKDF-SHA256(master, salt "lunchtube-v1", info "lunchtube/data/v1")  encrypts the insights
//   every blob = AES-256-GCM, fresh 12-byte IV, stored as {"v":1,"iv":b64,"ct":b64(ciphertext||tag)}
// Usage events from the app are sealed separately with RSA-OAEP(SHA-256) + AES-256-GCM.
import crypto from 'node:crypto';

export const ITER = 600000;
const HKDF_SALT = Buffer.from('lunchtube-v1');
export const INFO = { app: 'lunchtube/app/v1', data: 'lunchtube/data/v1' };

export const master = (user, pass, salt, iter = ITER) =>
  crypto.pbkdf2Sync(Buffer.from(`${user.trim()}\u0000${pass}`, 'utf8'), salt, iter, 32, 'sha256');

export const subkey = (masterKey, info) => Buffer.from(crypto.hkdfSync('sha256', masterKey, HKDF_SALT, info, 32));

export function seal(key, plaintext) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]);
  return { v: 1, iv: iv.toString('base64'), ct: ct.toString('base64') };
}

export function open(key, env) {
  const iv = Buffer.from(env.iv, 'base64');
  const all = Buffer.from(env.ct, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(all.subarray(all.length - 16));
  return Buffer.concat([d.update(all.subarray(0, all.length - 16)), d.final()]);
}

// events sealed by web/telemetry.js: base64url(JSON{v,k,iv,ct}); k = RSA-OAEP(SHA-256) wrapped AES key
export function openEvents(privatePem, text) {
  const env = JSON.parse(Buffer.from(text.trim(), 'base64url').toString('utf8'));
  if (env.v !== 1) throw new Error('bad envelope version');
  const aes = crypto.privateDecrypt(
    { key: privatePem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(env.k, 'base64'),
  );
  return JSON.parse(open(aes, env).toString('utf8'));
}
