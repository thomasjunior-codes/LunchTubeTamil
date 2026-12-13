#!/usr/bin/env node
// Encrypts dashboard/app.html into docs/app.enc.json with the "app" key from
// ./secrets/k_app.hex (created by gen-admin.mjs). Run it after editing the dashboard UI.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seal } from './lib/crypto.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const key = Buffer.from((await readFile(join(ROOT, 'secrets', 'k_app.hex'), 'utf8')).trim(), 'hex');
const html = await readFile(join(ROOT, 'dashboard', 'app.html'));
await writeFile(join(ROOT, 'docs', 'app.enc.json'), JSON.stringify(seal(key, html)) + '\n');
console.log(`docs/app.enc.json written (${html.length} bytes of dashboard code, encrypted).`);
