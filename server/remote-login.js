import { spawn, spawnSync } from 'child_process';
import { childEnv, parseJson, runGflow, GFLOW_EXE } from './gflow.js';

const SESSION_TIMEOUT_MS = 10 * 60 * 1000;
const VERIFY_POLL_MS = 8000;
const DISPLAY = process.env.GFLOW_REMOTE_DISPLAY || ':99';
const VNC_PORT = Number(process.env.GFLOW_REMOTE_VNC_PORT || 5900);

function binaryExists(name) {
  const result = spawnSync('which', [name], { stdio: 'ignore' });
  return result.status === 0;
}

export function remoteLoginSupported() {
  if (process.platform !== 'linux') {
    return { ok: false, reason: 'Remote login requires Linux with Xvfb and x11vnc. On this machine, use the regular login button instead — Chrome opens locally.' };
  }
  const missing = [];
  if (!binaryExists('Xvfb')) missing.push('xvfb');
  if (!binaryExists('x11vnc')) missing.push('x11vnc');
  if (missing.length) {
    return { ok: false, reason: `Missing packages: ${missing.join(', ')}. Install with: sudo apt install ${missing.join(' ')}` };
  }
  return { ok: true };
}

export function createRemoteLoginManager({ db }) {
  let session = null;

  function killChild(child) {
    if (!child || child.killed) return;
    try { child.kill('SIGTERM'); } catch {}
  }

  function teardown(state) {
    clearTimeout(session.expireTimer);
    clearInterval(session.pollTimer);
    killChild(session.gflowChild);
    killChild(session.x11vnc);
    killChild(session.xvfb);
    session = {
      state,
      profile: session.profile,
      startedAt: session.startedAt,
      verified: Boolean(session.verified)
    };
  }

  async function authEntry(profile) {
    const result = await runGflow(['auth', 'list', '--json'], 10000);
    const data = parseJson(result.stdout);
    if (!Array.isArray(data)) return null;
    return data.find((item) => item.name === profile) || null;
  }

  async function verifyOnce() {
    if (!session || session.state !== 'ready') return;
    const entry = await authEntry(session.profile);
    if (!entry?.google_account) return;
    // google_account comes from .gflow_account, which gflow only writes after a
    // verified sign-in. cookies_present is useless here: chrome creates the
    // cookie database at first launch, before the user signs in. For re-login
    // of an existing profile the account file predates the session, so also
    // require last_used_at to have moved past the baseline captured at start.
    const baseline = session.baseline;
    const accountChanged = entry.google_account !== baseline?.google_account;
    const useChanged = entry.last_used_at && entry.last_used_at !== baseline?.last_used_at;
    if (!baseline?.google_account || accountChanged || useChanged) {
      session.verified = true;
      teardown('done');
    }
  }

  async function start(profile) {
    if (session && ['starting', 'ready'].includes(session.state)) {
      return { error: 'A remote login session is already active.', status: 409 };
    }
    const support = remoteLoginSupported();
    if (!support.ok) return { error: support.reason, status: 501 };

    const running = db.prepare("SELECT payload_json FROM jobs WHERE status = 'running'").all();
    for (const row of running) {
      const payload = parseJson(row.payload_json) || {};
      if (payload.profile === profile) {
        return { error: `Profile "${profile}" is in use by a running job. Wait for it to finish.`, status: 409 };
      }
    }

    const baseline = await authEntry(profile).catch(() => null);

    const env = { ...childEnv(), DISPLAY };
    // If a display server already exists on DISPLAY, this Xvfb exits immediately — that is fine,
    // x11vnc will validate the display when it connects.
    const xvfb = spawn('Xvfb', [DISPLAY, '-screen', '0', '1920x1080x24'], { stdio: 'ignore', env });
    xvfb.on('error', () => {});

    const x11vnc = spawn('x11vnc', ['-display', DISPLAY, '-forever', '-shared', '-rfbport', String(VNC_PORT), '-nopw', '-localhost', '-quiet'], { stdio: ['ignore', 'ignore', 'pipe'], env });
    let x11vncErr = '';
    x11vnc.stderr.on('data', (chunk) => { x11vncErr += chunk.toString(); });
    x11vnc.on('error', () => {});

    const gflowChild = spawn(GFLOW_EXE, ['auth', 'login', '--profile', profile, '--browser', 'chrome'], { stdio: 'ignore', env });
    gflowChild.on('error', () => {});

    xvfb.unref();
    x11vnc.unref();
    gflowChild.unref();

    session = {
      state: 'ready',
      profile,
      startedAt: new Date().toISOString(),
      verified: false,
      baseline: baseline ? { google_account: baseline.google_account, last_used_at: baseline.last_used_at } : null,
      xvfb,
      x11vnc,
      gflowChild,
      expireTimer: setTimeout(() => teardown('expired'), SESSION_TIMEOUT_MS),
      pollTimer: setInterval(() => { verifyOnce().catch(() => {}); }, VERIFY_POLL_MS)
    };
    return { ok: true };
  }

  function status() {
    if (!session) return { state: 'idle' };
    return {
      state: session.state,
      profile: session.profile,
      startedAt: session.startedAt,
      verified: Boolean(session.verified),
      expiresInSec: session.state === 'ready' ? Math.max(0, Math.round((Date.parse(session.startedAt) + SESSION_TIMEOUT_MS - Date.now()) / 1000)) : 0
    };
  }

  function abort() {
    if (!session) return { ok: true };
    if (['starting', 'ready'].includes(session.state)) teardown('failed');
    session = null;
    return { ok: true };
  }

  function isActive() {
    return Boolean(session && ['starting', 'ready'].includes(session.state));
  }

  return { start, status, abort, isActive, vncPort: VNC_PORT };
}
