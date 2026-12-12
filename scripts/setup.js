#!/usr/bin/env node
// Interactive setup: exchanges a one-time Zoho Self Client code for a refresh token and writes .env.
// Secrets are typed on this computer only; nothing is sent anywhere except Zoho's token endpoint.
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
const origWrite = rl._writeToOutput.bind(rl);
rl._writeToOutput = (s) => { if (!muted) origWrite(s); else if (s.includes('\n')) origWrite('\n'); };
const ask = (q, { secret = false, def = '' } = {}) => new Promise((res) => {
  rl.question(`${q}${def ? ` [${def}]` : ''}: `, (a) => { muted = false; res(a.trim() || def); });
  muted = secret;
});

console.log('\nZoho Books + CRM attachments MCP - setup\n');
if (fs.existsSync(envPath) && (await ask('.env already exists. Overwrite? (yes/no)', { def: 'no' })) !== 'yes') {
  console.log('Left .env untouched.'); process.exit(0);
}
console.log('In https://api-console.zoho.com -> Self Client -> Generate Code, use scope:');
console.log('  ZohoBooks.fullaccess.all,ZohoCRM.modules.ALL,WorkDrive.files.READ,WorkDrive.files.UPDATE   (10 minutes)\n');

const accounts = await ask('Zoho accounts URL', { def: 'https://accounts.zoho.com' });
const clientId = await ask('Client ID');
const clientSecret = await ask('Client Secret (hidden)', { secret: true });
const code = await ask('One-time code (hidden)', { secret: true });

const res = await fetch(`${accounts.replace(/\/$/, '')}/oauth/v2/token`, {
  method: 'POST',
  body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, client_secret: clientSecret, code }),
});
const json = await res.json().catch(() => ({}));
if (!json.refresh_token) {
  console.error(`\nZoho did not return a refresh token: ${json.error || res.status}`);
  console.error('Codes expire after 10 minutes and work once. Generate a new one and run setup again.');
  process.exit(1);
}

const orgId = await ask('Zoho Books organization id', {});
const inbox = await ask('WorkDrive inbox folder id (last part of the folder URL, blank to skip)');
const processed = await ask('Processed folders by year, e.g. 2026:folderId,2027:folderId (blank to skip)');
const lines = [
  `ZOHO_BOOKS_CLIENT_ID="${clientId}"`,
  `ZOHO_BOOKS_CLIENT_SECRET="${clientSecret}"`,
  `ZOHO_BOOKS_REFRESH_TOKEN="${json.refresh_token}"`,
  `ZOHO_BOOKS_ORG_ID="${orgId}"`,
  `ZOHO_ACCOUNTS_BASE_URL="${accounts}"`,
  `ZOHO_API_BASE_URL="${accounts.replace('accounts.', 'www.zohoapis.').replace(/\/$/, '')}"`,
  `ZOHO_WORKDRIVE_REFRESH_TOKEN="${json.refresh_token}"`,
  `ZOHO_WORKDRIVE_INBOX_FOLDER_ID="${inbox}"`,
  `ZOHO_WORKDRIVE_PROCESSED_FOLDERS="${processed}"`,
  '',
];
fs.writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });
console.log(`\nDone. Wrote ${envPath} (owner-only). Never commit or share this file.`);
console.log('Next: add the server to your Claude app (see README step 6) and test with dry_run.');
rl.close();
