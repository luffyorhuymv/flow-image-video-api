import express from 'express';
import multer from 'multer';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createDb, rowToJson } from './server/db.js';
import { GFLOW_EXE, childEnv, parseJson, runGflow, spawnDetached, tail } from './server/gflow.js';
import { createQueue, publicJob } from './server/queue.js';
import { ensureInside, safeJoin } from './server/files.js';
import { buildStoryboardLlmPrompt, hasLlmConfig, llmModel, parseStoryboardStructured } from './server/storyboard.js';
import {
  createRun,
  createScene,
  enqueueRunJob,
  continueRun,
  recoverInterruptedJobs,
  stopRun,
  toPublicJob,
  updateRunStatus
} from './server/pipeline.js';
import { jobCostKind, validateJobPayload, validateProfile } from './server/command-builders.js';
import { createApiKey, listApiKeys, lookupApiKey, revokeApiKey } from './server/api-keys.js';
import { createRemoteLoginManager, remoteLoginSupported } from './server/remote-login.js';
import { attachVncBridge } from './server/vnc-bridge.js';
import { importCookies, profileInUse } from './server/cookie-sync.js';
import { PER_ACCOUNT_HOURLY_CAP, PER_ACCOUNT_DAILY_CAP, TOTAL_HOURLY_CAP, TOTAL_DAILY_CAP, countDailyJobs, countRecentJobs, explainWait, getAccountState, listAuthProfiles, pacingWaitMs } from './server/rotation.js';
import { getProfileProxy, setProfileProxy, validateProxyString, setupHeadedDisplay, headedModeActive } from './server/runenv.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const OUTPUT_ROOT = path.resolve(process.env.GFLOW_UI_OUTPUT_ROOT || 'D:\\flow-cli\\ui-output');
const STUDIO_ROOT = path.join(OUTPUT_ROOT, 'studio');
const DB_PATH = path.join(STUDIO_ROOT, 'studio.db');
const TEMP_ROOT = path.join(STUDIO_ROOT, 'temp');
const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 8788);
const TOKEN = process.env.FLOW_UI_TOKEN || '';
const AUTH_REQUIRED = Boolean(TOKEN);
const MODEL_CACHE_MS = 60 * 1000;
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_UPLOAD_FILES = 20;

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const VIDEO_EXT = new Set(['.mp4', '.mov', '.webm']);

function isLoopbackHost(host) {
  return ['127.0.0.1', 'localhost', '::1'].includes(host);
}

if (!isLoopbackHost(HOST) && !TOKEN) {
  console.error('FLOW_UI_TOKEN is required when HOST is not loopback.');
  process.exit(1);
}

fs.mkdirSync(STUDIO_ROOT, { recursive: true });
fs.mkdirSync(TEMP_ROOT, { recursive: true });

const db = createDb(DB_PATH);
const queueCtx = createQueue(db);
queueCtx.studioRoot = STUDIO_ROOT;
recoverInterruptedJobs(queueCtx);
const remoteLogin = createRemoteLoginManager({ db });

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public', 'gflow')));
app.use('/novnc', express.static(path.join(__dirname, 'node_modules', '@novnc', 'novnc')));

function now() {
  return new Date().toISOString();
}

function badRequest(res, message, details = null) {
  return res.status(400).json({ error: { message, details } });
}

function notFound(res, message = 'Not found') {
  return res.status(404).json({ error: { message } });
}

function extractPresentedToken(req) {
  const authorization = req.headers.authorization || '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
  const apiKey = req.headers['x-api-key'] || '';
  const cookieMatch = String(req.headers.cookie || '').match(/(?:^|;\s*)gflow_token=([^;]+)/);
  const cookieToken = cookieMatch ? decodeURIComponent(cookieMatch[1]) : '';
  let queryToken = '';
  try {
    queryToken = new URL(req.url, 'http://localhost').searchParams.get('token') || '';
  } catch {}
  return bearer || apiKey || cookieToken || queryToken;
}

// Returns 'master' | 'key' | null. Key management is master-only; everything
// else accepts either credential.
function classifyToken(presented) {
  if (!presented) return null;
  if (presented === TOKEN) return 'master';
  if (lookupApiKey(db, presented)) return 'key';
  return null;
}

function requireAuth(req, res, next) {
  if (!AUTH_REQUIRED) {
    req.isMaster = true;
    return next();
  }
  const presented = extractPresentedToken(req);
  const kind = classifyToken(presented);
  if (!kind) {
    return res.status(401).json({ error: { message: 'Unauthorized: invalid or missing FLOW_UI_TOKEN' } });
  }
  req.isMaster = kind === 'master';
  const cookieMatch = String(req.headers.cookie || '').match(/(?:^|;\s*)gflow_token=([^;]+)/);
  const fromCookie = cookieMatch && decodeURIComponent(cookieMatch[1]) === presented;
  if (!fromCookie) {
    res.setHeader('Set-Cookie', `gflow_token=${encodeURIComponent(presented)}; HttpOnly; SameSite=Lax; Path=/`);
  }
  return next();
}

function requireMaster(req, res, next) {
  if (!AUTH_REQUIRED || req.isMaster) return next();
  return res.status(403).json({ error: { message: 'Master token required to manage API keys.' } });
}

