import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { rowToJson } from './db.js';
import { ensureInside, listFilesRecursive, mediaKind } from './files.js';

export function now() {
  return new Date().toISOString();
}

export function toPublicJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    runId: row.run_id,
    sceneId: row.scene_id,
    type: row.type,
    status: row.status,
    payload: rowToJson(row.payload_json ? { payload_json: row.payload_json } : null, ['payload_json'])?.payload_json || {},
    result: row.result_json ? safeJson(row.result_json) : null,
    error: row.error,
    exitCode: row.exit_code,
    stdoutTail: row.stdout_tail,
    stderrTail: row.stderr_tail,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at
  };
}

function safeJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function get(db, sql, ...params) {
  return db.prepare(sql).get(...params);
}

function all(db, sql, ...params) {
  return db.prepare(sql).all(...params);
}

function insertAsset(db, { workspaceId, origin, kind, name, filePath, mime, size, mediaId, flowProjectId, runId, jobId, sceneId, tags = [] }) {
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO assets (id, workspace_id, origin, kind, name, tags_json, path, mime, size, media_id, flow_project_id, run_id, job_id, scene_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, workspaceId, origin, kind, name, JSON.stringify(tags), filePath, mime, size || 0, mediaId || null, flowProjectId || null, runId || null, jobId || null, sceneId || null, now());
  return get(db, 'SELECT * FROM assets WHERE id = ?', id);
}

function extractUuid(value) {
  if (!value) return null;
  const text = String(value);
  const match = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i);
  return match ? match[0] : null;
}

function extractProjectId(result) {
  if (!result || typeof result !== 'object') return null;
  return extractUuid(
    result.project_id || result.projectId || result.project?.id || result.project?.project_id || result.project?.name
  );
}

function extractMediaId(result) {
  if (!result || typeof result !== 'object') return null;
  const candidates = [
    result.media_id, result.mediaId, result.asset_id, result.assetId,
    result.media?.media_name, result.media?.id,
    result.image?.media_name, result.video?.media_name,
    result.images?.[0]?.media_name, result.images?.[0]?.media_id,
    result.videos?.[0]?.media_name, result.videos?.[0]?.media_id,
    result.upscaled?.media_name, result.id
  ];
  for (const candidate of candidates) {
    const uuid = extractUuid(candidate);
    if (uuid) return uuid;
  }
  return null;
}

function refreshJobAssets(ctx, jobRow) {
  const db = ctx.db;
  const run = jobRow.run_id ? get(db, 'SELECT * FROM runs WHERE id = ?', jobRow.run_id) : null;
  const workspaceId = run?.workspace_id || jobRow.workspace_id;
  if (!workspaceId) return [];

  const existing = all(db, 'SELECT path FROM assets WHERE job_id = ?', jobRow.id).map((row) => row.path);
  const existingSet = new Set(existing.map((filePath) => path.resolve(filePath)));
  const payload = safeJson(jobRow.payload_json) || {};
  const files = listFilesRecursive(jobRow.out_dir).filter((filePath) => !existingSet.has(path.resolve(filePath)));
  if (payload.outFile) {
    const outFile = ensureInside(ctx.studioRoot, payload.outFile);
    if (outFile && fs.existsSync(outFile) && fs.statSync(outFile).isFile() && !existingSet.has(path.resolve(outFile))) files.push(outFile);
  }
  const projectId = extractProjectId(safeJson(jobRow.result_json));
  const mediaId = extractMediaId(safeJson(jobRow.result_json));
  const created = [];

  for (const filePath of files) {
    const stat = fs.statSync(filePath);
    const kind = mediaKind(filePath);
    created.push(insertAsset(db, {
      workspaceId,
      origin: /(?:upscale|captions|assemble|edit|extend|delogo)/.test(jobRow.type) ? 'processed' : 'generated',
      kind,
      name: path.basename(filePath),
      filePath,
      mime: kind === 'video' ? 'video/mp4' : `image/${path.extname(filePath).slice(1).replace('jpg', 'jpeg')}`,
      size: stat.size,
      mediaId,
      flowProjectId: projectId,
      runId: jobRow.run_id,
      jobId: jobRow.id,
      sceneId: jobRow.scene_id
    }));
  }
  return created;
}

