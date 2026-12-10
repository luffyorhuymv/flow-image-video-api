import { spawn } from 'child_process';
import net from 'net';
import fs from 'fs';
import path from 'path';
import WebSocket from 'ws';

export function findChromeBinary() {
  const candidates = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || '';
    candidates.push(
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      local ? path.join(local, 'Google\\Chrome\\Application\\chrome.exe') : null
    );
  } else {
    candidates.push('/opt/google/chrome/chrome', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable');
  }
  for (const candidate of candidates.filter(Boolean)) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitForDevtools(port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return await response.json();
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`Chrome DevTools endpoint did not come up on port ${port} within ${timeoutMs}ms`);
}

function inContainer() {
  return process.env.GFLOW_CHROME_NO_SANDBOX === '1' || fs.existsSync('/.dockerenv');
}

export async function launchChrome({ userDataDir, headless = true, extraArgs = [], display = null }) {
  const binary = findChromeBinary();
  if (!binary) throw new Error('Google Chrome binary not found. Install google-chrome-stable.');
  const port = await getFreePort();
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    // chrome's sandbox cannot initialize inside most containers
    ...(inContainer() ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ...(headless ? ['--headless'] : []),
    ...extraArgs,
    'about:blank'
  ];
  const env = { ...process.env };
  if (display) env.DISPLAY = display;
  const child = spawn(binary, args, { env, stdio: 'ignore', windowsHide: true });
  try {
    const version = await waitForDevtools(port);
    return { child, port, browserWsUrl: version.webSocketDebuggerUrl };
  } catch (error) {
    child.kill();
    throw error;
  }
}

export class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.on('message', (data) => this._onMessage(data));
  }

  static connect(wsUrl, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { maxPayload: 256 * 1024 * 1024 });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error('CDP websocket connect timed out'));
      }, timeoutMs);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve(new Cdp(ws));
      });
      ws.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  _onMessage(data) {
    let message;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(`${message.error.message || 'CDP error'} (${message.error.code})`));
      else resolve(message.result || {});
      return;
    }
    if (message.method) {
      const handlers = this.listeners.get(message.method);
      if (handlers) for (const handler of handlers) handler(message.params || {}, message.sessionId);
    }
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30000) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, handler) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(handler);
  }

  close() {
    try { this.ws.close(); } catch {}
  }
}

export async function openPage(cdp, url = 'about:blank') {
  const { targetId } = await cdp.send('Target.createTarget', { url });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  return sessionId;
}

const COOKIE_KEEP_FIELDS = ['name', 'value', 'domain', 'path', 'expires', 'httpOnly', 'secure', 'sameSite'];

export function sanitizeCookie(cookie) {
  const out = {};
  for (const field of COOKIE_KEEP_FIELDS) {
    if (cookie[field] !== undefined && cookie[field] !== null) out[field] = cookie[field];
  }
  if (out.expires !== undefined && Number(out.expires) <= 0) delete out.expires;
  if (out.sameSite && !['Strict', 'Lax', 'None'].includes(out.sameSite)) delete out.sameSite;
  return out;
}

export async function getAllCookies(cdp, sessionId) {
  await cdp.send('Network.enable', {}, sessionId);
  const result = await cdp.send('Network.getAllCookies', {}, sessionId);
  return result.cookies || [];
}

export async function setCookies(cdp, sessionId, cookies) {
  await cdp.send('Network.enable', {}, sessionId);
  const clean = cookies.map(sanitizeCookie).filter((cookie) => cookie.name && cookie.value !== undefined);
  if (!clean.length) return { successCount: 0 };
  await cdp.send('Network.setCookies', { cookies: clean }, sessionId, 60000);
  return { successCount: clean.length };
}

export async function navigateAndGetUrl(cdp, sessionId, url, waitMs = 6000) {
  await cdp.send('Page.enable', {}, sessionId);
  await cdp.send('Page.navigate', { url }, sessionId);
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  const result = await cdp.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true }, sessionId);
  return result?.result?.value || '';
}