app.use('/api', requireAuth);
app.use('/files', requireAuth);

const upload = multer({
  dest: TEMP_ROOT,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_UPLOAD_FILES },
  fileFilter(req, file, cb) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!IMAGE_EXT.has(ext)) return cb(new Error('Only png, jpg, jpeg and webp reference images are supported.'));
    cb(null, true);
  }
});

function getWorkspace(id) {
  return rowToJson(db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id), ['default_settings_json']);
}

function requireWorkspace(id, res) {
  const workspace = getWorkspace(id);
  if (!workspace || workspace.archived_at) {
    notFound(res, 'Workspace not found');
    return null;
  }
  return workspace;
}

function publicWorkspace(row) {
  const ws = rowToJson(row, ['default_settings_json']);
  if (!ws) return null;
  ws.default_settings = ws.default_settings_json;
  delete ws.default_settings_json;
  ws.projects = db.prepare('SELECT profile, flow_project_id, updated_at FROM workspace_flow_projects WHERE workspace_id = ?').all(ws.id);
  ws.asset_count = db.prepare('SELECT COUNT(*) AS n FROM assets WHERE workspace_id = ?').get(ws.id).n;
  ws.run_count = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE workspace_id = ?').get(ws.id).n;
  return ws;
}

function publicAsset(row) {
  if (!row) return null;
  const asset = { ...row, tags: rowToJson({ tags_json: row.tags_json }, ['tags_json']).tags_json || [] };
  delete asset.tags_json;
  asset.url = `/api/assets/${asset.id}/file`;
  return asset;
}

function publicScene(row) {
  if (!row) return null;
  const scene = { ...row, enabled: Boolean(row.enabled) };
  scene.references = db.prepare('SELECT asset_id, role FROM scene_assets WHERE scene_id = ?').all(row.id);
  scene.images = db.prepare("SELECT * FROM assets WHERE scene_id = ? AND kind = 'image' ORDER BY created_at ASC").all(row.id).map(publicAsset);
  scene.videos = db.prepare("SELECT * FROM assets WHERE scene_id = ? AND kind = 'video' ORDER BY created_at ASC").all(row.id).map(publicAsset);
  return scene;
}

function publicRun(row, includeScenes = true) {
  if (!row) return null;
  const run = rowToJson(row, ['input_json', 'settings_json']);
  run.input = run.input_json;
  run.settings = run.settings_json;
  delete run.input_json;
  delete run.settings_json;
  if (includeScenes) {
    run.scenes = db.prepare('SELECT * FROM scenes WHERE run_id = ? ORDER BY idx ASC').all(row.id).map(publicScene);
    run.jobs = db.prepare('SELECT * FROM jobs WHERE run_id = ? ORDER BY created_at ASC').all(row.id).map((job) => publicJob(db, job));
  }
  return run;
}

function insertAsset({ workspaceId, origin, kind, name, filePath, mime, size, runId = null, jobId = null, sceneId = null, mediaId = null, flowProjectId = null, tags = [] }) {
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO assets (id, workspace_id, origin, kind, name, tags_json, path, mime, size, media_id, flow_project_id, run_id, job_id, scene_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, workspaceId, origin, kind, name, JSON.stringify(tags), filePath, mime, size || 0, mediaId, flowProjectId, runId, jobId, sceneId, now());
  return db.prepare('SELECT * FROM assets WHERE id = ?').get(id);
}

function workspaceAssetDir(workspaceId) {
  return path.join(STUDIO_ROOT, 'workspaces', workspaceId, 'assets');
}

function runDir(runId) {
  return path.join(STUDIO_ROOT, 'runs', runId);
}

function enqueueStandaloneJob({ workspaceId = null, runId = null, sceneId = null, type, payload, autoStart = true }) {
  const jobId = crypto.randomUUID();
  const outDir = runId ? path.join(runDir(runId), 'jobs', jobId) : path.join(STUDIO_ROOT, 'jobs', jobId);
  fs.mkdirSync(outDir, { recursive: true });
  db.prepare(`
    INSERT INTO jobs (id, workspace_id, run_id, scene_id, type, status, payload_json, out_dir, created_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)
  `).run(jobId, workspaceId, runId, sceneId, type, JSON.stringify(payload), outDir, now());
  queueCtx.queue.push(jobId);
  if (autoStart) queueCtx.processQueue();
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
}

function resolveAssetInput(asset, allowVideo = false) {
  const ext = path.extname(asset.path || '').toLowerCase();
  const allowed = allowVideo ? (asset.media_id || VIDEO_EXT.has(ext)) : (asset.media_id || IMAGE_EXT.has(ext));
  return allowed ? (asset.media_id || asset.path) : null;
}

function resolveClientAssetRef(workspaceId, value, allowVideo = false) {
  const text = String(value || '').trim();
  if (!text) return null;
  const asset = db.prepare('SELECT * FROM assets WHERE id = ? AND workspace_id = ?').get(text, workspaceId);
  if (asset) return resolveAssetInput(asset, allowVideo);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text) ? text : null;
}

