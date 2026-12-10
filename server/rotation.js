import { parseJson, runGflow } from './gflow.js';

// Per-account and aggregate rate caps (user-tuned 2026-12-10: ~35 img/hr/account
// triggered PUBLIC_ERROR_UNUSUAL_ACTIVITY_TOO_MUCH_TRAFFIC, so stay well under).
export const PER_ACCOUNT_HOURLY_CAP = Number(process.env.GFLOW_HOURLY_CAP_PER_ACCOUNT || 20);
export const TOTAL_HOURLY_CAP = Number(process.env.GFLOW_HOURLY_CAP_TOTAL || 40);
export const BLOCK_COOLDOWN_MS = Number(process.env.GFLOW_BLOCK_COOLDOWN_MS || 6 * 60 * 60 * 1000);
const PROFILE_CACHE_MS = 60 * 1000;
const REQUEUE_DELAY_MS = Number(process.env.GFLOW_REQUEUE_DELAY_MS || 60 * 1000);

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

function isoHourAgo() {
  return new Date(Date.now() - 3600 * 1000).toISOString();
}

const LOCAL_TYPE_LIST = [...LOCAL_TYPES].map((t) => `'${t}'`).join(',');

// Counts attempts in the last hour, successes and failures alike — a blocked
// request still reached Google's backend. Assignment is persisted at execution
// start, so this measures actual per-account submission rate. Local ffmpeg
// jobs never hit Google and are excluded even though they carry a profile hint.
export function countRecentJobs(db, profile = null) {
  const cutoff = isoHourAgo();
  if (profile) {
    return db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE created_at > ? AND type NOT IN (${LOCAL_TYPE_LIST}) AND json_extract(payload_json, '$.profile') = ?`).get(cutoff, profile).n;
  }
  return db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE created_at > ? AND type NOT IN (${LOCAL_TYPE_LIST}) AND json_extract(payload_json, '$.profile') IS NOT NULL`).get(cutoff).n;
}

export function getAccountState(db, profile) {
  return db.prepare('SELECT * FROM account_state WHERE profile = ?').get(profile) || null;
}

export function markBlocked(db, profile, reason = '') {
  const until = new Date(Date.now() + BLOCK_COOLDOWN_MS).toISOString();
  db.prepare(`
    INSERT INTO account_state (profile, blocked_until, block_reason, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(profile) DO UPDATE SET blocked_until = excluded.blocked_until, block_reason = excluded.block_reason, updated_at = excluded.updated_at
  `).run(profile, until, reason.slice(0, 200), new Date().toISOString());
  return until;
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
  const usable = authProfiles
    .filter((p) => p.cookies_present || p.google_account)
    .map((p) => p.name)
    .filter(Boolean);
  const totalCount = countRecentJobs(db);
  return usable.map((name) => ({
    name,
    blocked: isBlocked(db, name),
    recentCount: countRecentJobs(db, name),
    totalCount
  }));
}

// Picks the least-loaded healthy account for a fresh generation, or null when
// every account is blocked/capped or the aggregate cap is hit.
export function pickProfile(db, authProfiles) {
  const pool = candidates(db, authProfiles);
  if (!pool.length) return null;
  if (pool[0].totalCount >= TOTAL_HOURLY_CAP) return null;
  const healthy = pool.filter((c) => !c.blocked && c.recentCount < PER_ACCOUNT_HOURLY_CAP);
  if (!healthy.length) return null;
  healthy.sort((a, b) => a.recentCount - b.recentCount || a.name.localeCompare(b.name));
  return healthy[0].name;
}

// Resolves which profile a queued job should run with, right before execution.
// Returns { profile, project, projectName } or null when the job must wait.
// Local job types pass through unchanged (empty object = keep payload as-is).
export function resolveExecutionAssignment(db, job, authProfiles) {
  const payload = parseJson(job.payload_json) || {};
  if (LOCAL_TYPES.has(job.type)) return { passthrough: true };

  let profile = null;
  if (isMediaBound(payload)) {
    profile = projectOwnerProfile(db, payload.project) || payload.profile || null;
    if (!profile) return null;
    if (isBlocked(db, profile)) return null;
    // Media-bound jobs cannot rotate away, but caps still apply — they hit the
    // same Google backend. Strictness here is what keeps accounts unflagged.
    if (countRecentJobs(db, profile) >= PER_ACCOUNT_HOURLY_CAP) return null;
    if (countRecentJobs(db) >= TOTAL_HOURLY_CAP) return null;
  } else {
    profile = pickProfile(db, authProfiles);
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
