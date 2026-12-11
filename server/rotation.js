import { parseJson, runGflow } from './gflow.js';

// Per-account and aggregate rate caps (user-tuned 2026-12-10: ~35 img/hr/account
// triggered PUBLIC_ERROR_UNUSUAL_ACTIVITY_TOO_MUCH_TRAFFIC, so stay well under).
export const PER_ACCOUNT_HOURLY_CAP = Number(process.env.GFLOW_HOURLY_CAP_PER_ACCOUNT || 20);
export const TOTAL_HOURLY_CAP = Number(process.env.GFLOW_HOURLY_CAP_TOTAL || 40);
export const PER_ACCOUNT_DAILY_CAP = Number(process.env.GFLOW_DAILY_CAP_PER_ACCOUNT || 100);
export const TOTAL_DAILY_CAP = Number(process.env.GFLOW_DAILY_CAP_TOTAL || 180);
export const BLOCK_COOLDOWN_MS = Number(process.env.GFLOW_BLOCK_COOLDOWN_MS || 6 * 60 * 60 * 1000);
// Human-like pacing: a minimum randomized gap between consecutive submissions
// on the same account (and a smaller global gap). Hourly caps alone still allow
// bursts — 20 submissions inside one minute — which is the strongest bot signal
// there is. Defaults average ~3.75 min/account and ~1 min globally.
export const PACE_ACCOUNT_MS = Number(process.env.GFLOW_PACE_ACCOUNT_MS || 150 * 1000);
export const PACE_ACCOUNT_JITTER_MS = Number(process.env.GFLOW_PACE_ACCOUNT_JITTER_MS || 150 * 1000);
export const PACE_GLOBAL_MS = Number(process.env.GFLOW_PACE_GLOBAL_MS || 30 * 1000);
export const PACE_GLOBAL_JITTER_MS = Number(process.env.GFLOW_PACE_GLOBAL_JITTER_MS || 60 * 1000);
const PROFILE_CACHE_MS = 60 * 1000;
const REQUEUE_DELAY_MS = Number(process.env.GFLOW_REQUEUE_DELAY_MS || 60 * 1000);
// Escalating circuit breaker: repeated unusual-activity blocks double the
// cooldown (6h -> 12h -> 24h cap). Google extended our block past 24h after a
// hammering session — retrying eagerly on a fixed short cooldown repeats that.
const BLOCK_ESCALATION_MAX_EXPONENT = 2;
const GLOBAL_PACE_KEY = '__global__';