function resolveGenerationRefs(workspaceId, input, mode) {
  const refs = Array.isArray(input.refs) ? input.refs.map((value) => resolveClientAssetRef(workspaceId, value, false)).filter(Boolean) : [];
  const out = { ...input, refs };
  if (mode === 'video-i2v') {
    out.initialFrame = resolveClientAssetRef(workspaceId, input.initialFrame, false);
    out.endFrame = input.endFrame ? resolveClientAssetRef(workspaceId, input.endFrame, false) : undefined;
  }
  return out;
}

function resolveRunProject(workspaceId, profile) {
  return db.prepare('SELECT flow_project_id FROM workspace_flow_projects WHERE workspace_id = ? AND profile = ?')
    .get(workspaceId, profile)?.flow_project_id || null;
}

function saveRunProject(workspaceId, profile, projectId) {
  if (!projectId) return;
  db.prepare(`
    INSERT INTO workspace_flow_projects (workspace_id, profile, flow_project_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id, profile) DO UPDATE SET flow_project_id = excluded.flow_project_id, updated_at = excluded.updated_at
  `).run(workspaceId, profile, projectId, now(), now());
}

function projectFromResult(result) {
  if (!result || typeof result !== 'object') return null;
  const candidates = [result.project_id, result.projectId, result.project?.id, result.project?.project_id, result.project?.name];
  for (const candidate of candidates) {
    const match = String(candidate || '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i);
    if (match) return match[0];
  }
  return null;
}

app.get('/api/health', async (req, res) => {
  const versionResult = await runGflow(['--version'], 8000);
  res.json({
    ok: versionResult.code === 0,
    service: 'gflow-studio-ui',
    gflowVersion: versionResult.stdout.trim() || versionResult.stderr.trim(),
    outputRoot: OUTPUT_ROOT,
    studioRoot: STUDIO_ROOT,
    host: HOST,
    port: PORT,
    authRequired: AUTH_REQUIRED,
    queued: queueCtx.queue.length,
    running: db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'running'").get().n,
    llmConfigured: hasLlmConfig(),
    remoteLogin: remoteLoginSupported(),
    headedMode: headedModeActive()
  });
});

app.get('/api/keys', requireMaster, (req, res) => {
  res.json({ keys: listApiKeys(db) });
});

app.post('/api/keys', requireMaster, (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name || name.length > 80) return badRequest(res, 'Key name is required and must be at most 80 characters.');
  const result = createApiKey(db, name);
  if (result.error) return badRequest(res, result.error);
  res.status(201).json({ id: result.id, key: result.key });
});

app.delete('/api/keys/:id', requireMaster, (req, res) => {
  if (!revokeApiKey(db, req.params.id)) return notFound(res, 'API key not found');
  res.json({ ok: true });
});

const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

app.post('/api/profiles/login-remote', async (req, res) => {
  const profile = String(req.body?.profile || '').trim();
  if (!PROFILE_NAME_RE.test(profile)) {
    return badRequest(res, 'Profile name must be 1-64 chars: letters, numbers, underscore or dash; must start with a letter or number.');
  }
  const result = await remoteLogin.start(profile);
  if (result.error) return res.status(result.status || 500).json({ error: { message: result.error } });
  res.status(202).json({ ok: true, profile, status: remoteLogin.status() });
});

app.get('/api/profiles/login-remote/status', (req, res) => {
  res.json(remoteLogin.status());
});

app.delete('/api/profiles/login-remote', (req, res) => {
  res.json(remoteLogin.abort());
});

app.post('/api/profiles/:name/import-cookies', async (req, res) => {
  const profile = String(req.params.name || '').trim();
  if (!PROFILE_NAME_RE.test(profile)) {
    return badRequest(res, 'Invalid profile name.');
  }
  const cookies = req.body?.cookies;
  if (!Array.isArray(cookies) || !cookies.length || cookies.length > 500) {
    return badRequest(res, 'Body must contain 1-500 cookie objects.');
  }
  for (const cookie of cookies) {
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string' || typeof cookie.domain !== 'string') {
      return badRequest(res, 'Each cookie requires string fields: name, value, domain.');
    }
  }
  if (remoteLogin.isActive()) {
    return res.status(409).json({ error: { message: 'A remote login session is active. Finish or abort it first.' } });
  }
  if (profileInUse(db, profile)) {
    return res.status(409).json({ error: { message: `Profile "${profile}" is in use by a running job. Wait for it to finish.` } });
  }
  try {
    const result = await importCookies({ profile, cookies });
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(500).json({ error: { message: String(error?.message || error) } });
  }
});

let modelsCache = { at: 0, data: null };
app.get('/api/models', async (req, res) => {
  if (modelsCache.data && Date.now() - modelsCache.at < MODEL_CACHE_MS) return res.json(modelsCache.data);
  const result = await runGflow(['models', '--json'], 10000);
  const data = parseJson(result.stdout);
  if (result.code !== 0 || !data) return res.status(500).json({ error: { message: tail(result.stderr, 1000) || 'Unable to read gflow models' } });
  modelsCache = { at: Date.now(), data };
  res.json(data);
});

