import { spawn, spawnSync } from 'child_process';

// Per-job environment: per-account proxy pinning and headed browser mode.
//
// Proxy: gflow reads GFLOW_CLI_BROWSER_PROXY for browser traffic and HTTPS_PROXY
// for its own direct HTTP — both must point at the same proxy or the IP mismatch
// is itself a bot signal. The proxy must use IP-whitelist auth: gflow measured
// that credential-authenticated proxies prevent Flow pages from loading.
//
// Headed: headless Chrome is a strong bot signal (gflow's own remediation for
// UNUSUAL_ACTIVITY says "retry with --browser-visibility headed"). On Linux we
// run generation browsers inside a dedicated Xvfb display so they are truly
// headed without needing a physical monitor.

const HEADED_DISPLAY = process.env.GFLOW_HEADED_DISPLAY || ':98';
// Default on when the machine can support it; GFLOW_HEADED=0 opts out.
const HEADED_REQUESTED = process.env.GFLOW_HEADED !== '0';

let xvfbChild = null;
let headedReady = false;

export function headedModeActive() {
  return HEADED_REQUESTED && headedReady;
}

export function setupHeadedDisplay() {
  if (!HEADED_REQUESTED || process.platform !== 'linux') return;
  if (spawnSync('which', ['Xvfb'], { stdio: 'ignore' }).status !== 0) return;
  try {
    xvfbChild = spawn('Xvfb', [HEADED_DISPLAY, '-screen', '0', '1920x1080x24'], { stdio: 'ignore' });
    xvfbChild.on('error', () => {});
    xvfbChild.unref();
    headedReady = true;
  } catch {}
}

export function getProfileProxy(db, profile) {
  if (!profile) return '';
  return db.prepare('SELECT proxy FROM profile_settings WHERE profile = ?').get(profile)?.proxy || '';
}

export function setProfileProxy(db, profile, proxy) {
  db.prepare(`
    INSERT INTO profile_settings (profile, proxy, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(profile) DO UPDATE SET proxy = excluded.proxy, updated_at = excluded.updated_at
  `).run(profile, proxy, new Date().toISOString());
}

export function validateProxyString(value) {
  if (value === '') return { ok: true }; // clearing is always allowed
  if (!/^(https?|socks5):\/\/[^\s/:@]+:\d{2,5}\/?$/.test(value)) {
    return { ok: false, error: 'Proxy must look like http://host:port or socks5://host:port — no credentials (password-authenticated proxies cannot load Flow).' };
  }
  return { ok: true };
}

// Builds the environment overrides for one generation job.
export function jobEnv(db, profile) {
  const env = {};
  const proxy = getProfileProxy(db, profile);
  if (proxy) {
    env.GFLOW_CLI_BROWSER_PROXY = proxy;
    env.HTTPS_PROXY = proxy;
  }
  if (headedModeActive()) {
    env.GFLOW_CLI_BROWSER_VISIBILITY = 'headed';
    env.DISPLAY = HEADED_DISPLAY;
  }
  return env;
}