function enqueueDelogo(ctx, runId, sceneId, sourcePath, region) {
  const delogoDir = path.join(ctx.studioRoot, 'runs', runId || 'unassigned', 'delogo');
  fs.mkdirSync(delogoDir, { recursive: true });
  const outFile = path.join(delogoDir, `delogo-${crypto.randomUUID()}.mp4`);
  const job = enqueueRunJob(ctx, runId, sceneId, 'video-delogo', { file: sourcePath, outFile, region: region || 'bottom-right' });
  ctx.queue.push(job.id);
  ctx.processQueue();
  return job;
}

function jobVideoAsset(db, jobId) {
  return get(db, "SELECT * FROM assets WHERE job_id = ? AND kind = 'video' ORDER BY created_at ASC", jobId);
}

export function updateRunStatus(db, runId) {
  const run = get(db, 'SELECT * FROM runs WHERE id = ?', runId);
  if (!run) return;
  const jobs = all(db, 'SELECT status FROM jobs WHERE run_id = ?', runId).map((row) => row.status);
  const scenes = all(db, 'SELECT status FROM scenes WHERE run_id = ? AND enabled = 1', runId).map((row) => row.status);
  let status = run.status;

  if (run.status === 'stopped') status = 'stopped';
  else if (jobs.some((item) => item === 'running')) status = 'running';
  else if (jobs.some((item) => item === 'queued')) status = 'queued';
  else if (scenes.some((item) => item === 'awaiting_review')) status = 'awaiting_review';
  else if (scenes.length && scenes.every((item) => item === 'video_done')) status = 'success';
  else if (jobs.length && jobs.every((item) => ['success', 'skipped'].includes(item))) status = 'success';
  else if (jobs.length && jobs.some((item) => item === 'success')) status = 'partial';
  else if (jobs.length) status = 'failed';

  const finished = ['success', 'partial', 'failed', 'stopped'].includes(status) ? now() : null;
  db.prepare('UPDATE runs SET status = ?, finished_at = COALESCE(?, finished_at) WHERE id = ?').run(status, finished, runId);
}

function sceneImageAssets(db, sceneId) {
  return all(db, `
    SELECT a.* FROM assets a
    WHERE a.scene_id = ? AND a.kind = 'image' AND a.origin = 'generated'
    ORDER BY a.created_at ASC, a.name ASC
  `, sceneId);
}

function sceneVideoAssets(db, sceneId) {
  return all(db, `
    SELECT a.* FROM assets a
    WHERE a.scene_id = ? AND a.kind = 'video' AND a.origin IN ('generated','processed')
    ORDER BY a.created_at ASC, a.name ASC
  `, sceneId);
}

function updateScene(db, sceneId, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sql = `UPDATE scenes SET ${keys.map((key) => `${key} = ?`).join(', ')}, updated_at = ? WHERE id = ?`;
  db.prepare(sql).run(...keys.map((key) => fields[key]), now(), sceneId);
}