app.get('/api/profiles', async (req, res) => {
  const result = await runGflow(['auth', 'list', '--json'], 10000);
  const data = parseJson(result.stdout);
  if (result.code !== 0 || !Array.isArray(data)) return res.status(500).json({ error: { message: tail(result.stderr, 1000) || 'Unable to list gflow profiles' } });
  const profiles = data.map((profile) => {
    const state = getAccountState(db, profile.name);
    const blocked = state?.blocked_until && Date.parse(state.blocked_until) > Date.now();
    return {
      ...profile,
      proxy: getProfileProxy(db, profile.name) || null,
      rotation: {
        blocked_until: blocked ? state.blocked_until : null,
        block_reason: blocked ? state.block_reason : '',
        block_count: state?.block_count || 0,
        recent_hourly_jobs: countRecentJobs(db, profile.name),
        hourly_cap: PER_ACCOUNT_HOURLY_CAP,
        recent_daily_jobs: countDailyJobs(db, profile.name),
        daily_cap: PER_ACCOUNT_DAILY_CAP,
        pace_wait_ms: pacingWaitMs(db, profile.name)
      }
    };
  });
  res.json({
    profiles,
    rotation: {
      per_account_hourly_cap: PER_ACCOUNT_HOURLY_CAP,
      total_hourly_cap: TOTAL_HOURLY_CAP,
      total_recent_hourly_jobs: countRecentJobs(db),
      per_account_daily_cap: PER_ACCOUNT_DAILY_CAP,
      total_daily_cap: TOTAL_DAILY_CAP,
      total_recent_daily_jobs: countDailyJobs(db)
    }
  });
});

app.put('/api/profiles/:name/proxy', (req, res) => {
  const proxy = String(req.body?.proxy || '').trim();
  const check = validateProxyString(proxy);
  if (!check.ok) return badRequest(res, check.error);
  setProfileProxy(db, req.params.name, proxy);
  res.json({ ok: true, proxy: proxy || null });
});

app.post('/api/profiles/:name/unblock', (req, res) => {
  db.prepare("UPDATE account_state SET blocked_until = NULL, block_reason = '', updated_at = ? WHERE profile = ?")
    .run(new Date().toISOString(), req.params.name);
  queueCtx.processQueue();
  res.json({ ok: true });
});

app.post('/api/profiles/login', (req, res) => {
  const profile = String(req.body?.profile || '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(profile)) {
    return badRequest(res, 'Profile name must be 1-64 chars: letters, numbers, underscore or dash; must start with a letter or number.');
  }
  try {
    spawnDetached(['auth', 'login', '--profile', profile, '--browser', 'chrome']);
    res.json({ ok: true, profile, message: 'Chrome login process started. Finish sign-in in Chrome, then refresh profiles.' });
  } catch (error) {
    res.status(500).json({ error: { message: String(error?.message || error) } });
  }
});

app.get('/api/workspaces', (req, res) => {
  const rows = db.prepare('SELECT * FROM workspaces WHERE archived_at IS NULL ORDER BY updated_at DESC, created_at DESC').all();
  res.json({ workspaces: rows.map(publicWorkspace) });
});

app.post('/api/workspaces', (req, res) => {
  const name = String(req.body?.name || '').trim();
  const description = String(req.body?.description || '').trim();
  const settings = req.body?.defaultSettings && typeof req.body.defaultSettings === 'object' ? req.body.defaultSettings : {};
  if (!name || name.length > 120) return badRequest(res, 'Workspace name is required and must be at most 120 characters.');
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO workspaces (id, name, description, default_settings_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, name, description, JSON.stringify(settings), now(), now());
  fs.mkdirSync(workspaceAssetDir(id), { recursive: true });
  res.status(201).json({ workspace: publicWorkspace(db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id)) });
});

app.get('/api/workspaces/:id', (req, res) => {
  const workspace = requireWorkspace(req.params.id, res);
  if (!workspace) return;
  res.json({ workspace: publicWorkspace(workspace) });
});

app.patch('/api/workspaces/:id', (req, res) => {
  const workspace = requireWorkspace(req.params.id, res);
  if (!workspace) return;
  const name = req.body?.name === undefined ? workspace.name : String(req.body.name).trim();
  const description = req.body?.description === undefined ? workspace.description : String(req.body.description).trim();
  const settings = req.body?.defaultSettings && typeof req.body.defaultSettings === 'object' ? req.body.defaultSettings : workspace.default_settings;
  if (!name || name.length > 120) return badRequest(res, 'Workspace name is required and must be at most 120 characters.');
  db.prepare('UPDATE workspaces SET name = ?, description = ?, default_settings_json = ?, updated_at = ? WHERE id = ?')
    .run(name, description, JSON.stringify(settings), now(), workspace.id);
  res.json({ workspace: publicWorkspace(db.prepare('SELECT * FROM workspaces WHERE id = ?').get(workspace.id)) });
});

app.delete('/api/workspaces/:id', (req, res) => {
  const workspace = requireWorkspace(req.params.id, res);
  if (!workspace) return;
  db.prepare('UPDATE workspaces SET archived_at = ?, updated_at = ? WHERE id = ?').run(now(), now(), workspace.id);
  res.json({ ok: true });
});

app.get('/api/workspaces/:id/templates', (req, res) => {
  const workspace = requireWorkspace(req.params.id, res);
  if (!workspace) return;
  const templates = db.prepare('SELECT * FROM prompt_templates WHERE workspace_id = ? ORDER BY updated_at DESC').all(workspace.id);
  res.json({ templates });
});

