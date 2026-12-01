import { buildJobArgs } from './command-builders.js';
import { runDelogo } from './ffmpeg.js';
import { parseJson, runGflow, tail } from './gflow.js';
import { handleJobFinished, now, toPublicJob } from './pipeline.js';
import { scanDirectoryFiles } from './files.js';

const IMAGE_TIMEOUT_MS = Number(process.env.GFLOW_UI_IMAGE_TIMEOUT_MS || 6 * 60 * 1000);
const VIDEO_TIMEOUT_MS = Number(process.env.GFLOW_UI_VIDEO_TIMEOUT_MS || 15 * 60 * 1000);
const LOCAL_TIMEOUT_MS = Number(process.env.GFLOW_UI_LOCAL_TIMEOUT_MS || 5 * 60 * 1000);

export function createQueue(db) {
  const ctx = {
    db,
    queue: [],
    queueRunning: false,
    processQueue: () => processQueue(ctx)
  };
  return ctx;
}

function timeoutFor(type) {
  if (type.startsWith('image-')) return IMAGE_TIMEOUT_MS;
  if (type.startsWith('video-assemble') || type.startsWith('video-captions') || type === 'video-delogo') return LOCAL_TIMEOUT_MS;
  return VIDEO_TIMEOUT_MS;
}

function jobRow(db, id) {
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

async function runOne(ctx, job) {
  ctx.db.prepare('UPDATE jobs SET status = ?, started_at = ? WHERE id = ?').run('running', now(), job.id);
  job.status = 'running';
  job.outDir = job.out_dir;
  job.payload = parseJson(job.payload_json) || {};
  const isLocalFfmpeg = job.type === 'video-delogo';
  const result = isLocalFfmpeg
    ? await runDelogo(job.payload, timeoutFor(job.type))
    : await runGflow(buildJobArgs(job), timeoutFor(job.type));
  const parsed = parseJson(result.stdout);
  const files = scanDirectoryFiles(job.out_dir);
  let status = 'failed';
  let error = '';

  if (result.timedOut) {
    status = 'timeout';
    error = 'Operation timed out. Flow may still finish or charge if the submit was already accepted.';
  } else {
    const warnings = Array.isArray(parsed?.warnings) ? parsed.warnings : [];
    const hasMissingImages = warnings.some((warning) => warning.type === 'images_missing');
    const explicitPartial = parsed?.partial === true;
    const failedPayload = parsed?.status === 'fail' || parsed?.succeeded === false;
    if (result.code === 0) {
      status = hasMissingImages || explicitPartial ? 'partial' : 'success';
      if (status === 'partial') error = 'Some requested media is missing; saved files are shown.';
    } else if (result.code === 80 || explicitPartial) {
      status = 'partial';
      error = parsed?.error?.message || parsed?.detail || 'Partial result; saved files are shown.';
    } else {
      status = 'failed';
      error = parsed?.error?.message || parsed?.detail || parsed?.error_message || tail(result.stderr, 1000) || `gflow exited with code ${result.code}`;
      if (failedPayload) error = parsed?.error_message || error;
    }
  }
  const resultJson = isLocalFfmpeg
    ? JSON.stringify({ status: status === 'success' ? 'ok' : 'fail', command: 'video delogo', region: result.region || null })
    : (parsed ? JSON.stringify(parsed) : null);

  ctx.db.prepare(`
    UPDATE jobs SET status = ?, result_json = ?, exit_code = ?, error = ?, stdout_tail = ?, stderr_tail = ?, finished_at = ?
    WHERE id = ?
  `).run(status, resultJson, result.code, error || null, tail(result.stdout), tail(result.stderr), now(), job.id);

  const fresh = jobRow(ctx.db, job.id);
  fresh.files = files;
  await handleJobFinished(ctx, fresh);
}

async function processQueue(ctx) {
  if (ctx.queueRunning) return;
  ctx.queueRunning = true;
  try {
    while (ctx.queue.length) {
      const id = ctx.queue.shift();
      const job = jobRow(ctx.db, id);
      if (!job || job.status !== 'queued') continue;
      try {
        await runOne(ctx, job);
      } catch (error) {
        ctx.db.prepare('UPDATE jobs SET status = ?, error = ?, finished_at = ? WHERE id = ?')
          .run('failed', String(error?.message || error), now(), id);
        await handleJobFinished(ctx, jobRow(ctx.db, id));
      }
    }
  } finally {
    ctx.queueRunning = false;
  }
}

export function publicJob(db, idOrRow) {
  const row = typeof idOrRow === 'string' ? jobRow(db, idOrRow) : idOrRow;
  const pub = toPublicJob(row);
  if (pub) pub.files = scanDirectoryFiles(row.out_dir, `/api/jobs/${row.id}/files/`);
  return pub;
}
