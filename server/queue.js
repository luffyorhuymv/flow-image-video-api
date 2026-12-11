import { buildJobArgs } from './command-builders.js';
import { parseJson, runGflow, tail } from './gflow.js';
import { handleJobFinished, now, toPublicJob } from './pipeline.js';
import { scanDirectoryFiles } from './files.js';
import { jobEnv } from './runenv.js';
import {
  BLOCK_ERROR_RE,
  listAuthProfiles,
  markBlocked,
  persistAssignment,
  recordSubmission,
  recordSuccess,
  requeueDelayMs,
  resolveExecutionAssignment
} from './rotation.js';

const IMAGE_TIMEOUT_MS = Number(process.env.GFLOW_UI_IMAGE_TIMEOUT_MS || 6 * 60 * 1000);
const VIDEO_TIMEOUT_MS = Number(process.env.GFLOW_UI_VIDEO_TIMEOUT_MS || 15 * 60 * 1000);
const LOCAL_TIMEOUT_MS = Number(process.env.GFLOW_UI_LOCAL_TIMEOUT_MS || 5 * 60 * 1000);

// Parallel execution model: one job per account at a time, up to
// GFLOW_MAX_PARALLEL total. Serial execution was the real throughput ceiling
// (~40 img/hr regardless of caps) — account rotation only pays off when
// accounts actually run concurrently.
const MAX_PARALLEL = Number(process.env.GFLOW_MAX_PARALLEL || 2);

export function createQueue(db) {
  const ctx = {
    db,
    queue: [],
    queueRunning: false,
    runningAccounts: new Set(),
    activeJobs: 0,
    processQueue: () => processQueue(ctx)
  };
  return ctx;
}

function timeoutFor(type) {
  if (type.startsWith('image-')) return IMAGE_TIMEOUT_MS;
  if (type.startsWith('video-assemble') || type.startsWith('video-captions')) return LOCAL_TIMEOUT_MS;
  return VIDEO_TIMEOUT_MS;
}

function jobRow(db, id) {
  return db.prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

async function runOne(ctx, job, assignment = null) {
  ctx.db.prepare('UPDATE jobs SET status = ?, started_at = ? WHERE id = ?').run('running', now(), job.id);
  job.status = 'running';
  job.outDir = job.out_dir;
  job.payload = assignment && !assignment.passthrough
    ? persistAssignment(ctx.db, job.id, assignment)
    : (parseJson(job.payload_json) || {});
  // Counted at execution start, not finish: the submission is what Google sees.
  // Failed attempts pace the account exactly like successful ones.
  if (!assignment?.passthrough && job.payload?.profile) recordSubmission(ctx.db, job.payload.profile);
  const result = await runGflow(buildJobArgs(job), timeoutFor(job.type), jobEnv(ctx.db, job.payload?.profile));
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

  const combinedOutput = `${result.stdout}\n${result.stderr}\n${error}`;
  if ((status === 'success' || status === 'partial') && !assignment?.passthrough && job.payload?.profile) {
    recordSuccess(ctx.db, job.payload.profile);
  }
  if (status !== 'success' && status !== 'partial' && BLOCK_ERROR_RE.test(combinedOutput) && job.payload?.profile) {
    const until = markBlocked(ctx.db, job.payload.profile, 'google unusual-activity rate limit');
    error = `${error} [rotation: account "${job.payload.profile}" paused until ${until}]`.trim();
  }

  ctx.db.prepare(`
    UPDATE jobs SET status = ?, result_json = ?, exit_code = ?, error = ?, stdout_tail = ?, stderr_tail = ?, finished_at = ?
    WHERE id = ?
  `).run(status, parsed ? JSON.stringify(parsed) : null, result.code, error || null, tail(result.stdout), tail(result.stderr), now(), job.id);

  const fresh = jobRow(ctx.db, job.id);
  fresh.files = files;
  await handleJobFinished(ctx, fresh);
}

function scheduleRetry(ctx) {
  if (ctx.retryTimer) return;
  ctx.retryTimer = setTimeout(() => {
    ctx.retryTimer = null;
    processQueue(ctx);
  }, requeueDelayMs());
  if (ctx.retryTimer.unref) ctx.retryTimer.unref();
}

async function processQueue(ctx) {
  if (ctx.queueRunning) return;
  ctx.queueRunning = true;
  try {
    // Start every job that can run right now. Jobs that must wait (no healthy
    // account under caps, pacing, or their account already busy) stay queued;
    // later jobs may still run. Completion of any job re-triggers the pass.
    let authProfiles = null;
    for (let i = 0; i < ctx.queue.length; i++) {
      if (ctx.activeJobs >= MAX_PARALLEL) break;
      const id = ctx.queue[i];
      const job = jobRow(ctx.db, id);
      if (!job || job.status !== 'queued') {
        ctx.queue.splice(i, 1);
        i--;
        continue;
      }
      if (!authProfiles) authProfiles = await listAuthProfiles();
      let candidate = null;
      try {
        candidate = await resolveExecutionAssignment(ctx.db, job, authProfiles, ctx.runningAccounts);
      } catch {
        // Resolution failure (db hiccup etc.) must not kill the queue loop —
        // the job simply waits for the next retry round.
      }
      if (!candidate) continue;
      ctx.queue.splice(i, 1);
      i--;
      // Reserve the account synchronously, before any await — otherwise two
      // jobs scanned in the same pass could race onto the same account.
      const account = candidate.passthrough ? `local:${job.id}` : candidate.profile;
      if (!account) continue;
      ctx.runningAccounts.add(account);
      ctx.activeJobs++;
      const finish = () => {
        ctx.runningAccounts.delete(account);
        ctx.activeJobs--;
        processQueue(ctx);
      };
      runOne(ctx, job, candidate)
        .catch((error) => {
          try {
            ctx.db.prepare('UPDATE jobs SET status = ?, error = ?, finished_at = ? WHERE id = ?')
              .run('failed', String(error?.message || error), now(), job.id);
          } catch { /* db hiccup — job state stays as-is */ }
          return handleJobFinished(ctx, jobRow(ctx.db, job.id)).catch(() => {});
        })
        .finally(finish);
    }
    if (ctx.queue.length) scheduleRetry(ctx);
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