// Job types that never touch a Google account (local ffmpeg work).
const LOCAL_TYPES = new Set(['video-assemble', 'video-captions']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const BLOCK_ERROR_RE = /UNUSUAL_ACTIVITY/i;

let profilesCache = { at: 0, data: null };

export async function listAuthProfiles(force = false) {
  if (!force && profilesCache.data && Date.now() - profilesCache.at < PROFILE_CACHE_MS) return profilesCache.data;
  const result = await runGflow(['auth', 'list', '--json'], 10000);
  const data = parseJson(result.stdout);
  if (Array.isArray(data)) {
    profilesCache = { at: Date.now(), data };
    return data;
  }
  return profilesCache.data || [];
}

export function invalidateProfileCache() {
  profilesCache.at = 0;
}

const LOCAL_TYPE_LIST = [...LOCAL_TYPES].map((t) => `'${t}'`).join(',');

// Counts attempts inside a rolling window, successes and failures alike — a
// blocked request still reached Google's backend. Assignment is persisted at
// execution start, so this measures actual per-account submission rate. Local
// ffmpeg jobs never hit Google and are excluded even though they carry a
// profile hint.
export function countJobsInWindow(db, windowMs, profile = null) {
  const cutoff = new Date(Date.now() - windowMs).toISOString();
  if (profile) {
    return db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE created_at > ? AND type NOT IN (${LOCAL_TYPE_LIST}) AND json_extract(payload_json, '$.profile') = ?`).get(cutoff, profile).n;
  }
  return db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE created_at > ? AND type NOT IN (${LOCAL_TYPE_LIST}) AND json_extract(payload_json, '$.profile') IS NOT NULL`).get(cutoff).n;
}

export function countRecentJobs(db, profile = null) {
  return countJobsInWindow(db, 3600 * 1000, profile);
}

export function countDailyJobs(db, profile = null) {
  return countJobsInWindow(db, 24 * 3600 * 1000, profile);
}

export function getAccountState(db, profile) {
  return db.prepare('SELECT * FROM account_state WHERE profile = ?').get(profile) || null;
}

export function markBlocked(db, profile, reason = '') {
  const previous = getAccountState(db, profile);
  const count = (previous?.block_count || 0) + 1;
  const cooldown = BLOCK_COOLDOWN_MS * 2 ** Math.min(count - 1, BLOCK_ESCALATION_MAX_EXPONENT);
  const until = new Date(Date.now() + cooldown).toISOString();
  db.prepare(`
    INSERT INTO account_state (profile, blocked_until, block_reason, block_count, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(profile) DO UPDATE SET blocked_until = excluded.blocked_until, block_reason = excluded.block_reason, block_count = excluded.block_count, updated_at = excluded.updated_at
  `).run(profile, until, reason.slice(0, 200), count, new Date().toISOString());
  return until;
}

// A successful submission is evidence the account is healthy again — reset the
// escalation ladder so the next isolated block starts back at the base cooldown.
export function recordSuccess(db, profile) {
  if (!profile) return;
  db.prepare(`
    INSERT INTO account_state (profile, block_count, updated_at)
    VALUES (?, 0, ?)
    ON CONFLICT(profile) DO UPDATE SET block_count = 0, updated_at = excluded.updated_at
  `).run(profile, new Date().toISOString());
}

function randomJitter(maxMs) {
  return Math.floor(Math.random() * Math.max(1, maxMs));
}

// Records that a submission is starting right now and computes the earliest
// moment the next one may follow, per account and globally. Persisted so the
// pacing survives server restarts and the jitter draw is stable across checks.
export function recordSubmission(db, profile) {
  const nowIso = new Date().toISOString();
  if (profile) {
    const nextOk = new Date(Date.now() + PACE_ACCOUNT_MS + randomJitter(PACE_ACCOUNT_JITTER_MS)).toISOString();
    db.prepare(`
      INSERT INTO account_state (profile, next_ok_at, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(profile) DO UPDATE SET next_ok_at = excluded.next_ok_at, updated_at = excluded.updated_at
    `).run(profile, nextOk, nowIso);
  }
  const globalNextOk = new Date(Date.now() + PACE_GLOBAL_MS + randomJitter(PACE_GLOBAL_JITTER_MS)).toISOString();
  db.prepare(`
    INSERT INTO account_state (profile, next_ok_at, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(profile) DO UPDATE SET next_ok_at = excluded.next_ok_at, updated_at = excluded.updated_at
  `).run(GLOBAL_PACE_KEY, globalNextOk, nowIso);
}

// Milliseconds until pacing allows the next submission for this account,
// factoring in the global gap. 0 means go ahead.
export function pacingWaitMs(db, profile) {
  const waits = [0];
  for (const key of [profile, GLOBAL_PACE_KEY]) {
    if (!key) continue;
    const at = getAccountState(db, key)?.next_ok_at;
    if (at) waits.push(Math.max(0, Date.parse(at) - Date.now()));
  }
  return Math.max(...waits);
}

export function isBlocked(db, profile) {
  const state = getAccountState(db, profile);
  if (!state?.blocked_until) return false;
  if (Date.parse(state.blocked_until) <= Date.now()) return false;
  return true;
}

// True when the job operates on media that already lives inside one account's
// Flow project — it cannot be rotated to a different account.
export function isMediaBound(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.mediaId) return true;
  if (isUuidString(payload.source)) return true;
  const refs = Array.isArray(payload.refs) ? payload.refs : [];
  if (refs.some(isUuidString)) return true;
  if (isUuidString(payload.initialFrame) || isUuidString(payload.endFrame)) return true;
  return false;
}

