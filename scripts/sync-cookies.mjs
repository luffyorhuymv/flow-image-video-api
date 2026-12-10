#!/usr/bin/env node
// Extracts decrypted Google cookies from a local gflow chrome profile via CDP
// and pushes them to a remote gFlow Studio server for import.
//
// Usage:
//   node scripts/sync-cookies.mjs --profile <name> --to http://100.86.112.125:8789 [--token <token>]
//
// The token falls back to FLOW_UI_TOKEN env or the local ui-token.txt file.
// Run this while gflow is idle — only one Chrome instance may use a profile.

import fs from 'fs';
import path from 'path';
import { launchChrome, Cdp, openPage, getAllCookies } from '../server/cdp.js';
import { resolveProfileDir } from '../server/cookie-sync.js';

function argValue(name) {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return null;
  return process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--') ? process.argv[idx + 1] : null;
}

function readTokenFile() {
  const local = process.env.LOCALAPPDATA;
  if (!local) return '';
  try {
    return fs.readFileSync(path.join(local, 'gflow-studio-ui', 'ui-token.txt'), 'utf8').trim();
  } catch {
    return '';
  }
}

const profile = argValue('--profile');
const targetProfile = argValue('--as') || profile;
const target = (argValue('--to') || '').replace(/\/+$/, '');
const token = argValue('--token') || process.env.FLOW_UI_TOKEN || readTokenFile();

if (!profile || !target) {
  console.error('Usage: node scripts/sync-cookies.mjs --profile <name> --to http://<server>:8789 [--token <token>]');
  process.exit(1);
}
if (!token) {
  console.error('No token found. Pass --token, set FLOW_UI_TOKEN, or create ui-token.txt.');
  process.exit(1);
}

console.log(`Extracting cookies from profile "${profile}"…`);
const profileDir = await resolveProfileDir(profile);
if (!fs.existsSync(profileDir)) {
  console.error(`Profile directory not found: ${profileDir}`);
  process.exit(1);
}

let cookies = [];
const chrome = await launchChrome({ userDataDir: profileDir, headless: true });
try {
  const cdp = await Cdp.connect(chrome.browserWsUrl);
  try {
    const sessionId = await openPage(cdp, 'about:blank');
    const all = await getAllCookies(cdp, sessionId);
    cookies = all.filter((cookie) => /google/i.test(cookie.domain || ''));
    console.log(`Got ${all.length} cookies total, ${cookies.length} on Google domains.`);
  } finally {
    cdp.close();
  }
} finally {
  try { chrome.child.kill(); } catch {}
}

if (!cookies.length) {
  console.error('No Google cookies found — is this profile signed in?');
  process.exit(1);
}

console.log(`Posting to ${target}/api/profiles/${targetProfile}/import-cookies …`);
const response = await fetch(`${target}/api/profiles/${encodeURIComponent(targetProfile)}/import-cookies`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`
  },
  body: JSON.stringify({ cookies })
});
const data = await response.json().catch(() => null);
if (!response.ok) {
  console.error(`Import failed (${response.status}): ${data?.error?.message || response.statusText}`);
  process.exit(1);
}
console.log(`Injected: ${data.injected}, verified: ${data.verified}${data.accountEmail ? `, account: ${data.accountEmail}` : ''}`);
if (!data.verified) {
  console.log('Warning: server could not verify the session. Google may have rejected the transplanted cookies — fall back to web-based remote login.');
}