app.post('/api/workspaces/:id/templates', (req, res) => {
  const workspace = requireWorkspace(req.params.id, res);
  if (!workspace) return;
  const name = String(req.body?.name || '').trim();
  const body = String(req.body?.body || '').trim();
  if (!name || name.length > 120) return badRequest(res, 'Template name is required.');
  if (!body || body.length > 2000) return badRequest(res, 'Template body is required and must be at most 2000 characters.');
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO prompt_templates (id, workspace_id, name, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, workspace.id, name, body, now(), now());
  res.status(201).json({ template: db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(id) });
});

app.patch('/api/templates/:id', (req, res) => {
  const template = db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(req.params.id);
  if (!template) return notFound(res, 'Template not found');
  const name = req.body?.name === undefined ? template.name : String(req.body.name).trim();
  const body = req.body?.body === undefined ? template.body : String(req.body.body).trim();
  if (!name || name.length > 120) return badRequest(res, 'Template name is required.');
  if (!body || body.length > 2000) return badRequest(res, 'Template body is required.');
  db.prepare('UPDATE prompt_templates SET name = ?, body = ?, updated_at = ? WHERE id = ?').run(name, body, now(), template.id);
  res.json({ template: db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(template.id) });
});

app.delete('/api/templates/:id', (req, res) => {
  const template = db.prepare('SELECT * FROM prompt_templates WHERE id = ?').get(req.params.id);
  if (!template) return notFound(res, 'Template not found');
  db.prepare('DELETE FROM prompt_templates WHERE id = ?').run(template.id);
  res.json({ ok: true });
});

app.get('/api/workspaces/:id/assets', (req, res) => {
  const workspace = requireWorkspace(req.params.id, res);
  if (!workspace) return;
  const kind = String(req.query.kind || '');
  const rows = kind
    ? db.prepare('SELECT * FROM assets WHERE workspace_id = ? AND kind = ? ORDER BY created_at DESC').all(workspace.id, kind)
    : db.prepare('SELECT * FROM assets WHERE workspace_id = ? ORDER BY created_at DESC').all(workspace.id);
  res.json({ assets: rows.map(publicAsset) });
});

app.post('/api/workspaces/:id/assets', upload.array('files', MAX_UPLOAD_FILES), (req, res) => {
  const workspace = requireWorkspace(req.params.id, res);
  if (!workspace) return;
  const files = req.files || [];
  if (!files.length) return badRequest(res, 'At least one image file is required.');
  const targetDir = workspaceAssetDir(workspace.id);
  fs.mkdirSync(targetDir, { recursive: true });
  const created = [];
  for (const file of files) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!IMAGE_EXT.has(ext)) {
      fs.rmSync(file.path, { force: true });
      return badRequest(res, `Unsupported file type: ${file.originalname}`);
    }
    const id = crypto.randomUUID();
    const safeName = `${id}${ext}`;
    const target = path.join(targetDir, safeName);
    fs.renameSync(file.path, target);
    created.push(insertAsset({
      workspaceId: workspace.id,
      origin: 'upload',
      kind: 'image',
      name: file.originalname,
      filePath: target,
      mime: file.mimetype || `image/${ext.slice(1).replace('jpg', 'jpeg')}`,
      size: file.size
    }));
  }
  res.status(201).json({ assets: created.map(publicAsset) });
});

app.delete('/api/assets/:id', (req, res) => {
  const asset = db.prepare('SELECT * FROM assets WHERE id = ?').get(req.params.id);
  if (!asset) return notFound(res, 'Asset not found');
  db.prepare('DELETE FROM assets WHERE id = ?').run(asset.id);
  if (asset.origin === 'upload' && ensureInside(workspaceAssetDir(asset.workspace_id), asset.path)) {
    fs.rmSync(asset.path, { force: true });
  }
  res.json({ ok: true });
});

app.get('/api/assets/:id/file', (req, res) => {
  const asset = db.prepare('SELECT * FROM assets WHERE id = ?').get(req.params.id);
  if (!asset) return notFound(res, 'Asset not found');
  const filePath = ensureInside(STUDIO_ROOT, asset.path);
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return notFound(res, 'File not found');
  res.sendFile(filePath);
});

app.post('/api/storyboard/parse', async (req, res) => {
  const script = String(req.body?.script || '').trim();
  const mode = String(req.body?.mode || 'structured');
  if (!script || script.length > 30000) return badRequest(res, 'Script is required and must be at most 30000 characters.');
  if (mode === 'structured') return res.json(parseStoryboardStructured(script));
  if (mode !== 'ai') return badRequest(res, 'Mode must be structured or ai.');
  if (!hasLlmConfig()) return res.status(503).json({ error: { message: 'AI parsing requires GFLOW_CLI_LLM_API_KEY and/or GFLOW_CLI_LLM_BASE_URL on the server.' } });

  const baseUrl = String(process.env.GFLOW_CLI_LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.GFLOW_CLI_LLM_API_KEY ? { Authorization: `Bearer ${process.env.GFLOW_CLI_LLM_API_KEY}` } : {})
      },
      body: JSON.stringify({
        model: llmModel(),
        messages: [{ role: 'user', content: buildStoryboardLlmPrompt(script) }],
        response_format: { type: 'json_object' },
        temperature: 0.2
      })
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) return res.status(502).json({ error: { message: data?.error?.message || `LLM request failed with ${response.status}` } });
    const parsed = parseJson(data?.choices?.[0]?.message?.content || '');
    const scenes = Array.isArray(parsed?.scenes) ? parsed.scenes.slice(0, 20) : [];
    if (!scenes.length) return badRequest(res, 'AI parser returned no scenes. Try structured mode.');
    return res.json({
      scenes: scenes.map((scene, index) => ({
        idx: index + 1,
        title: String(scene.title || `Scene ${index + 1}`).slice(0, 80),
        script_text: String(scene.script_text || '').slice(0, 4000),
        image_prompt: String(scene.image_prompt || scene.script_text || '').slice(0, 2000),
        video_prompt: String(scene.video_prompt || scene.script_text || '').slice(0, 2000),
        duration: scene.duration === null || scene.duration === undefined ? null : Number(scene.duration),
        enabled: true,
        references: []
      })),
      warnings: []
    });
  } catch (error) {
    return res.status(502).json({ error: { message: String(error?.message || error) } });
  }
});