function isUuidString(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

function projectOwnerProfile(db, projectId) {
  if (!projectId) return null;
  return db.prepare('SELECT profile FROM workspace_flow_projects WHERE flow_project_id = ? LIMIT 1').get(projectId)?.profile || null;
}

function workspaceInfo(db, workspaceId) {
  return db.prepare('SELECT name FROM workspaces WHERE id = ?').get(workspaceId) || null;
}

function projectForProfile(db, workspaceId, profile) {
  if (!workspaceId || !profile) return null;
  return db.prepare('SELECT flow_project_id FROM workspace_flow_projects WHERE workspace_id = ? AND profile = ?')
    .get(workspaceId, profile)?.flow_project_id || null;
}

function candidates(db, authProfiles) {
  // google_account is written only after a *verified* sign-in. cookies_present
  // is useless as a criterion: Chrome creates the cookie DB at first launch,
  // so abandoned login attempts would otherwise poison the rotation pool and
  // every job routed to them would fail auth.
  const usable = authProfiles
    .filter((p) => p.google_account)
    .map((p) => p.name)
    .filter(Boolean);
  const totalCount = countRecentJobs(db);
  const totalDaily = countDailyJobs(db);
  return usable.map((name) => ({
    name,
    blocked: isBlocked(db, name),
    recentCount: countRecentJobs(db, name),
    dailyCount: countDailyJobs(db, name),
    paceWait: pacingWaitMs(db, name),
    totalCount,
    totalDaily
  }));
}

// Picks the least-loaded healthy account for a fresh generation, or null when
// every account is blocked/capped/paced or an aggregate cap is hit.
export function pickProfile(db, authProfiles, exclude = null) {
  let pool = candidates(db, authProfiles);
  if (exclude?.size) pool = pool.filter((c) => !exclude.has(c.name));
  if (!pool.length) return null;
  if (pool[0].totalCount >= TOTAL_HOURLY_CAP || pool[0].totalDaily >= TOTAL_DAILY_CAP) return null;
  const healthy = pool.filter((c) => !c.blocked
    && c.recentCount < PER_ACCOUNT_HOURLY_CAP
    && c.dailyCount < PER_ACCOUNT_DAILY_CAP
    && c.paceWait <= 0);
  if (!healthy.length) return null;
  healthy.sort((a, b) => a.recentCount - b.recentCount || a.name.localeCompare(b.name));
  return healthy[0].name;
}

// Explains, for display purposes, why queued jobs are not starting right now.
// Returns a short English string or null when a slot appears open. Informational
// only — the authoritative decision is resolveExecutionAssignment.
export function explainWait(db, authProfiles) {
  const pool = candidates(db, authProfiles);
  if (!pool.length) return 'no verified accounts signed in';
  if (pool[0].totalDaily >= TOTAL_DAILY_CAP) return 'daily total cap reached — resets within 24h';
  if (pool[0].totalCount >= TOTAL_HOURLY_CAP) return 'hourly total cap reached — retrying within the hour';
  const eligible = pool.filter((c) => !c.blocked);
  if (!eligible.length) {
    const times = pool
      .map((c) => getAccountState(db, c.name)?.blocked_until)
      .filter(Boolean)
      .map((t) => Date.parse(t));
    if (times.length) {
      const mins = Math.max(1, Math.round((Math.min(...times) - Date.now()) / 60000));
      return `all accounts paused after unusual-activity blocks — first retry in ~${mins}m`;
    }
    return 'all accounts paused';
  }
  const uncapped = eligible.filter((c) => c.recentCount < PER_ACCOUNT_HOURLY_CAP && c.dailyCount < PER_ACCOUNT_DAILY_CAP);
  if (!uncapped.length) return 'per-account caps reached — retrying within the hour';
  const paces = uncapped.map((c) => c.paceWait).filter((w) => w > 0);
  if (paces.length && uncapped.every((c) => c.paceWait > 0)) {
    const secs = Math.max(1, Math.round(Math.min(...paces) / 1000));
    return `pacing submissions to look human — next in ~${secs}s`;
  }
  return null;
}

// Resolves which profile a queued job should run with, right before execution.
// Returns { profile, project, projectName } or null when the job must wait.
// Local job types pass through unchanged (empty object = keep payload as-is).
export function resolveExecutionAssignment(db, job, authProfiles, exclude = null) {
  const payload = parseJson(job.payload_json) || {};
  if (LOCAL_TYPES.has(job.type)) return { passthrough: true };

  let profile = null;
  if (isMediaBound(payload)) {
    profile = projectOwnerProfile(db, payload.project) || payload.profile || null;
    if (!profile) return null;
    if (exclude?.has(profile)) return null;
    if (isBlocked(db, profile)) return null;
    // Media-bound jobs cannot rotate away, but caps still apply — they hit the
    // same Google backend. Strictness here is what keeps accounts unflagged.
    if (countRecentJobs(db, profile) >= PER_ACCOUNT_HOURLY_CAP) return null;
    if (countDailyJobs(db, profile) >= PER_ACCOUNT_DAILY_CAP) return null;
    if (countRecentJobs(db) >= TOTAL_HOURLY_CAP) return null;
    if (countDailyJobs(db) >= TOTAL_DAILY_CAP) return null;
    if (pacingWaitMs(db, profile) > 0) return null;
  } else {
    profile = pickProfile(db, authProfiles, exclude);
    if (!profile) return null;
  }

  const ws = job.workspace_id ? workspaceInfo(db, job.workspace_id) : null;
  return {
    profile,
    project: isMediaBound(payload) ? payload.project : projectForProfile(db, job.workspace_id, profile),
    projectName: ws ? `gFlow Studio / ${ws.name}` : payload.projectName || null
  };
}

// Persists the chosen profile/project into the job payload so rate-cap counting
// and post-failure analysis see the account that actually ran it.
export function persistAssignment(db, jobId, assignment) {
  const row = db.prepare('SELECT payload_json FROM jobs WHERE id = ?').get(jobId);
  const payload = parseJson(row?.payload_json) || {};
  payload.profile = assignment.profile;
  if (assignment.project !== undefined) payload.project = assignment.project;
  if (assignment.projectName) payload.projectName = assignment.projectName;
  db.prepare('UPDATE jobs SET payload_json = ? WHERE id = ?').run(JSON.stringify(payload), jobId);
  return payload;
}

export function requeueDelayMs() {
  return REQUEUE_DELAY_MS;
}
