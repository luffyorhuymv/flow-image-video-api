import fs from 'fs';
import path from 'path';
import { launchChrome, Cdp, openPage, setCookies, navigateAndGetUrl } from './cdp.js';
import { parseJson, runGflow } from './gflow.js';

// Resolves the gflow profile directory without reimplementing gflow's
// platformdirs logic: existing profiles report profile_dir in `auth list`.
// For a new profile, derive <home>/profile_<name> from any existing profile.
export async function resolveProfileDir(profile) {
  const result = await runGflow(['auth', 'list', '--json'], 10000);
  const data = parseJson(result.stdout);
  if (!Array.isArray(data) || !data.length) {
    if (process.env.GFLOW_CLI_HOME) {
      return path.join(process.env.GFLOW_CLI_HOME, `profile_${profile}`);
    }
    throw new Error('No existing gflow profiles found; cannot locate the gflow home directory. Run gflow auth login once first.');
  }
  const existing = data.find((item) => item.name === profile);
  if (existing?.profile_dir) return existing.profile_dir;
  const home = path.dirname(data[0].profile_dir);
  return path.join(home, `profile_${profile}`);
}

export function profileInUse(db, profile) {
  const running = db.prepare("SELECT payload_json FROM jobs WHERE status = 'running'").all();
  return running.some((row) => (parseJson(row.payload_json) || {}).profile === profile);
}

// Injects already-decrypted cookies into a gflow chrome profile via CDP and
// verifies the session by navigating to accounts.google.com.
export async function importCookies({ profile, cookies, log = () => {} }) {
  const profileDir = await resolveProfileDir(profile);
  fs.mkdirSync(profileDir, { recursive: true });
  log(`profile dir: ${profileDir}`);

  const chrome = await launchChrome({ userDataDir: profileDir, headless: true });
  try {
    const cdp = await Cdp.connect(chrome.browserWsUrl);
    try {
      const sessionId = await openPage(cdp, 'about:blank');
      const { successCount } = await setCookies(cdp, sessionId, cookies);
      log(`injected ${successCount} cookies`);

      const finalUrl = await navigateAndGetUrl(cdp, sessionId, 'https://accounts.google.com/', 7000);
      const signedIn = Boolean(finalUrl) && !/signin|servicelogin|identifier/i.test(finalUrl);

      let accountEmail = null;
      if (signedIn) {
        try {
          const evalResult = await cdp.send('Runtime.evaluate', {
            expression: `(document.body.innerText.match(/[a-zA-Z0-9._%+-]+@gmail\\.com|[a-zA-Z0-9._%+-]+@googlemail\\.com/)||[])[0] || ''`,
            returnByValue: true
          }, sessionId);
          accountEmail = evalResult?.result?.value || null;
        } catch {}
      }
      if (signedIn && accountEmail) {
        try {
          fs.writeFileSync(path.join(profileDir, '.gflow_account'), accountEmail);
        } catch {}
      }
      return { injected: successCount, verified: signedIn, accountEmail, finalUrl: finalUrl || null };
    } finally {
      cdp.close();
    }
  } finally {
    try { chrome.child.kill(); } catch {}
  }
}
