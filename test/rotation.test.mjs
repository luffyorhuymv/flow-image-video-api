// Rotation + rate-cap + circuit-breaker tests.
// Unit tests run against a temp sqlite DB; integration tests boot the real
// server with fake-gflow (no Google credits spent).
//   node test/rotation.test.mjs
import { spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import assert from 'assert';
import { fileURLToPath } from 'url';

import { createDb } from '../server/db.js';
import {
  PER_ACCOUNT_DAILY_CAP,
  PER_ACCOUNT_HOURLY_CAP,
  TOTAL_DAILY_CAP,
  TOTAL_HOURLY_CAP,
  countRecentJobs,
  explainWait,
  getAccountState,
  isBlocked,
  isMediaBound,
  markBlocked,
  pacingWaitMs,
  pickProfile,
  recordSubmission,
  recordSuccess,
  resolveExecutionAssignment
} from '../server/rotation.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-test-'));
let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed++;
    console.error(`FAIL  ${name}: ${error.message}`);
  }
}

function freshDb() {
  return createDb(path.join(tmp, `db-${crypto.randomUUID()}.sqlite`));
}

function insertJob(db, { profile = null, type = 'image-t2i', createdAt = null, status = 'success' }) {
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO jobs (id, workspace_id, run_id, scene_id, type, status, payload_json, out_dir, created_at)
    VALUES (?, NULL, NULL, NULL, ?, ?, ?, ?, ?)
  `).run(id, type, status, JSON.stringify(profile ? { profile } : {}), tmp, createdAt || new Date().toISOString());
  return id;
}

const PROFILES = [
  { name: 'acc_a', cookies_present: true, google_account: 'a@x.com' },
  { name: 'acc_b', cookies_present: true, google_account: 'b@x.com' },
  { name: 'acc_c', cookies_present: false } // no session — must never be picked
];

console.log('unit: pickProfile / caps / blocking');

test('picks a healthy account, never one without session', () => {
  const db = freshDb();
  const picked = pickProfile(db, PROFILES);
  assert.ok(['acc_a', 'acc_b'].includes(picked), `unexpected pick ${picked}`);
});

test('least-loaded account wins', () => {
  const db = freshDb();
  for (let i = 0; i < 5; i++) insertJob(db, { profile: 'acc_a' });
  assert.strictEqual(pickProfile(db, PROFILES), 'acc_b');
});

test('per-account cap excludes saturated account', () => {
  const db = freshDb();
  for (let i = 0; i < PER_ACCOUNT_HOURLY_CAP; i++) insertJob(db, { profile: 'acc_a' });
  assert.strictEqual(pickProfile(db, PROFILES), 'acc_b');
});

test('all accounts at cap -> null', () => {
  const db = freshDb();
  for (let i = 0; i < PER_ACCOUNT_HOURLY_CAP; i++) {
    insertJob(db, { profile: 'acc_a' });
    insertJob(db, { profile: 'acc_b' });
  }
  assert.strictEqual(pickProfile(db, PROFILES), null);
});

test('total cap -> null even with individual headroom', () => {
  const db = freshDb();
  for (let i = 0; i < TOTAL_HOURLY_CAP; i++) insertJob(db, { profile: i % 2 ? 'acc_a' : 'acc_b' });
  // TOTAL(40) >= per-account(20)*2 means accounts saturate first; craft uneven history instead
  const db2 = freshDb();
  for (let i = 0; i < TOTAL_HOURLY_CAP; i++) insertJob(db2, { profile: 'acc_a', type: 'video-upscale' });
  // video-upscale is media-bound type but still counts toward totals
  assert.strictEqual(pickProfile(db2, [{ name: 'solo', cookies_present: true }]), null);
});

test('blocked account skipped; block expires', () => {
  const db = freshDb();
  markBlocked(db, 'acc_a', 'test');
  assert.ok(isBlocked(db, 'acc_a'));
  assert.strictEqual(pickProfile(db, PROFILES), 'acc_b');
  // expire the block by rewriting the past
  db.prepare('UPDATE account_state SET blocked_until = ? WHERE profile = ?')
    .run(new Date(Date.now() - 1000).toISOString(), 'acc_a');
  assert.ok(!isBlocked(db, 'acc_a'));
});

test('all blocked -> null', () => {
  const db = freshDb();
  markBlocked(db, 'acc_a', 'x');
  markBlocked(db, 'acc_b', 'x');
  assert.strictEqual(pickProfile(db, PROFILES), null);
});

test('local jobs do not count toward caps', () => {
  const db = freshDb();
  for (let i = 0; i < PER_ACCOUNT_HOURLY_CAP + 5; i++) insertJob(db, { profile: 'acc_a', type: 'video-assemble' });
  assert.strictEqual(countRecentJobs(db, 'acc_a'), 0);
});

test('jobs older than 1h do not count', () => {
  const db = freshDb();
  insertJob(db, { profile: 'acc_a', createdAt: new Date(Date.now() - 3700 * 1000).toISOString() });
  assert.strictEqual(countRecentJobs(db, 'acc_a'), 0);
});

console.log('unit: media binding');

test('isMediaBound detection', () => {
  const uuid = crypto.randomUUID();
  assert.ok(isMediaBound({ mediaId: uuid }));
  assert.ok(isMediaBound({ refs: [uuid] }));
  assert.ok(isMediaBound({ initialFrame: uuid }));
  assert.ok(isMediaBound({ endFrame: uuid }));
  assert.ok(isMediaBound({ source: uuid }));
  assert.ok(!isMediaBound({ refs: ['D:\\media\\file.png'] }));
  assert.ok(!isMediaBound({ initialFrame: '/tmp/frame.png' }));
  assert.ok(!isMediaBound({ prompt: 'hello' }));
  assert.ok(!isMediaBound(null));
});

console.log('unit: resolveExecutionAssignment');

test('fresh generation rotates and re-resolves project', () => {
  const db = freshDb();
  db.prepare("INSERT INTO workspaces (id, name, description, default_settings_json, created_at, updated_at) VALUES ('w1', 'WS', '', '{}', ?, ?)")
    .run(new Date().toISOString(), new Date().toISOString());
  db.prepare("INSERT INTO workspace_flow_projects (workspace_id, profile, flow_project_id, created_at, updated_at) VALUES ('w1', 'acc_b', 'proj-b', ?, ?)")
    .run(new Date().toISOString(), new Date().toISOString());
  for (let i = 0; i < 3; i++) insertJob(db, { profile: 'acc_a' });
  const job = { type: 'image-t2i', workspace_id: 'w1', payload_json: JSON.stringify({ prompt: 'x', profile: 'acc_a', project: 'proj-a' }) };
  const assignment = resolveExecutionAssignment(db, job, PROFILES);
  assert.strictEqual(assignment.profile, 'acc_b', 'should rotate to least-loaded');
  assert.strictEqual(assignment.project, 'proj-b', 'project must belong to the assigned account');
});

test('media-bound job pins owning account even if loaded', () => {
  const db = freshDb();
  const uuid = crypto.randomUUID();
  const job = { type: 'video-upscale', workspace_id: null, payload_json: JSON.stringify({ mediaId: uuid, profile: 'acc_a' }) };
  const assignment = resolveExecutionAssignment(db, job, PROFILES);
  assert.strictEqual(assignment.profile, 'acc_a');
});

test('media-bound job waits when owner blocked', () => {
  const db = freshDb();
  markBlocked(db, 'acc_a', 'x');
  const job = { type: 'video-upscale', workspace_id: null, payload_json: JSON.stringify({ mediaId: crypto.randomUUID(), profile: 'acc_a' }) };
  assert.strictEqual(resolveExecutionAssignment(db, job, PROFILES), null);
});

test('local job passes through', () => {
  const db = freshDb();
  const job = { type: 'video-assemble', workspace_id: null, payload_json: '{}' };
  assert.deepStrictEqual(resolveExecutionAssignment(db, job, PROFILES), { passthrough: true });
});

test('no healthy account -> null (job waits)', () => {
  const db = freshDb();
  markBlocked(db, 'acc_a', 'x');
  markBlocked(db, 'acc_b', 'x');
  const job = { type: 'image-t2i', workspace_id: null, payload_json: JSON.stringify({ prompt: 'x' }) };
  assert.strictEqual(resolveExecutionAssignment(db, job, PROFILES), null);
});

console.log('unit: pacing / daily caps / escalation');

test('recordSubmission paces submitting account longest; global gap covers all', () => {
  const db = freshDb();
  recordSubmission(db, 'acc_a');
  assert.ok(pacingWaitMs(db, 'acc_a') > 0, 'acc_a should be paced');
  // Global pacing deliberately covers every account right after a submission —
  // back-to-back submits across different accounts are still a burst.
  assert.ok(pacingWaitMs(db, 'acc_b') > 0, 'global gap applies to acc_b too');
  assert.ok(pacingWaitMs(db, 'acc_a') >= pacingWaitMs(db, 'acc_b'), 'account pace outlasts global pace');
  assert.strictEqual(pickProfile(db, PROFILES), null, 'nothing is eligible inside the global gap');
  // Once the global gap expires, acc_b becomes pickable while acc_a stays paced.
  const past = new Date(Date.now() - 1000).toISOString();
  db.prepare("UPDATE account_state SET next_ok_at = ? WHERE profile = '__global__'").run(past);
  assert.strictEqual(pickProfile(db, PROFILES), 'acc_b', 'rotation must pick the unpaced account');
});

test('paced account becomes eligible after its next_ok_at passes', () => {
  const db = freshDb();
  recordSubmission(db, 'acc_a');
  // force expiry of both account and global pacing windows
  const past = new Date(Date.now() - 1000).toISOString();
  db.prepare('UPDATE account_state SET next_ok_at = ?').run(past);
  assert.strictEqual(pacingWaitMs(db, 'acc_a'), 0);
  assert.strictEqual(pickProfile(db, PROFILES), 'acc_a');
});

test('all accounts paced -> pickProfile null, explainWait mentions pacing', () => {
  const db = freshDb();
  recordSubmission(db, 'acc_a');
  recordSubmission(db, 'acc_b');
  assert.strictEqual(pickProfile(db, PROFILES), null);
  const reason = explainWait(db, PROFILES);
  assert.ok(/pacing/i.test(reason || ''), `expected pacing reason, got: ${reason}`);
});

test('per-account daily cap excludes saturated account', () => {
  const db = freshDb();
  // Spread over the day (10 min apart) so hourly caps stay quiet and only the
  // daily cap binds.
  for (let i = 0; i < PER_ACCOUNT_DAILY_CAP; i++) {
    insertJob(db, { profile: 'acc_a', createdAt: new Date(Date.now() - i * 600 * 1000).toISOString() });
  }
  assert.strictEqual(pickProfile(db, PROFILES), 'acc_b');
});

test('total daily cap blocks everything', () => {
  const db = freshDb();
  for (let i = 0; i < TOTAL_DAILY_CAP; i++) {
    insertJob(db, { profile: i % 2 ? 'acc_a' : 'acc_b', createdAt: new Date(Date.now() - i * 420 * 1000).toISOString() });
  }
  assert.strictEqual(pickProfile(db, PROFILES), null);
  assert.ok(/daily total cap/i.test(explainWait(db, PROFILES) || ''));
});

test('circuit breaker escalates 6h -> 12h -> 24h and resets on success', () => {
  const db = freshDb();
  const t1 = Date.parse(markBlocked(db, 'acc_a')) - Date.now();
  assert.ok(t1 > 5.9 * 3600e3 && t1 < 6.1 * 3600e3, `first block ~6h, got ${t1 / 3600e3}h`);
  const t2 = Date.parse(markBlocked(db, 'acc_a')) - Date.now();
  assert.ok(t2 > 11.9 * 3600e3 && t2 < 12.1 * 3600e3, `second block ~12h, got ${t2 / 3600e3}h`);
  const t3 = Date.parse(markBlocked(db, 'acc_a')) - Date.now();
  assert.ok(t3 > 23.9 * 3600e3, `third block ~24h, got ${t3 / 3600e3}h`);
  const t4 = Date.parse(markBlocked(db, 'acc_a')) - Date.now();
  assert.ok(t4 > 23.9 * 3600e3 && t4 < 24.2 * 3600e3, 'fourth block capped at 24h');
  recordSuccess(db, 'acc_a');
  assert.strictEqual(getAccountState(db, 'acc_a').block_count, 0);
});

test('explainWait reports all-blocked with retry estimate', () => {
  const db = freshDb();
  markBlocked(db, 'acc_a');
  markBlocked(db, 'acc_b');
  const reason = explainWait(db, PROFILES);
  assert.ok(/paused/.test(reason || '') && /~\d+m/.test(reason || ''), `got: ${reason}`);
});

// ---------- integration: real server + fake-gflow ----------
async function integration() {
  
console.log('integration: server boot with fake-gflow');

  const port = 8893;
  const token = 'test-token-' + crypto.randomBytes(8).toString('hex');
  const serverTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rotation-server-'));
  const env = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(port),
    FLOW_UI_TOKEN: token,
    GFLOW_EXE: process.execPath, // node itself runs the fake script
    GFLOW_FAKE_SCRIPT: path.join(ROOT, 'test', 'fake-gflow.cjs'),
    GFLOW_FAKE_PROFILES: 'acc_a,acc_b',
    GFLOW_REQUEUE_DELAY_MS: '800',
    // Keep pacing nonzero (still exercised) but short enough for test timings.
    GFLOW_PACE_ACCOUNT_MS: '200',
    GFLOW_PACE_ACCOUNT_JITTER_MS: '100',
    GFLOW_PACE_GLOBAL_MS: '50',
    GFLOW_PACE_GLOBAL_JITTER_MS: '50',
    GFLOW_UI_OUTPUT_ROOT: path.join(serverTmp, 'out'),
    GFLOW_UI_STUDIO_ROOT: path.join(serverTmp, 'studio'),
    GFLOW_UI_DB: path.join(serverTmp, 'studio.db')
  };

  const child = spawn(process.execPath, [path.join(ROOT, 'gflow_ui_server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });

  async function api(method, urlPath, body = null) {
    const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  async function waitServer() {
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`, { headers: { Authorization: `Bearer ${token}` } });
        if (res.ok) return true;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    assert.ok(await waitServer(), 'server did not start. log: ' + serverLog.slice(-500));

    // workspace
    const ws = await api('POST', '/api/workspaces', { name: 'rot-test' });
    assert.strictEqual(ws.status, 201, JSON.stringify(ws.body));
    const workspaceId = ws.body.workspace.id;

    // profiles endpoint carries rotation state
    const prof = await api('GET', '/api/profiles');
    assert.strictEqual(prof.status, 200);
    assert.ok(prof.body.rotation.per_account_hourly_cap > 0, 'rotation caps exposed');
    const pa = prof.body.profiles.find((x) => x.name === 'acc_a');
    assert.ok(pa && pa.rotation && typeof pa.rotation.recent_hourly_jobs === 'number', 'per-profile rotation state');

    // submit generation WITHOUT a profile hint — rotation must assign one
    const run = await api('POST', '/api/runs', {
      workspaceId,
      kind: 'generation',
      settings: {},
      input: { mode: 'image-t2i', prompt: 'test dragon', model: 'nano2', aspect: '16:9', count: 1 }
    });
    assert.strictEqual(run.status, 201, JSON.stringify(run.body));
    const runId = run.body.run.id;

    // wait for the job to finish
    let finalRun = null;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const poll = await api('GET', `/api/runs/${runId}`);
      finalRun = poll.body.run;
      if (['success', 'partial', 'failed'].includes(finalRun.status)) break;
    }
    assert.ok(['success', 'partial'].includes(finalRun.status), `run status ${finalRun.status}`);
    const jobPayloadProfile = finalRun.jobs?.[0]?.payload?.profile;
    assert.ok(['acc_a', 'acc_b'].includes(jobPayloadProfile), `rotation assigned profile, got ${jobPayloadProfile}`);
    console.log(`  ok  rotation assigned profile ${jobPayloadProfile} and run succeeded`);

    // unblock endpoint exists and responds
    const unb = await api('POST', `/api/profiles/acc_a/unblock`);
    assert.strictEqual(unb.status, 200);
    console.log('  ok  unblock endpoint');
  } catch (error) {
    failed++;
    console.error('FAIL integration:', error.message);
    console.error('server log tail:', serverLog.slice(-800));
  } finally {
    child.kill();
  }

  // --- second boot: unusual-activity circuit breaker ---
  console.log('integration: UNUSUAL_ACTIVITY circuit breaker');
  const env2 = { ...env, PORT: '8894', GFLOW_FAKE_FAIL_UNUSUAL: '1', GFLOW_FAKE_PROFILES: 'solo_acc' };
  env2.GFLOW_UI_OUTPUT_ROOT = path.join(serverTmp, 'out2');
  env2.GFLOW_UI_STUDIO_ROOT = path.join(serverTmp, 'studio2');
  env2.GFLOW_UI_DB = path.join(serverTmp, 'studio2.db');
  const child2 = spawn(process.execPath, [path.join(ROOT, 'gflow_ui_server.js')], { env: env2, stdio: ['ignore', 'pipe', 'pipe'] });
  let log2 = '';
  child2.stdout.on('data', (d) => { log2 += d; });
  child2.stderr.on('data', (d) => { log2 += d; });

  async function api2(method, urlPath, body = null) {
    const res = await fetch(`http://127.0.0.1:8894${urlPath}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  try {
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetch('http://127.0.0.1:8894/api/health', { headers: { Authorization: `Bearer ${token}` } });
        if (res.ok) break;
      } catch {}
      await sleep(200);
    }
    const ws = await api2('POST', '/api/workspaces', { name: 'cb-test' });
    const workspaceId = ws.body.workspace.id;

    // job 1: runs on solo_acc, fails with UNUSUAL_ACTIVITY -> account blocked
    const run1 = await api2('POST', '/api/runs', {
      workspaceId, kind: 'generation', settings: {},
      input: { mode: 'image-t2i', prompt: 'x', model: 'nano2', aspect: '16:9', count: 1 }
    });
    const runId1 = run1.body.run.id;
    let run1Final = null;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      run1Final = (await api2('GET', `/api/runs/${runId1}`)).body.run;
      if (['success', 'partial', 'failed', 'timeout'].includes(run1Final.status)) break;
    }
    assert.strictEqual(run1Final.status, 'failed', `expected failure, got ${run1Final.status}`);
    assert.ok(/paused until/.test(run1Final.jobs[0].error || ''), `error should mention pause, got: ${run1Final.jobs[0].error}`);
    console.log('  ok  unusual-activity failure pauses the account');

    // profiles endpoint shows the block
    const prof = await api2('GET', '/api/profiles');
    const solo = prof.body.profiles.find((x) => x.name === 'solo_acc');
    assert.ok(solo.rotation.blocked_until, 'profile must show blocked_until');
    console.log('  ok  /api/profiles exposes blocked state');

    // job 2: only account is blocked -> must stay queued, never execute
    const run2 = await api2('POST', '/api/runs', {
      workspaceId, kind: 'generation', settings: {},
      input: { mode: 'image-t2i', prompt: 'y', model: 'nano2', aspect: '16:9', count: 1 }
    });
    await sleep(2500);
    const run2Poll = (await api2('GET', `/api/runs/${run2.body.run.id}`)).body.run;
    assert.ok(['queued'].includes(run2Poll.status), `run2 must stay queued while account blocked, got ${run2Poll.status}`);
    console.log('  ok  job waits instead of hammering a blocked account');

    // unblock -> job should proceed (and fail again, but that proves it ran)
    await api2('POST', '/api/profiles/solo_acc/unblock');
    let ran = false;
    for (let i = 0; i < 30; i++) {
      await sleep(400);
      const poll = (await api2('GET', `/api/runs/${run2.body.run.id}`)).body.run;
      if (['failed', 'success', 'partial', 'timeout'].includes(poll.status)) { ran = true; break; }
    }
    assert.ok(ran, 'after unblock the queued job should execute');
    console.log('  ok  manual unblock resumes processing');
  } catch (error) {
    failed++;
    console.error('FAIL circuit-breaker integration:', error.message);
    console.error('server log tail:', log2.slice(-800));
  } finally {
    child2.kill();
  }
}

await integration();
// Best-effort cleanup: sqlite WAL handles and child processes may still hold
// files on Windows — a leftover temp dir is harmless.
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