app.post('/api/runs', (req, res) => {
  const workspaceId = String(req.body?.workspaceId || '').trim();
  const workspace = requireWorkspace(workspaceId, res);
  if (!workspace) return;
  const kind = String(req.body?.kind || 'generation');
  const input = req.body?.input && typeof req.body.input === 'object' ? req.body.input : {};
  const settings = req.body?.settings && typeof req.body.settings === 'object' ? req.body.settings : {};
  const idempotencyKey = String(req.body?.idempotencyKey || '').trim() || null;
  // Profile is optional: rotation picks the actual account at execution time.
  // A provided profile is treated as a hint for media-bound jobs only.
  if (settings.profile && !validateProfile(settings.profile)) {
    return badRequest(res, 'Profile must be 1-64 chars: letters, numbers, underscore or dash.');
  }

  if (idempotencyKey) {
    const existing = db.prepare('SELECT * FROM runs WHERE workspace_id = ? AND idempotency_key = ?').get(workspace.id, idempotencyKey);
    if (existing) return res.status(200).json({ run: publicRun(existing), idempotent: true });
  }

  try {
    const run = createRun(db, { workspaceId: workspace.id, kind, mode: input.mode || null, input, settings, idempotencyKey });
    if (kind === 'storyboard') {
      const scenes = Array.isArray(input.scenes) ? input.scenes.slice(0, 20) : [];
      if (!scenes.length) {
        db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
        return badRequest(res, 'Storyboard run requires at least one scene.');
      }
      for (const [index, scene] of scenes.entries()) {
        const sceneRow = createScene(db, run.id, { ...scene, idx: index + 1 });
        for (const assetId of Array.isArray(scene.references) ? scene.references : []) {
          const asset = db.prepare('SELECT * FROM assets WHERE id = ? AND workspace_id = ?').get(assetId, workspace.id);
          if (asset) {
            db.prepare('INSERT OR IGNORE INTO scene_assets (scene_id, asset_id, role, created_at) VALUES (?, ?, ?, ?)')
              .run(sceneRow.id, asset.id, 'reference', now());
          }
        }
      }
      if (req.body?.submit) {
        import('./server/pipeline.js').then(({ startRun }) => startRun(queueCtx, run.id));
      }
      return res.status(201).json({ run: publicRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(run.id)) });
    }

    const prompts = Array.isArray(input.prompts) ? input.prompts.map((item) => String(item).trim()).filter(Boolean) : [String(input.prompt || '').trim()];
    if (!prompts.length || prompts.length > 20) {
      db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
      return badRequest(res, 'Generation run requires 1-20 prompts.');
    }
    const jobs = [];
    for (const prompt of prompts) {
      const resolvedInput = resolveGenerationRefs(workspace.id, input, input.mode);
      const payload = {
        ...resolvedInput,
        prompt,
        profile: settings.profile,
        project: resolveRunProject(workspace.id, settings.profile),
        projectName: `gFlow Studio / ${workspace.name}`
      };
      const errors = validateJobPayload(input.mode, payload);
      if (errors.length) {
        db.prepare('DELETE FROM runs WHERE id = ?').run(run.id);
        return badRequest(res, 'Invalid generation payload.', errors);
      }
      jobs.push(enqueueStandaloneJob({ workspaceId: workspace.id, runId: run.id, type: input.mode, payload, autoStart: false }));
    }
    db.prepare("UPDATE runs SET status = 'queued', started_at = ? WHERE id = ?").run(now(), run.id);
    queueCtx.processQueue();
    res.status(201).json({ run: publicRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(run.id)) });
  } catch (error) {
    res.status(500).json({ error: { message: String(error?.message || error) } });
  }
});

app.get('/api/runs', (req, res) => {
  const workspaceId = String(req.query.workspaceId || '');
  const rows = workspaceId
    ? db.prepare('SELECT * FROM runs WHERE workspace_id = ? ORDER BY created_at DESC LIMIT 100').all(workspaceId)
    : db.prepare('SELECT * FROM runs ORDER BY created_at DESC LIMIT 100').all();
  res.json({ runs: rows.map((row) => publicRun(row, false)) });
});