export function createRun(db, { workspaceId, kind, mode, input, settings, idempotencyKey }) {
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO runs (id, workspace_id, kind, status, mode, input_json, settings_json, idempotency_key, created_at)
    VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?)
  `).run(id, workspaceId, kind, mode || null, JSON.stringify(input || {}), JSON.stringify(settings || {}), idempotencyKey || null, now());
  return get(db, 'SELECT * FROM runs WHERE id = ?', id);
}

export function createScene(db, runId, scene) {
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO scenes (id, run_id, idx, title, script_text, image_prompt, video_prompt, duration, enabled, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, runId, Number(scene.idx || 0), scene.title || '', scene.script_text || '',
    scene.image_prompt || scene.script_text || '', scene.video_prompt || scene.script_text || '',
    scene.duration || null, scene.enabled === false ? 0 : 1, now(), now()
  );
  return get(db, 'SELECT * FROM scenes WHERE id = ?', id);
}

function createJob(db, { workspaceId = null, runId = null, sceneId = null, type, payload, outDir }) {
  const id = crypto.randomUUID();
  fs.mkdirSync(outDir, { recursive: true });
  db.prepare(`
    INSERT INTO jobs (id, workspace_id, run_id, scene_id, type, status, payload_json, out_dir, created_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)
  `).run(id, workspaceId, runId, sceneId, type, JSON.stringify(payload), outDir, now());
  return get(db, 'SELECT * FROM jobs WHERE id = ?', id);
}

function resolveProject(db, workspaceId, profile) {
  const row = get(db, 'SELECT flow_project_id FROM workspace_flow_projects WHERE workspace_id = ? AND profile = ?', workspaceId, profile);
  return row?.flow_project_id || null;
}

function saveProject(db, workspaceId, profile, projectId) {
  if (!projectId) return;
  db.prepare(`
    INSERT INTO workspace_flow_projects (workspace_id, profile, flow_project_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(workspace_id, profile) DO UPDATE SET flow_project_id = excluded.flow_project_id, updated_at = excluded.updated_at
  `).run(workspaceId, profile, projectId, now(), now());
}

function assetRef(db, assetId) {
  const asset = get(db, 'SELECT * FROM assets WHERE id = ?', assetId);
  if (!asset) return null;
  return asset.media_id || asset.path;
}

export function makeRunDir(studioRoot, runId, jobId = null) {
  return path.join(studioRoot, 'runs', runId || 'unassigned', jobId ? `jobs/${jobId}` : 'shared');
}

export function enqueueRunJob(ctx, runId, sceneId, type, payload) {
  const jobId = crypto.randomUUID();
  const outDir = makeRunDir(ctx.studioRoot, runId, jobId);
  fs.mkdirSync(outDir, { recursive: true });
  const workspaceId = runId ? get(ctx.db, 'SELECT workspace_id FROM runs WHERE id = ?', runId)?.workspace_id : null;
  ctx.db.prepare(`
    INSERT INTO jobs (id, workspace_id, run_id, scene_id, type, status, payload_json, out_dir, created_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?)
  `).run(jobId, workspaceId, runId, sceneId, type, JSON.stringify(payload), outDir, now());
  return get(ctx.db, 'SELECT * FROM jobs WHERE id = ?', jobId);
}

export function queuePendingJobs(ctx) {
  const rows = all(ctx.db, "SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC");
  ctx.queue.length = 0;
  for (const row of rows) ctx.queue.push(row.id);
}

export async function startRun(ctx, runId) {
  const run = get(ctx.db, 'SELECT * FROM runs WHERE id = ?', runId);
  if (!run || run.status !== 'draft') return { ok: false, error: 'Run is not in draft status.' };
  const input = safeJson(run.input_json) || {};
  const settings = safeJson(run.settings_json) || {};
  const scenes = all(ctx.db, 'SELECT * FROM scenes WHERE run_id = ? AND enabled = 1 ORDER BY idx ASC', runId);
  const profile = settings.profile;
  const workspaceId = run.workspace_id;
  const project = resolveProject(ctx.db, workspaceId, profile);
  const projectName = project ? null : `gFlow Studio / ${get(ctx.db, 'SELECT name FROM workspaces WHERE id = ?', workspaceId)?.name || 'Workspace'}`;

  ctx.db.prepare("UPDATE runs SET status = 'queued', started_at = ? WHERE id = ?").run(now(), runId);

  for (const scene of scenes) {
    const refs = all(ctx.db, 'SELECT asset_id FROM scene_assets WHERE scene_id = ? AND role = ?', scene.id, 'reference')
      .map((row) => assetRef(ctx.db, row.asset_id))
      .filter(Boolean);
    const payload = {
      prompt: scene.image_prompt || scene.script_text,
      profile,
      model: input.imageModel || settings.imageModel || 'nano2',
      aspect: settings.aspect || input.aspect || '16:9',
      count: Number(input.imageCount || settings.imageCount || 1),
      refs,
      project,
      projectName
    };
    const type = refs.length ? 'image-i2i' : 'image-t2i';
    updateScene(ctx.db, scene.id, { status: 'image_queued' });
    enqueueRunJob(ctx, runId, scene.id, type, payload);
  }

  updateRunStatus(ctx.db, runId);
  ctx.queue.push(...all(ctx.db, "SELECT id FROM jobs WHERE status = 'queued' AND run_id = ? ORDER BY created_at ASC", runId).map((row) => row.id));
  ctx.processQueue();
  return { ok: true };
}

async function continueToVideo(ctx, runId) {
  const run = get(ctx.db, 'SELECT * FROM runs WHERE id = ?', runId);
  const input = safeJson(run.input_json) || {};
  const settings = safeJson(run.settings_json) || {};
  const scenes = all(ctx.db, 'SELECT * FROM scenes WHERE run_id = ? AND enabled = 1 ORDER BY idx ASC', runId);
  const workspaceId = run.workspace_id;
  const profile = settings.profile;
  const project = resolveProject(ctx.db, workspaceId, profile);

  for (const scene of scenes) {
    const image = get(ctx.db, 'SELECT * FROM assets WHERE id = ?', scene.selected_image_asset_id) || sceneImageAssets(ctx.db, scene.id)[0];
    if (!image) {
      updateScene(ctx.db, scene.id, { status: 'failed', error: 'No image available for video stage.' });
      continue;
    }
    const payload = {
      prompt: scene.video_prompt || scene.script_text,
      profile,
      model: input.videoModel || settings.videoModel || 'omni-1.2-flash',
      aspect: settings.aspect || input.aspect || '16:9',
      count: 1,
      duration: scene.duration || input.videoDuration || null,
      resolution: input.videoResolution || settings.videoResolution || null,
      maxCredits: input.maxCredits ?? settings.maxCredits ?? null,
      initialFrame: image.media_id || image.path,
      project
    };
    updateScene(ctx.db, scene.id, { status: 'video_queued', selected_image_asset_id: image.id });
    enqueueRunJob(ctx, runId, scene.id, 'video-i2v', payload);
  }
}

async function assembleRun(ctx, runId) {
  const run = get(ctx.db, 'SELECT * FROM runs WHERE id = ?', runId);
  const scenes = all(ctx.db, 'SELECT * FROM scenes WHERE run_id = ? AND enabled = 1 ORDER BY idx ASC', runId);
  const clips = scenes
    .map((scene) => {
      const asset = scene.video_asset_id ? get(ctx.db, 'SELECT * FROM assets WHERE id = ?', scene.video_asset_id) : sceneVideoAssets(ctx.db, scene.id)[0];
      return asset?.path || null;
    })
    .filter(Boolean);
  if (clips.length < 2) return;
  const outFile = path.join(ctx.studioRoot, 'runs', runId, `final-${Date.now()}.mp4`);
  const settings = safeJson(run.settings_json) || {};
  updateRunStatus(ctx.db, runId);
  ctx.db.prepare("UPDATE runs SET status = 'assembling' WHERE id = ?").run(runId);
  enqueueRunJob(ctx, runId, null, 'video-assemble', { clips, outFile, profile: settings.profile });
}

export async function continueRun(ctx, runId) {
  const run = get(ctx.db, 'SELECT * FROM runs WHERE id = ?', runId);
  if (!run || !['awaiting_review', 'partial'].includes(run.status)) return { ok: false, error: 'Run cannot be continued.' };
  ctx.db.prepare("UPDATE runs SET status = 'queued' WHERE id = ?").run(runId);
  await continueToVideo(ctx, runId);
  const ids = all(ctx.db, "SELECT id FROM jobs WHERE run_id = ? AND status = 'queued' ORDER BY created_at ASC", runId).map((row) => row.id);
  ctx.queue.push(...ids);
  ctx.processQueue();
  return { ok: true };
}

export function stopRun(ctx, runId) {
  const queued = all(ctx.db, "SELECT id FROM jobs WHERE run_id = ? AND status = 'queued'", runId);
  for (const row of queued) {
    ctx.db.prepare("UPDATE jobs SET status = 'skipped', finished_at = ?, error = 'Stopped before start.' WHERE id = ?").run(now(), row.id);
  }
  ctx.queue = ctx.queue.filter((id) => !queued.some((row) => row.id === id));
  ctx.db.prepare("UPDATE runs SET status = 'stopped', finished_at = ? WHERE id = ?").run(now(), runId);
  for (const scene of all(ctx.db, "SELECT id FROM scenes WHERE run_id = ? AND status LIKE '%queued%'", runId)) {
    updateScene(ctx.db, scene.id, { status: 'skipped' });
  }
  return { ok: true, skipped: queued.length };
}

export async function handleJobFinished(ctx, job) {
  refreshJobAssets(ctx, job);
  if (!job.run_id) {
    return;
  }
  const run = get(ctx.db, 'SELECT * FROM runs WHERE id = ?', job.run_id);
  const input = safeJson(run?.input_json) || {};
  const projectId = extractProjectId(safeJson(job.result_json));
  const settings = safeJson(run?.settings_json) || {};
  if (projectId && settings.profile) saveProject(ctx.db, run.workspace_id, settings.profile, projectId);

  if (job.scene_id) {
    if (job.type.startsWith('image-')) {
      const assets = sceneImageAssets(ctx.db, job.scene_id);
      updateScene(ctx.db, job.scene_id, {
        status: job.status === 'success' || job.status === 'partial' ? (input.storyboardMode === 'auto' ? 'image_done' : 'awaiting_review') : 'failed',
        selected_image_asset_id: assets[0]?.id || null,
        error: job.status === 'failed' || job.status === 'timeout' ? job.error : null
      });
    } else if (job.type === 'video-delogo') {
      const processed = jobVideoAsset(ctx.db, job.id);
      const fields = {
        status: 'video_done',
        error: job.status === 'success' ? null : `Delogo failed, kept original video. ${job.error || ''}`.trim()
      };
      if (processed?.id) fields.video_asset_id = processed.id;
      updateScene(ctx.db, job.scene_id, fields);
    } else if (job.type.startsWith('video-')) {
      const videos = sceneVideoAssets(ctx.db, job.scene_id);
      const succeeded = job.status === 'success' || job.status === 'partial';
      if (succeeded && input.autoDelogo && videos[0]?.path) {
        updateScene(ctx.db, job.scene_id, {
          status: 'delogo_queued',
          video_asset_id: videos[0].id,
          error: null
        });
        enqueueDelogo(ctx, job.run_id, job.scene_id, videos[0].path, input.delogoRegion);
      } else {
        updateScene(ctx.db, job.scene_id, {
          status: succeeded ? 'video_done' : 'failed',
          video_asset_id: videos[0]?.id || null,
          error: succeeded ? null : job.error
        });
      }
    }
  } else if (job.type.startsWith('video-') && job.type !== 'video-delogo' && job.type !== 'video-assemble' && input.autoDelogo && (job.status === 'success' || job.status === 'partial')) {
    const source = jobVideoAsset(ctx.db, job.id);
    if (source?.path) enqueueDelogo(ctx, job.run_id, null, source.path, input.delogoRegion);
  }

  updateRunStatus(ctx.db, job.run_id);

  const imageJobsPending = all(ctx.db, "SELECT COUNT(*) AS n FROM jobs WHERE run_id = ? AND type LIKE 'image-%' AND status IN ('queued','running')", job.run_id)[0].n;
  const videoJobsPending = all(ctx.db, "SELECT COUNT(*) AS n FROM jobs WHERE run_id = ? AND type LIKE 'video-%' AND type <> 'video-assemble' AND status IN ('queued','running')", job.run_id)[0].n;
  const scenes = all(ctx.db, 'SELECT * FROM scenes WHERE run_id = ? AND enabled = 1', job.run_id);

  if (job.type.startsWith('image-') && imageJobsPending === 0) {
    if (input.storyboardMode === 'auto') {
      await continueToVideo(ctx, job.run_id);
      const queued = all(ctx.db, "SELECT id FROM jobs WHERE run_id = ? AND status = 'queued' ORDER BY created_at ASC", job.run_id).map((row) => row.id);
      ctx.queue.push(...queued);
      ctx.processQueue();
    }
  }

  if (job.type.startsWith('video-') && job.type !== 'video-assemble' && videoJobsPending === 0) {
    const allDone = scenes.every((scene) => get(ctx.db, 'SELECT status FROM scenes WHERE id = ?', scene.id).status === 'video_done');
    if (allDone) await assembleRun(ctx, job.run_id);
    const queued = all(ctx.db, "SELECT id FROM jobs WHERE run_id = ? AND status = 'queued' ORDER BY created_at ASC", job.run_id).map((row) => row.id);
    ctx.queue.push(...queued);
    ctx.processQueue();
  }

  updateRunStatus(ctx.db, job.run_id);
}

export function recoverInterruptedJobs(ctx) {
  const running = all(ctx.db, "SELECT * FROM jobs WHERE status = 'running'");
  for (const job of running) {
    const files = listFilesRecursive(job.out_dir);
    ctx.db.prepare("UPDATE jobs SET status = 'interrupted', finished_at = ?, error = ? WHERE id = ?")
      .run(now(), files.length ? 'Server restarted after submit; local files found, but remote completion is uncertain.' : 'Server restarted after submit; remote completion is uncertain.', job.id);
  }
  queuePendingJobs(ctx);
}