app.get('/api/runs/:id', async (req, res) => {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(req.params.id);
  if (!run) return notFound(res, 'Run not found');
  const serialized = publicRun(run);
  if (serialized.jobs) serialized.jobs = await annotateQueuedJobs(serialized.jobs);
  res.json({ run: serialized });
});

app.post('/api/runs/:id/submit', async (req, res) => {
  const { startRun } = await import('./server/pipeline.js');
  const result = await startRun(queueCtx, req.params.id);
  if (!result.ok) return badRequest(res, result.error);
  res.json({ ok: true, run: publicRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(req.params.id)) });
});

app.post('/api/runs/:id/continue', async (req, res) => {
  const result = await continueRun(queueCtx, req.params.id);
  if (!result.ok) return badRequest(res, result.error);
  res.json({ ok: true, run: publicRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(req.params.id)) });
});

app.post('/api/runs/:id/stop', (req, res) => {
  res.json(stopRun(queueCtx, req.params.id));
});

app.post('/api/runs/:id/assemble', async (req, res) => {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(req.params.id);
  if (!run) return notFound(res, 'Run not found');
  const scenes = db.prepare('SELECT * FROM scenes WHERE run_id = ? AND enabled = 1 ORDER BY idx ASC').all(run.id);
  const clips = scenes.map((scene) => {
    const asset = scene.video_asset_id ? db.prepare('SELECT * FROM assets WHERE id = ?').get(scene.video_asset_id) : db.prepare("SELECT * FROM assets WHERE scene_id = ? AND kind = 'video' ORDER BY created_at ASC").get(scene.id);
    return asset?.path;
  }).filter(Boolean);
  if (clips.length < 2) return badRequest(res, 'At least two successful scene videos are required.');
  const outFile = path.join(runDir(run.id), `manual-assemble-${Date.now()}.mp4`);
  const settings = parseJson(run.settings_json) || {};
  const job = enqueueStandaloneJob({ runId: run.id, type: 'video-assemble', payload: { clips, outFile, profile: settings.profile }, autoStart: true });
  db.prepare("UPDATE runs SET status = 'assembling' WHERE id = ?").run(run.id);
  res.status(202).json({ job: publicJob(db, job) });
});

app.patch('/api/scenes/:id', (req, res) => {
  const scene = db.prepare('SELECT * FROM scenes WHERE id = ?').get(req.params.id);
  if (!scene) return notFound(res, 'Scene not found');
  const fields = {};
  for (const key of ['title', 'script_text', 'image_prompt', 'video_prompt']) {
    if (req.body?.[key] !== undefined) fields[key] = String(req.body[key]).slice(0, key === 'script_text' ? 4000 : 2000);
  }
  if (req.body?.duration !== undefined) {
    const n = Number(req.body.duration);
    fields.duration = req.body.duration === null || req.body.duration === '' ? null : n;
    if (fields.duration !== null && (!Number.isInteger(fields.duration) || fields.duration < 3 || fields.duration > 15)) return badRequest(res, 'Duration must be 3-15 seconds.');
  }
  if (req.body?.enabled !== undefined) fields.enabled = req.body.enabled ? 1 : 0;
  const keys = Object.keys(fields);
  if (keys.length) {
    db.prepare(`UPDATE scenes SET ${keys.map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((key) => fields[key]), now(), scene.id);
  }
  if (Array.isArray(req.body?.references)) {
    const workspaceId = db.prepare('SELECT workspace_id FROM runs WHERE id = ?').get(scene.run_id).workspace_id;
    db.prepare("DELETE FROM scene_assets WHERE scene_id = ? AND role = 'reference'").run(scene.id);
    for (const assetId of req.body.references.slice(0, 7)) {
      const asset = db.prepare('SELECT * FROM assets WHERE id = ? AND workspace_id = ?').get(assetId, workspaceId);
      if (asset) db.prepare('INSERT OR IGNORE INTO scene_assets (scene_id, asset_id, role, created_at) VALUES (?, ?, ?, ?)').run(scene.id, asset.id, 'reference', now());
    }
  }
  res.json({ scene: publicScene(db.prepare('SELECT * FROM scenes WHERE id = ?').get(scene.id)) });
});

app.post('/api/scenes/:id/select-image', (req, res) => {
  const scene = db.prepare('SELECT * FROM scenes WHERE id = ?').get(req.params.id);
  if (!scene) return notFound(res, 'Scene not found');
  const assetId = String(req.body?.assetId || '');
  const asset = db.prepare("SELECT * FROM assets WHERE id = ? AND scene_id = ? AND kind = 'image'").get(assetId, scene.id);
  if (!asset) return badRequest(res, 'Asset must be a generated image belonging to this scene.');
  db.prepare('UPDATE scenes SET selected_image_asset_id = ?, status = ?, updated_at = ? WHERE id = ?')
    .run(asset.id, 'image_done', now(), scene.id);
  res.json({ scene: publicScene(db.prepare('SELECT * FROM scenes WHERE id = ?').get(scene.id)) });
});

// Queue-wide explanation of why queued jobs are waiting (pacing, caps, blocks).
// Attached to queued jobs so the UI can show a real reason instead of silence.
async function annotateQueuedJobs(jobs) {
  if (!jobs.some((job) => job?.status === 'queued')) return jobs;
  let reason = null;
  try {
    reason = explainWait(db, await listAuthProfiles());
  } catch {
    reason = null;
  }
  if (reason) for (const job of jobs) {
    if (job?.status === 'queued') job.waitReason = reason;
  }
  return jobs;
}

app.get('/api/jobs', async (req, res) => {
  const rows = db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 200').all();
  const jobs = await annotateQueuedJobs(rows.map((row) => publicJob(db, row)));
  res.json({ jobs, queued: queueCtx.queue.length });
});

app.get('/api/jobs/:id', async (req, res) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return notFound(res, 'Job not found');
  const [annotated] = await annotateQueuedJobs([publicJob(db, job)]);
  res.json({ job: annotated });
});

app.get('/api/jobs/:id/files/:name', (req, res) => {
  const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(req.params.id);
  if (!job) return notFound(res, 'Job not found');
  const filePath = safeJoin(job.out_dir, path.basename(req.params.name));
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return notFound(res, 'File not found');
  res.sendFile(filePath);
});

app.post('/api/assets/:id/actions', (req, res) => {
  const asset = db.prepare('SELECT * FROM assets WHERE id = ?').get(req.params.id);
  if (!asset) return notFound(res, 'Asset not found');
  const action = String(req.body?.action || '');
  const profile = String(req.body?.profile || '').trim();
  const acknowledged = Boolean(req.body?.acknowledgeCredits);
  const settings = req.body?.settings && typeof req.body.settings === 'object' ? req.body.settings : {};
  const project = asset.flow_project_id || resolveRunProject(asset.workspace_id, profile);
  let type = null;
  let payload = { profile, project, ...settings };

  if (action === 'upscale-image') {
    type = 'image-upscale';
    payload.mediaId = asset.media_id;
    payload.scale = String(settings.scale || '2k');
  } else if (action === 'upscale-video') {
    type = 'video-upscale';
    payload.mediaId = asset.media_id;
    payload.scale = settings.scale ? String(settings.scale) : null;
  } else if (action === 'edit-video') {
    type = 'video-edit';
    payload.source = asset.media_id || asset.path;
    payload.prompt = String(settings.prompt || '').trim();
    payload.model = String(settings.model || 'omni-1.2');
    payload.refs = Array.isArray(settings.refs) ? settings.refs.map((id) => resolveAssetInput(db.prepare('SELECT * FROM assets WHERE id = ? AND workspace_id = ?').get(id, asset.workspace_id))).filter(Boolean) : [];
  } else if (action === 'extend-video') {
    type = 'video-extend';
    payload.source = asset.media_id || asset.path;
    payload.prompt = String(settings.prompt || '').trim();
    payload.duration = settings.duration || null;
    payload.refs = Array.isArray(settings.refs) ? settings.refs.map((id) => resolveAssetInput(db.prepare('SELECT * FROM assets WHERE id = ? AND workspace_id = ?').get(id, asset.workspace_id))).filter(Boolean) : [];
  } else if (action === 'captions') {
    type = 'video-captions';
    payload.file = asset.media_id || asset.path;
    payload.outFile = path.join(STUDIO_ROOT, 'runs', 'postprocess', `${crypto.randomUUID()}-captions.mp4`);
    payload.position = settings.position || 'bottom';
  } else if (action === 'assemble') {
    type = 'video-assemble';
    const ids = Array.isArray(settings.assetIds) ? settings.assetIds : [];
    payload.clips = ids.map((id) => db.prepare('SELECT * FROM assets WHERE id = ? AND workspace_id = ?').get(id, asset.workspace_id)).filter(Boolean).map((item) => item.media_id || item.path);
    payload.outFile = path.join(STUDIO_ROOT, 'runs', 'postprocess', `${crypto.randomUUID()}-assembled.mp4`);
  } else {
    return badRequest(res, 'Unsupported action.');
  }

  if (jobCostKind(type) === 'credit' && !acknowledged) {
    return badRequest(res, 'This action may spend Flow/Veo credits. Set acknowledgeCredits=true after reviewing the warning.');
  }
  const errors = validateJobPayload(type, payload);
  if (errors.length) return badRequest(res, 'Invalid action payload.', errors);
  if (payload.outFile) fs.mkdirSync(path.dirname(payload.outFile), { recursive: true });
  const job = enqueueStandaloneJob({ workspaceId: asset.workspace_id, type, payload });
  res.status(202).json({ job: publicJob(db, job) });
});

app.use((error, req, res, next) => {
  if (error instanceof multer.MulterError) {
    return badRequest(res, error.code === 'LIMIT_FILE_SIZE' ? 'Each upload must be at most 15MB.' : error.message);
  }
  if (error) return badRequest(res, error.message || 'Request failed');
  next();
});

setupHeadedDisplay();
const server = app.listen(PORT, HOST, () => {
  console.log(`gFlow Studio UI running at http://${HOST}:${PORT}`);
  console.log(`Studio root: ${STUDIO_ROOT}`);
  console.log(`gflow executable: ${GFLOW_EXE}`);
  if (AUTH_REQUIRED) console.log('API token auth enabled');
});

attachVncBridge(server, {
  validateRequest(req) {
    if (!AUTH_REQUIRED) return true;
    return Boolean(classifyToken(extractPresentedToken(req)));
  },
  isActive: () => remoteLogin.isActive(),
  vncPort: remoteLogin.vncPort
});
